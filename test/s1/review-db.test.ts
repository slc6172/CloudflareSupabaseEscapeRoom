// 第 16 張(階段 1):關卡回顧的資料庫層。S1。
// AC-PROG-03(已解關卡清單)、AC-PROG-04(題目與該關討論期間的聊天)、AC-PROG-05(未解關卡與身分)、AC-ANS-10(不含答案)。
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
const answer = (session: string, room: string, progress: number, text: string, now = 0) =>
  rpc("submit_answer", { p_session_hash: session, p_room_code: room, p_progress: progress, p_answer: text, p_now: at(now) });
const chat = (session: string, room: string, content: string, now = 0) =>
  rpc("post_chat", { p_session_hash: session, p_room_code: room, p_content: content, p_now: at(now) });
const review = (session: string, room: string, stage: unknown) =>
  rpc("get_stage_review", { p_session_hash: session, p_room_code: room, p_stage: stage });
const state = async (session: string, room: string) => (await rpc("sync_room", { p_session_hash: session, p_room_code: room, p_after_seq: 0 })).json.room;
const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];

let room: string;
beforeAll(() => {
  resetContent();
  const dir = makePacks({ "leak-test": packYaml({ id: "leak-test", mode: "random", pick: 3, puzzles: [
    { id: "p1", q: '"第一題"', a: '"zebra-9917"' }, { id: "p2", q: '"第二題"', a: '"mango-44"' }, { id: "p3", q: '"第三題"', a: '"kiwi 77"' },
  ] }) });
  expect(runImport(dir).status).toBe(0);
});
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  const r = await create();
  expect(r.status, r.text).toBe(200);
  room = r.json.room_code;
  expect(sql(`update rooms set puzzle_version_ids = (select array_agg(id order by puzzle_id) from puzzle_versions where puzzle_id in ('p1','p2','p3')) where room_code = '${room}'`).status).toBe(0);
  expect((await joinAs(room, "Bob", SB)).status).toBe(200);
});

/** 走完一段:討論(聊天)後答對目前這關。 */
async function solveStage(stage: number, answerText: string, chats: Array<[string, string]>, base: number) {
  let t = base;
  for (const [s, text] of chats) { expect((await chat(s, room, text, t)).status).toBe(200); t += 2000; }
  expect((await answer(SA, room, stage, answerText, t + 3000)).json.result).toBe("correct");
}

describe("已解關卡清單(AC-PROG-03)", () => {
  it("房間狀態帶 solved_stages:未解任何關為空;進度 P 時為 1 到 P−1;破關後為全部關卡", async () => {
    expect((await state(SA, room)).solved_stages).toEqual([]);
    await solveStage(1, "zebra-9917", [], 0);
    expect((await state(SA, room)).solved_stages).toEqual([1]);
    await solveStage(2, "mango-44", [], 100000);
    expect((await state(SA, room)).solved_stages).toEqual([1, 2]);
    await solveStage(3, "kiwi 77", [], 200000);
    const solved = await state(SA, room);
    expect(solved).toMatchObject({ status: "solved", progress: 4, total: 3 });
    expect(solved.solved_stages).toEqual([1, 2, 3]);
  });
  it("加入與建房回傳的房間狀態也帶 solved_stages", async () => {
    await solveStage(1, "zebra-9917", [], 0);
    const j = await joinAs(room, "Carol", SC);
    expect(j.json.solved_stages).toEqual([1]);
    expect((await create({ p_session_hash: sess("d"), p_nickname: "Zed", p_nickname_key: "zed" })).json.solved_stages).toEqual([]);
  });
});

describe("回顧已解的關卡(AC-PROG-04)", () => {
  it("回傳該關的題目與該關討論期間的聊天:第 1 關從最開始到第一則公告,第 2 關從其後到第二則公告", async () => {
    await solveStage(1, "zebra-9917", [[SA, "第一關:想法一"], [SB, "第一關:想法二"]], 0); // seq 1,2 聊天;3 公告
    await solveStage(2, "mango-44", [[SB, "第二關:討論"], [SA, "第二關:結論"]], 100000);   // seq 4,5 聊天;6 公告
    await chat(SA, room, "第三關:剛開始", 200000);                                         // seq 7
    const one = (await review(SA, room, 1)).json;
    expect(one.stage).toBe(1);
    expect(one.question).toBe("第一題");
    expect(one.events.map((e: any) => [e.seq, e.nickname, e.content])).toEqual([[1, "Alice", "第一關:想法一"], [2, "Bob", "第一關:想法二"]]);
    const two = (await review(SB, room, 2)).json;
    expect(two.question).toBe("第二題");
    expect(two.events.map((e: any) => e.content)).toEqual(["第二關:討論", "第二關:結論"]);
    expect(one.truncated).toBe(false);
  });
  it("事件的形狀與同步相同(序號、類型、暱稱、內容、ISO 時間);只含聊天,不含系統公告", async () => {
    await solveStage(1, "zebra-9917", [[SA, "只有聊天"]], 0);
    const r = (await review(SA, room, 1)).json;
    expect(r.events).toEqual([{ seq: 1, type: "chat", nickname: "Alice", content: "只有聊天", created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) }]);
    expect(r.events.every((e: any) => e.type === "chat")).toBe(true);
  });
  it("沒有任何聊天的關卡:空陣列", async () => {
    await solveStage(1, "zebra-9917", [], 0);
    expect((await review(SA, room, 1)).json.events).toEqual([]);
  });
  it("邊界:公告之後的第一則聊天屬於下一關;每關只含自己討論期間的訊息(不重複、不遺漏)", async () => {
    await solveStage(1, "zebra-9917", [[SA, "A1"]], 0);   // 1 聊天, 2 公告
    await chat(SB, room, "B2", 50000);                      // 3 → 屬於第 2 關
    await solveStage(2, "mango-44", [[SA, "A3"]], 100000); // 4 聊天, 5 公告
    const s1 = (await review(SA, room, 1)).json.events.map((e: any) => e.content);
    const s2 = (await review(SA, room, 2)).json.events.map((e: any) => e.content);
    expect(s1).toEqual(["A1"]);
    expect(s2).toEqual(["B2", "A3"]);
  });
  it("破關後可以回顧最後一關(關卡編號等於題目總數)", async () => {
    await solveStage(1, "zebra-9917", [], 0);
    await solveStage(2, "mango-44", [], 100000);
    await solveStage(3, "kiwi 77", [[SB, "最後一關的討論"]], 200000);
    const r = (await review(SB, room, 3)).json;
    expect(r.question).toBe("第三題");
    expect(r.events.map((e: any) => e.content)).toEqual(["最後一關的討論"]);
  });
  it("單次最多 500 則聊天(防止回應無限大):超過時回最早的 500 則並標示 truncated", async () => {
    const aliceId = sql("select player_id from players where nickname_key = 'alice'").out;
    sql(`do $$ begin for i in 1..600 loop perform public.append_room_event('${room}', 'chat', '${aliceId}', 'Alice', 'm' || i); end loop; end $$`);
    await answer(SA, room, 1, "zebra-9917", 50000);
    const r = (await review(SA, room, 1)).json;
    expect(r.events.length).toBe(500);
    expect(r.events[0].content).toBe("m1");
    expect(r.events[499].content).toBe("m500");
    expect(r.truncated).toBe(true);
  }, 60000);
});

describe("未解的關卡與身分(AC-PROG-05)", () => {
  it("目前正在進行的關、之後的關、超過總數的關、0、負數、null → INVALID_INPUT(有有效 session 時)", async () => {
    await solveStage(1, "zebra-9917", [], 0); // 進度 2
    for (const bad of [2, 3, 4, 100, 0, -1, null]) expect(code(await review(SA, room, bad)), String(bad)).toBe("INVALID_INPUT");
    expect((await review(SA, room, 1)).status).toBe(200);
  });
  it("尚未解任何關:任何關卡都是 INVALID_INPUT", async () => {
    expect(code(await review(SA, room, 1))).toBe("INVALID_INPUT");
  });
  it("已破關:total+1 與更大的編號仍是 INVALID_INPUT", async () => {
    await solveStage(1, "zebra-9917", [], 0); await solveStage(2, "mango-44", [], 100000); await solveStage(3, "kiwi 77", [], 200000);
    expect(code(await review(SA, room, 4))).toBe("INVALID_INPUT");
    expect((await review(SA, room, 3)).status).toBe(200);
  });
  it("無效或別房的 session、被取代的 session → INVALID_TOKEN;同時 session 無效與關卡無效 → 先 INVALID_TOKEN", async () => {
    await solveStage(1, "zebra-9917", [], 0);
    const other = (await create({ p_session_hash: sess("e"), p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    expect(code(await review(sess("9"), room, 1))).toBe("INVALID_TOKEN");
    expect(code(await review(sess("e"), room, 1))).toBe("INVALID_TOKEN");
    expect(other).toBeTruthy();
    for (const badStage of [99, 0, -1, null]) expect(code(await review(sess("9"), room, badStage)), String(badStage)).toBe("INVALID_TOKEN");
    const fresh = sess("f");
    await rpc("join_room", { p_room_code: room, p_nickname: "Alice", p_nickname_key: "alice", p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: fresh });
    expect(code(await review(SA, room, 1))).toBe("INVALID_TOKEN");
    expect((await review(fresh, room, 1)).status).toBe(200);
  });
  it.each([["房間代碼格式錯", "abc", SA], ["session 格式錯", undefined, "zz"]])("%s → INVALID_INPUT", async (_n, badRoom, badSession) => {
    const r = await rpc("get_stage_review", { p_session_hash: badSession ?? SA, p_room_code: badRoom ?? room, p_stage: 1 });
    expect(code(r)).toBe("INVALID_INPUT");
  });
});

describe("房間之間互相隔離", () => {
  it("另一個房間同樣的關卡編號(區間不同、而且先寫入),回顧只會看到自己房間的聊天與自己的區間", async () => {
    // 別房先完成第 1 關(它的區間紀錄在資料表中排在前面),再把它的區間改成與本房不重疊
    const other = (await create({ p_session_hash: sess("e"), p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    sql(`update rooms set puzzle_version_ids = (select array_agg(id order by puzzle_id) from puzzle_versions where puzzle_id in ('p1','p2','p3')) where room_code = '${other}'`);
    expect((await chat(sess("e"), other, "另一房的祕密", 0)).status).toBe(200);
    expect((await answer(sess("e"), other, 1, "zebra-9917", 9000)).json.result).toBe("correct");
    sql(`update room_stages set start_seq = 100, solved_seq = 101 where room_code = '${other}'`);
    await solveStage(1, "zebra-9917", [[SA, "本房的話"]], 0);
    const mine = (await review(SA, room, 1)).text;
    expect(mine).toContain("本房的話");
    expect(mine).not.toContain("另一房的祕密");
  });
});

describe("資料不一致時失敗關閉", () => {
  it("已解開的關卡卻沒有區間紀錄:INTERNAL,不回傳空的回顧", async () => {
    await solveStage(1, "zebra-9917", [[SA, "討論"]], 0);
    sql(`delete from room_stages where room_code = '${room}'`);
    expect(code(await review(SA, room, 1))).toBe("INTERNAL");
  });
});

describe("唯讀、不取鎖、不洩漏", () => {
  it("房間列被鎖住時回顧立即回應,而且不寫入任何資料", async () => {
    await solveStage(1, "zebra-9917", [[SA, "討論"]], 0);
    const p = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select 1 from rooms where room_code = '${room}' for update; select pg_sleep(3)`], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 800));
      const before = sql(`select last_seq || '/' || last_activity_at || '/' || (select count(*) from room_events) from rooms where room_code = '${room}'`).out;
      const t0 = Date.now();
      expect((await review(SA, room, 1)).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1200);
      expect(sql(`select last_seq || '/' || last_activity_at || '/' || (select count(*) from room_events) from rooms where room_code = '${room}'`).out).toBe(before);
    } finally { p.kill(); }
  }, 30000);
  it("回顧結果不含任何標準答案(含題目與聊天以外的欄位),包含破關後逐關回顧", async () => {
    await solveStage(1, "zebra-9917", [[SA, "這題很難"]], 0);
    await solveStage(2, "mango-44", [], 100000);
    await solveStage(3, "kiwi 77", [], 200000);
    for (const stage of [1, 2, 3]) {
      const text = (await review(SA, room, stage)).text.toLowerCase();
      for (const secret of ["zebra-9917", "mango-44", "kiwi 77", "kiwi"]) expect(text, `第 ${stage} 關含 ${secret}`).not.toContain(secret);
      expect(text).not.toMatch(/"answer"/);
    }
  });
  it("anon 不能呼叫 get_stage_review", async () => {
    const { anonJwt, restUrl } = await import("../support/stack");
    const res = await fetch(`${restUrl()}/rpc/get_stage_review`, { method: "POST", headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` }, body: JSON.stringify({ p_session_hash: SA, p_room_code: room, p_stage: 1 }) });
    expect([401, 403]).toContain(res.status);
  });
});
