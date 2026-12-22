// 第 15 張(階段 1):答案比對、答題、換關與破關的資料庫層。S1。
// AC-ANS-01~10、AC-CONC-05、AC-JOIN-06、AC-PROG-02。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import path from "node:path";
import { spawn } from "node:child_process";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent, makePacks, packYaml } from "../s2/helpers";

const hex = (n: number, ch: string) => ch.repeat(n);
const PARAMS = "pbkdf2-sha256:600000+hmac-sha256";
const T0 = Date.parse("2026-11-15T12:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const sess = (c: string) => hex(64, c);
const SA = sess("a"), SB = sess("b"), SC = sess("c");

const create = (over: Record<string, unknown> = {}) => rpc("create_room", {
  p_theme_id: "leak-test", p_nickname: "Alice", p_nickname_key: "alice",
  p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: SA, ...over,
});
const joinAs = (room: string, nick: string, session: string) => rpc("join_room", {
  p_room_code: room, p_nickname: nick, p_nickname_key: nick.toLowerCase(),
  p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4"), p_pin_params: PARAMS, p_session_hash: session,
});
const answer = (session: string, room: string, progress: unknown, text: unknown, now: number | null = 0) =>
  rpc("submit_answer", { p_session_hash: session, p_room_code: room, p_progress: progress, p_answer: text, p_now: now === null ? null : at(now) });
const chat = (session: string, room: string, content: string, now = 0) =>
  rpc("post_chat", { p_session_hash: session, p_room_code: room, p_content: content, p_now: at(now) });
const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];
/** 目前進度的標準答案(測試直接讀資料表;任何 RPC 都不會回傳它)。 */
const correctOf = (room: string, progress: number) =>
  sql(`select v.answer from rooms r join puzzle_versions v on v.id = r.puzzle_version_ids[${progress}] where r.room_code = '${room}'`).out;
const roomRow = (room: string) => sql(`select progress || '/' || last_seq || '/' || last_activity_at from rooms where room_code = '${room}'`).out;
const lastAnswerAt = () => sql("select coalesce(string_agg(coalesce(last_answer_at::text, '-'), ',' order by nickname), '') from players").out;
const stages = (room: string) => sql(`select coalesce(string_agg(stage || ':' || start_seq || '-' || solved_seq, ',' order by stage), '') from room_stages where room_code = '${room}'`).out;
const eventsOf = (room: string) => sql(`select coalesce(string_agg(seq || ':' || kind || ':' || content, '|' order by seq), '') from room_events where room_code = '${room}'`).out;

let room: string;
beforeAll(() => {
  resetContent();
  const dir = makePacks({
    "leak-test": packYaml({
      id: "leak-test", mode: "random", pick: 3, // 抽 3 題(全部);順序在每個測試開頭固定為 p1、p2、p3
      puzzles: [
        { id: "p1", q: '"第一題"', a: '"zebra-9917"' },
        { id: "p2", q: '"第二題"', a: '"mango-44"' },
        { id: "p3", q: '"第三題"', a: '"kiwi 77"' },
      ],
    }),
  });
  expect(runImport(dir).status).toBe(0);
});
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  const r = await create();
  expect(r.status, r.text).toBe(200);
  room = r.json.room_code;
  // 固定出題順序,測試才知道每一關的答案
  expect(sql(`update rooms set puzzle_version_ids = (select array_agg(id order by puzzle_id) from puzzle_versions where puzzle_id in ('p1','p2','p3')) where room_code = '${room}'`).status).toBe(0);
  expect((await joinAs(room, "Bob", SB)).status).toBe(200);
});

describe("答案比對(AC-ANS-01)", () => {
  const check = (pairs: Array<[string | null, string | null]>) =>
    sql(pairs.map(([a, b]) => `select public.check_answer(${a === null ? "null" : `'${a.replace(/'/g, "''")}'`}, ${b === null ? "null" : `'${b.replace(/'/g, "''")}'`})`).join(" union all ")).out.split("\n");
  it("相符:全形半形、大小寫、前後空白、全形空白、圈號數字", () => {
    const ok: Array<[string, string]> = [["４０", "40"], ["ＥＳＣＡＰＥ", "escape"], ["ESCAPE", "escape"], ["  escape  ", "escape"], ["Ｅｓｃａｐｅ　４２", "escape 42"], ["①", "1"], ["40", "４０"], ["\tescape\n", "escape"], ["escape\u00a0", "escape"]];
    expect(check(ok)).toEqual(ok.map(() => "t"));
  });
  it("不符:41≠40、esc ape≠escape、escap≠escape、中間空白有意義、空字串", () => {
    const no: Array<[string, string]> = [["41", "40"], ["esc ape", "escape"], ["escap", "escape"], ["escape 42", "escape42"], ["", "escape"]];
    expect(check(no)).toEqual(no.map(() => "f"));
  });
  it("空值不丟例外也不誤判(兩邊都是空值也是 false)", () => {
    expect(check([[null, "escape"], ["escape", null], [null, null], ["", ""]])).toEqual(["f", "f", "f", "f"]);
  });
  it("比對是嚴格相等,不是包含或前綴", () => {
    expect(check([["escape room", "escape"], ["escape", "escape room"]])).toEqual(["f", "f"]);
  });
  it("不對外開放:任何角色都不能直接呼叫比對函式", async () => {
    const r = await rpc("check_answer", { submitted: "a", canonical: "a" });
    expect([401, 403, 404]).toContain(r.status);
  });
});

describe("答對(AC-ANS-02、08、09)", () => {
  it("進度加 1;公告「〈暱稱〉 答對了,進入第 2 關」由 session 解析暱稱;回應含新狀態與公告事件;不含答案", async () => {
    const r = await answer(SB, room, 1, "zebra-9917", 0);
    expect(r.status, r.text).toBe(200);
    expect(r.json.result).toBe("correct");
    expect(r.json.room).toMatchObject({ room_code: room, status: "active", progress: 2, total: 3, question: "第二題" });
    expect(r.json.event).toMatchObject({ seq: 1, type: "system", nickname: null, content: "Bob 答對了,進入第 2 關" });
    expect(r.json.last_seq).toBe(1);
  });
  it("RPC 沒有任何參數能讓呼叫端指定暱稱(送了也被拒絕)", async () => {
    const r = await rpc("submit_answer", { p_session_hash: SA, p_room_code: room, p_progress: 1, p_answer: "zebra-9917", p_nickname: "Bob" });
    expect(r.status).not.toBe(200);
  });
  it("比對用正規化:全形、大小寫、空白都算對", async () => {
    expect((await answer(SA, room, 1, "  ＺＥＢＲＡ-９９１７ ", 0)).json.result).toBe("correct");
  });
  it("進度、公告、序號、活動時間在同一次寫入:公告序號 = 房間最後序號 = 事件表最大序號", async () => {
    sql(`update rooms set last_activity_at = '2020-01-01T00:00:00Z' where room_code = '${room}'`);
    const r = await answer(SA, room, 1, "zebra-9917", null);
    const [progress, lastSeq] = roomRow(room).split("/");
    expect(progress).toBe("2");
    expect(Number(lastSeq)).toBe(r.json.event.seq);
    expect(sql(`select max(seq) from room_events where room_code = '${room}'`).out).toBe(String(r.json.event.seq));
    expect(sql(`select last_activity_at > now() - interval '1 minute' from rooms where room_code = '${room}'`).out).toBe("t");
  });
  it("每一關解開時的序號區間記錄在明確欄位:第 1 關從最開始到第一則公告,第 2 關從其後到第二則公告", async () => {
    await chat(SA, room, "討論一", 0);            // seq 1
    await answer(SA, room, 1, "zebra-9917", 0);    // seq 2 → 第 1 關 [1,2]
    await chat(SB, room, "討論二", 0);            // seq 3
    await chat(SA, room, "討論三", 2000);         // seq 4
    await answer(SB, room, 2, "mango-44", 5000);   // seq 5 → 第 2 關 [3,5]
    expect(stages(room)).toBe("1:1-2,2:3-5");
  });
  it("答對最後一題:房間變成已破關(進度超過題目總數)、沒有目前題目、公告為完成訊息;之後加入者看到真實的破關狀態", async () => {
    sql(`update rooms set progress = 3 where room_code = '${room}'`);
    const r = await answer(SA, room, 3, "kiwi 77", 0);
    expect(r.json.result).toBe("correct");
    expect(r.json.room).toMatchObject({ status: "solved", progress: 4, total: 3, question: null });
    expect(r.json.event.content).toBe("Alice 答對了,全部關卡完成!");
    const late = await joinAs(room, "Carol", SC);
    expect(late.json).toMatchObject({ status: "solved", progress: 4, question: null });
  });
  it("答對非最後一題維持進行中", async () => {
    expect((await answer(SA, room, 1, "zebra-9917", 0)).json.room.status).toBe("active");
  });
});

describe("答錯(AC-ANS-03)", () => {
  it("result 為 wrong;進度、序號、活動時間不變;不寫入任何訊息;沒有關卡紀錄", async () => {
    sql(`update rooms set last_activity_at = '2020-01-01T00:00:00Z' where room_code = '${room}'`);
    const before = roomRow(room);
    const r = await answer(SA, room, 1, "完全不對", 0);
    expect(r.status, r.text).toBe(200);
    expect(r.json.result).toBe("wrong");
    expect(r.json.room).toMatchObject({ progress: 1, status: "active" });
    expect(r.json.event).toBeUndefined();
    expect(roomRow(room)).toBe(before);
    expect(sql(`select count(*) from room_events where room_code = '${room}'`).out).toBe("0");
    expect(stages(room)).toBe("");
  });
  it("只推進這位玩家的答題計時窗(否則可以無限制地猜)", async () => {
    await answer(SA, room, 1, "錯", 0);
    expect(lastAnswerAt()).toMatch(/^2026-11-15 12:00:00\+00,-$/); // Alice 有、Bob 沒有
  });
});

describe("過期的提交(AC-ANS-04)", () => {
  it("提交時所見進度已落後:result 為 stale,回目前房間狀態;不評分(即使答案是新題目的正確答案)、不改任何東西", async () => {
    await answer(SA, room, 1, "zebra-9917", 0);
    const before = [roomRow(room), eventsOf(room), lastAnswerAt(), stages(room)].join("#");
    const r = await answer(SB, room, 1, "mango-44", 0); // 舊進度 1,但答案恰好是第 2 關的
    expect(r.json.result).toBe("stale");
    expect(r.json.room).toMatchObject({ progress: 2, question: "第二題" });
    expect([roomRow(room), eventsOf(room), lastAnswerAt(), stages(room)].join("#")).toBe(before);
  });
  it("提交時所見進度比房間目前還大(不該發生)也視為過期", async () => {
    expect((await answer(SA, room, 2, "mango-44", 0)).json.result).toBe("stale");
    expect(roomRow(room).startsWith("1/")).toBe(true);
  });
  it("已破關的房間再提交:stale,不改任何東西", async () => {
    sql(`update rooms set progress = 4 where room_code = '${room}'`);
    const before = roomRow(room);
    const r = await answer(SA, room, 4, "kiwi 77", 0);
    expect(r.json.result).toBe("stale");
    expect(r.json.room.status).toBe("solved");
    expect(roomRow(room)).toBe(before);
  });
  it("過期不消耗額度,而且先於頻率限制判斷:剛答完 0 秒就用舊進度再交,得到 stale 而不是 RATE_LIMITED", async () => {
    await answer(SA, room, 1, "zebra-9917", 0);
    expect((await answer(SA, room, 1, "x", 0)).json.result).toBe("stale");
  });
});

describe("並行(AC-ANS-05)", () => {
  const hold = (r: string, secs: number) => {
    const p = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select 1 from rooms where room_code = '${r}' for update; select pg_sleep(${secs})`], { stdio: "ignore" });
    return { kill: () => p.kill(), done: new Promise<void>((res) => p.on("exit", () => res())) };
  };
  it("鎖住房間時兩位玩家同時送出正確答案:只前進一關,一個 correct、一個 stale,只有一則公告", async () => {
    const h = hold(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const rs = await Promise.all([answer(SA, room, 1, "zebra-9917", null), answer(SB, room, 1, "zebra-9917", null)]);
      expect(rs.map((r) => r.json.result).sort()).toEqual(["correct", "stale"]);
    } finally { h.kill(); await h.done; }
    expect(roomRow(room).startsWith("2/1/")).toBe(true);
    expect(sql(`select count(*) from room_events where room_code = '${room}' and kind = 'system'`).out).toBe("1");
    expect(stages(room)).toMatch(/^1:1-1$/);
  }, 30000);
  it("同一位玩家同時送出兩次:一次被評分、另一次 RATE_LIMITED 或 stale,進度最多前進一關", async () => {
    const rs = await Promise.all([answer(SA, room, 1, "zebra-9917", null), answer(SA, room, 1, "zebra-9917", null)]);
    const o = rs.map((r) => (r.status === 200 ? r.json.result : code(r))).sort();
    expect(o.filter((x) => x === "correct").length).toBe(1);
    expect(roomRow(room).startsWith("2/")).toBe(true);
  }, 30000);
  it("房間列被鎖住時:無效輸入與無效 session 立即得到回應(先於取鎖);有效的提交會等待", async () => {
    const h = hold(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const t0 = Date.now();
      expect(code(await answer(SA, room, 1, "   ", 0))).toBe("INVALID_INPUT");
      expect(code(await answer(sess("9"), room, 1, "x", 0))).toBe("INVALID_TOKEN");
      expect(Date.now() - t0).toBeLessThan(1200);
      const t1 = Date.now();
      expect((await answer(SA, room, 1, "x", null)).status).toBe(200);
      expect(Date.now() - t1).toBeGreaterThan(1200);
    } finally { h.kill(); await h.done; }
  }, 30000);
  it("等鎖期間 session 被取代(或刪除):取得鎖後再確認身分,得到 INVALID_TOKEN,不評分、不寫入", async () => {
    const h = hold(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 600));
      const pending = answer(SA, room, 1, "zebra-9917", null);
      await new Promise((r) => setTimeout(r, 600));
      sql(`delete from sessions where session_hash = '${SA}'`);
      expect(code(await pending)).toBe("INVALID_TOKEN");
    } finally { h.kill(); await h.done; }
    expect(roomRow(room).startsWith("1/0/")).toBe(true);
  }, 30000);
});

describe("頻率限制(AC-ANS-06)", () => {
  it("2 秒內第二次提交 → RATE_LIMITED,即使正確也不評分;差 1 毫秒仍被拒;剛好 2 秒接受", async () => {
    expect((await answer(SA, room, 1, "錯", 0)).json.result).toBe("wrong");
    expect(code(await answer(SA, room, 1, "zebra-9917", 1000))).toBe("RATE_LIMITED");
    expect(code(await answer(SA, room, 1, "zebra-9917", 1999))).toBe("RATE_LIMITED");
    expect(roomRow(room).startsWith("1/")).toBe(true);
    expect((await answer(SA, room, 1, "zebra-9917", 2000)).json.result).toBe("correct");
  });
  it("答對之後也要等 2 秒才能答下一關(否則可以連續猜下一關):0 秒答對、1 秒被拒、2 秒接受", async () => {
    expect((await answer(SA, room, 1, "zebra-9917", 0)).json.result).toBe("correct");
    expect(code(await answer(SA, room, 2, "mango-44", 1000))).toBe("RATE_LIMITED");
    expect((await answer(SA, room, 2, "mango-44", 2000)).json.result).toBe("correct");
  });
  it("被拒不推進計時窗:0 秒答錯、1 秒被拒、2 秒仍然被接受(窗從 0 起算)", async () => {
    await answer(SA, room, 1, "錯", 0);
    await answer(SA, room, 1, "錯", 1000);
    expect((await answer(SA, room, 1, "zebra-9917", 2000)).json.result).toBe("correct");
  });
  it("被限制的提交不寫入任何資料", async () => {
    await answer(SA, room, 1, "錯", 0);
    const snap = () => [roomRow(room), eventsOf(room), lastAnswerAt(), stages(room)].join("#");
    const before = snap();
    expect(code(await answer(SA, room, 1, "zebra-9917", 500))).toBe("RATE_LIMITED");
    expect(snap()).toBe(before);
  });
  it("答題與聊天的限制各自獨立(互不影響)", async () => {
    expect((await chat(SA, room, "聊天", 0)).status).toBe(200);
    expect((await answer(SA, room, 1, "錯", 0)).json.result).toBe("wrong"); // 同一瞬間聊天過,答題仍可
    expect(code(await chat(SA, room, "太快", 500))).toBe("RATE_LIMITED");
    expect(code(await answer(SA, room, 1, "錯", 500))).toBe("RATE_LIMITED");
  });
  it("範圍是玩家 × 房間:同房另一位玩家不受影響", async () => {
    await answer(SA, room, 1, "錯", 0);
    expect((await answer(SB, room, 1, "錯", 0)).json.result).toBe("wrong");
  });
  it("空答案 → INVALID_INPUT 且不消耗額度:同一瞬間緊接著的有效提交被接受", async () => {
    for (const bad of ["", "   ", "\n\t "]) expect(code(await answer(SA, room, 1, bad, 0)), JSON.stringify(bad)).toBe("INVALID_INPUT");
    expect((await answer(SA, room, 1, "zebra-9917", 0)).json.result).toBe("correct");
  });
});

describe("身分與輸入(AC-ANS-07)", () => {
  it("無 session → INVALID_TOKEN,進度不變(重複也絕不是 RATE_LIMITED)", async () => {
    for (let i = 0; i < 3; i++) expect(code(await answer(sess("9"), room, 1, "zebra-9917", 0))).toBe("INVALID_TOKEN");
    expect(roomRow(room).startsWith("1/0/")).toBe(true);
  });
  it("別的房間的 session、被新登入取代的舊 session → INVALID_TOKEN", async () => {
    const other = (await create({ p_session_hash: SC, p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    expect(code(await answer(SC, room, 1, "zebra-9917", 0))).toBe("INVALID_TOKEN");
    expect(other).toBeTruthy();
    const fresh = sess("d");
    await rpc("join_room", { p_room_code: room, p_nickname: "Alice", p_nickname_key: "alice", p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: fresh });
    expect(code(await answer(SA, room, 1, "zebra-9917", 0))).toBe("INVALID_TOKEN");
    expect((await answer(fresh, room, 1, "zebra-9917", 0)).json.result).toBe("correct");
  });
  it("空答案(有 session)→ INVALID_INPUT;同時無效 session 與空答案 → 先 INVALID_TOKEN(先驗身分)", async () => {
    expect(code(await answer(SA, room, 1, "", 0))).toBe("INVALID_INPUT");
    expect(code(await answer(sess("9"), room, 1, "", 0))).toBe("INVALID_TOKEN");
  });
  it.each([["太長的答案(201 字)", "字".repeat(201)], ["進度 0", "x", 0], ["進度負數", "x", -1], ["進度為 null", "x", null], ["房間代碼格式錯", "x", 1, "abc"], ["session 格式錯", "x", 1, undefined, "zz"]])(
    "%s → INVALID_INPUT,不寫入", async (_n, text, progress = 1, badRoom?: string, badSession?: string) => {
      const r = await rpc("submit_answer", { p_session_hash: badSession ?? SA, p_room_code: badRoom ?? room, p_progress: progress, p_answer: text, p_now: at(0) });
      expect(code(r)).toBe("INVALID_INPUT");
      expect(roomRow(room).startsWith("1/0/")).toBe(true);
    });
  it("答案長度剛好 200 字可以送出(評分為答錯)", async () => {
    expect((await answer(SA, room, 1, "字".repeat(200), 0)).json.result).toBe("wrong");
  });
});

describe("原子性(AC-ANS-09、AC-CONC-05)", () => {
  it("公告寫入失敗:全有或全無——進度、序號、關卡紀錄、計時窗都沒有改變,也不產生重複序號;排除故障後同一次提交成功", async () => {
    // 製造故障:先在「下一個序號」放一列,讓公告的 PK 衝突
    sql(`insert into room_events (room_code, seq, kind, nickname, content) values ('${room}', 1, 'system', null, '擋路')`);
    const before = [roomRow(room), lastAnswerAt(), stages(room)].join("#");
    const r = await answer(SA, room, 1, "zebra-9917", 0);
    expect(r.status).not.toBe(200);
    expect([roomRow(room), lastAnswerAt(), stages(room)].join("#")).toBe(before);
    expect(sql(`select count(*) from room_events where room_code = '${room}'`).out).toBe("1");
    sql(`delete from room_events where room_code = '${room}'`);
    const ok = await answer(SA, room, 1, "zebra-9917", 0);
    expect(ok.json.result).toBe("correct");
    expect(sql(`select string_agg(seq::text, ',' order by seq) from room_events where room_code = '${room}'`).out).toBe("1");
  });
  it("關卡紀錄寫入失敗(同一關已有紀錄)也是全有或全無", async () => {
    sql(`insert into room_stages (room_code, stage, start_seq, solved_seq) values ('${room}', 1, 1, 1)`);
    const before = [roomRow(room), lastAnswerAt()].join("#");
    expect((await answer(SA, room, 1, "zebra-9917", 0)).status).not.toBe(200);
    expect([roomRow(room), lastAnswerAt()].join("#")).toBe(before);
    expect(sql(`select count(*) from room_events where room_code = '${room}'`).out).toBe("0");
  });
});

describe("答案從不離開資料庫(AC-ANS-10)", () => {
  const SECRETS = ["zebra-9917", "mango-44", "kiwi 77", "kiwi"];
  const clean = (text: string, label: string) => { for (const s of SECRETS) expect(text.toLowerCase(), `${label} 含 ${s}`).not.toContain(s); };
  it("答對、答錯、過期、被限制、錯誤的回應都不含任何標準答案;同步、房間狀態、加入的回應也沒有", async () => {
    const texts: Array<[string, string]> = [];
    const keep = (label: string, r: { text: string }) => texts.push([label, r.text]);
    keep("答錯", await answer(SA, room, 1, "錯誤的答案", 0));
    keep("被限制", await answer(SA, room, 1, "zebra-9917", 500));
    keep("答對", await answer(SA, room, 1, "zebra-9917", 2000));
    keep("過期", await answer(SB, room, 1, "mango-44", 2000));
    keep("無效 session", await answer(sess("9"), room, 1, "x", 0));
    keep("空答案", await answer(SA, room, 2, "", 9000));
    keep("答第二關(答錯)", await answer(SB, room, 2, "還是錯", 9000));
    keep("答第二關(答對)", await answer(SB, room, 2, "mango-44", 20000));
    keep("答第三關(答對,破關)", await answer(SA, room, 3, "kiwi 77", 40000));
    keep("破關後再提交", await answer(SA, room, 4, "kiwi 77", 60000));
    keep("同步", await rpc("sync_room", { p_session_hash: SA, p_room_code: room, p_after_seq: 0 }));
    keep("加入(破關)", await joinAs(room, "Dave", sess("e")));
    keep("憑證", await rpc("get_player_credential", { p_room_code: room, p_nickname_key: "alice" }));
    for (const [label, text] of texts) clean(text, label);
    // 事件表(公告與聊天)與房間狀態也不含答案
    clean(eventsOf(room), "事件表");
    expect(texts.length).toBeGreaterThan(10);
  }, 60000);
  it("安全事件也不含答案(資料庫不寫入任何含答案的紀錄)", () => {
    clean(sql("select coalesce(string_agg(t::text, '|'), '') from security_events t").out, "security_events");
  });
});

describe("授權與資料表", () => {
  it("anon 不能呼叫 submit_answer", async () => {
    const { anonJwt, restUrl } = await import("../support/stack");
    const res = await fetch(`${restUrl()}/rpc/submit_answer`, { method: "POST", headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` }, body: JSON.stringify({ p_session_hash: SA, p_room_code: room, p_progress: 1, p_answer: "x" }) });
    expect([401, 403]).toContain(res.status);
  });
  it("room_stages 對所有角色(含 service_role)沒有直接權限;房間被刪除時一併刪除", async () => {
    expect(sql("select has_table_privilege('service_role','room_stages','select') or has_table_privilege('anon','room_stages','select') or has_table_privilege('authenticated','room_stages','select')").out).toBe("f");
    await answer(SA, room, 1, "zebra-9917", 0);
    sql(`delete from rooms where room_code = '${room}'`);
    expect(sql("select count(*) from room_stages").out).toBe("0");
  });
});
