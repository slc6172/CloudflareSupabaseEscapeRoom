// 第 14 張(階段 1):聊天、序號與同步的資料庫層。S1。
// AC-CHAT-01~07、AC-VAL-07、AC-SYNC-01~04、AC-CONC-03(同步唯讀不取鎖)、AC-CONC-04(兩房互不等待)。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import path from "node:path";
import { spawn } from "node:child_process";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const hex = (n: number, ch: string) => ch.repeat(n);
const PARAMS = "pbkdf2-sha256:600000+hmac-sha256";
const T0 = Date.parse("2026-11-15T12:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const sess = (c: string) => hex(64, c);
const SA = sess("a"), SB = sess("b"), SC = sess("c");

const create = (over: Record<string, unknown> = {}) => rpc("create_room", {
  p_theme_id: "demo-castle", p_nickname: "Alice", p_nickname_key: "alice",
  p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: SA, ...over,
});
const joinAs = (room: string, nick: string, session: string) => rpc("join_room", {
  p_room_code: room, p_nickname: nick, p_nickname_key: nick.toLowerCase(),
  p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4"), p_pin_params: PARAMS, p_session_hash: session,
});
const chat = (session: string, room: string, content: string, now: number | null = 0) =>
  rpc("post_chat", { p_session_hash: session, p_room_code: room, p_content: content, p_now: now === null ? null : at(now) });
const sync = (session: string, room: string, after: number, over: Record<string, unknown> = {}) =>
  rpc("sync_room", { p_session_hash: session, p_room_code: room, p_after_seq: after, ...over });
const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];
const system = (room: string, text: string) => sql(`select public.append_room_event('${room}', 'system', null, null, '${text}')`);
const eventsCount = (room: string) => sql(`select count(*) from room_events where room_code = '${room}'`).out;

let room: string;
beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  const r = await create();
  expect(r.status, r.text).toBe(200);
  room = r.json.room_code;
  expect((await joinAs(room, "Bob", SB)).status).toBe(200);
});

describe("發聊天(AC-CHAT-01、AC-VAL-07)", () => {
  it("發送者由伺服端依 session 決定;訊息帶房間內遞增序號;首尾空白去除;時間是 ISO 字串", async () => {
    const r = await chat(SA, room, "  大家好  ");
    expect(r.status, r.text).toBe(200);
    expect(r.json.event).toEqual({ seq: 1, type: "chat", nickname: "Alice", content: "大家好", created_at: expect.stringMatching(/^2026-11-15T12:00:00(\.000)?\+00:00$|^2026-11-15T12:00:00(\.000)?Z$/) });
    expect(r.json.last_seq).toBe(1);
    const b = await chat(SB, room, "我是 Bob", 5000);
    expect(b.json.event).toMatchObject({ seq: 2, nickname: "Bob" });
    expect(sql(`select count(*) from room_events where room_code = '${room}' and kind = 'chat' and player_id is not null`).out).toBe("2");
  });
  it("RPC 沒有任何參數能讓呼叫端指定發送者(送了也被拒絕)", async () => {
    const r = await rpc("post_chat", { p_session_hash: SA, p_room_code: room, p_content: "hi", p_nickname: "Bob" });
    expect(r.status).not.toBe(200);
  });
  it("更新房間的最後序號與最後活動時間", async () => {
    sql(`update rooms set last_activity_at = '2020-01-01T00:00:00Z' where room_code = '${room}'`);
    await chat(SA, room, "hi", null);
    expect(sql(`select last_seq from rooms where room_code = '${room}'`).out).toBe("1");
    expect(sql(`select last_activity_at > now() - interval '1 minute' from rooms where room_code = '${room}'`).out).toBe("t");
  });
  it("500 字剛好接受(以字元計,不是位元組);501 字、空白、純空白被拒絕且不儲存", async () => {
    expect((await chat(SA, room, "字".repeat(500), 0)).status).toBe(200);
    for (const [i, bad] of ["字".repeat(501), "", "   ", "\n\t "].entries()) {
      const r = await chat(SB, room, bad, 10000 + i * 5000);
      expect(code(r), JSON.stringify(bad.slice(0, 5))).toBe("INVALID_INPUT");
    }
    expect(eventsCount(room)).toBe("1");
  });
  it("空白去除後才計長度:前後各有空白的 500 字仍接受", async () => {
    expect((await chat(SA, room, ` ${"a".repeat(500)} `)).status).toBe(200);
  });
  it("輸入格式錯誤(房間代碼、session 雜湊)→ INVALID_INPUT", async () => {
    expect(code(await chat(SA, "abc", "hi"))).toBe("INVALID_INPUT");
    expect(code(await chat("zz", room, "hi"))).toBe("INVALID_INPUT");
  });
});

describe("序號(AC-CHAT-02)", () => {
  it("聊天與系統公告交錯:連續、無空洞、不重複", async () => {
    await chat(SA, room, "一", 0);
    system(room, "公告一");
    await chat(SB, room, "二", 0);
    system(room, "公告二");
    await chat(SA, room, "三", 2000);
    expect(sql(`select string_agg(seq::text || ':' || kind, ',' order by seq) from room_events where room_code = '${room}'`).out).toBe("1:chat,2:system,3:chat,4:system,5:chat");
    expect(sql(`select last_seq from rooms where room_code = '${room}'`).out).toBe("5");
  });
  it("兩個房間的序號互不干擾", async () => {
    const other = (await create({ p_session_hash: SC, p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    await chat(SA, room, "a", 0); await chat(SC, other, "z", 0); await chat(SB, room, "b", 0);
    expect(sql(`select string_agg(seq::text, ',' order by seq) from room_events where room_code = '${room}'`).out).toBe("1,2");
    expect(sql(`select string_agg(seq::text, ',' order by seq) from room_events where room_code = '${other}'`).out).toBe("1");
  });
  it("並行:8 位玩家同時發言,加上並行的系統公告,序號仍連續無空洞", async () => {
    const sessions = [SA, SB];
    for (let i = 3; i <= 8; i++) { const s = sess(i.toString(16)); sessions.push(s); expect((await joinAs(room, `P${i}`, s)).status).toBe(200); }
    const rs = await Promise.all(sessions.map((s) => chat(s, room, "同時", null)));
    expect(rs.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(sql(`select string_agg(seq::text, ',' order by seq) from room_events where room_code = '${room}'`).out).toBe("1,2,3,4,5,6,7,8");
  }, 60000);
  it("append_room_event 與 post_chat 不對外開放(service_role 也不能直接呼叫 append_room_event)", async () => {
    const r = await rpc("append_room_event", { p_room_code: room, p_kind: "system", p_player_id: null, p_nickname: null, p_content: "x" });
    expect([401, 403, 404]).toContain(r.status);
  });
});

describe("頻率限制(AC-CHAT-03、04、05)", () => {
  it("1 秒內第二則 → RATE_LIMITED,不儲存;差 1 毫秒仍被拒;剛好 1 秒接受", async () => {
    expect((await chat(SA, room, "一", 0)).status).toBe(200);
    expect(code(await chat(SA, room, "二", 500))).toBe("RATE_LIMITED");
    expect(code(await chat(SA, room, "二", 999))).toBe("RATE_LIMITED");
    expect(eventsCount(room)).toBe("1");
    expect((await chat(SA, room, "三", 1000)).status).toBe(200);
  });
  it("被拒不推進計時窗:0 接受、500 被拒、1000 仍然接受(窗從 0 起算,不是從 500)", async () => {
    await chat(SA, room, "一", 0);
    await chat(SA, room, "二", 500);
    expect((await chat(SA, room, "三", 1000)).status).toBe(200);
  });
  it("範圍是玩家 × 房間:同房另一位玩家不受影響;同暱稱在另一個房間不受影響", async () => {
    await chat(SA, room, "一", 0);
    expect((await chat(SB, room, "Bob 同時", 0)).status).toBe(200);
    const other = (await create({ p_session_hash: SC })).json.room_code; // 另一個房間的 Alice
    expect((await chat(SC, other, "另一房", 0)).status).toBe(200);
  });
  it("超過 500 字 → INVALID_INPUT 且不消耗額度:同一瞬間緊接著的有效訊息被接受", async () => {
    expect(code(await chat(SA, room, "x".repeat(501), 0))).toBe("INVALID_INPUT");
    expect((await chat(SA, room, "有效", 0)).status).toBe(200);
  });
  it("頻率限制不為被拒的請求寫入任何資料(players、rooms、events 都不變)", async () => {
    await chat(SA, room, "一", 0);
    const snap = () => sql(`select md5((select string_agg(t::text,'|' order by t::text) from (select last_chat_at::text t from players union all select last_seq::text||last_activity_at::text from rooms union all select seq::text from room_events) q))`).out;
    const before = snap();
    expect(code(await chat(SA, room, "太快", 300))).toBe("RATE_LIMITED");
    expect(snap()).toBe(before);
  });
});

describe("身分(AC-CHAT-06)", () => {
  it("無效 session → INVALID_TOKEN(絕不是 RATE_LIMITED),也不為陌生人計數", async () => {
    for (let i = 0; i < 3; i++) expect(code(await chat(sess("9"), room, "hi", 0)), `第 ${i + 1} 次`).toBe("INVALID_TOKEN");
    expect(eventsCount(room)).toBe("0");
  });
  it("別的房間的 session → INVALID_TOKEN", async () => {
    const other = (await create({ p_session_hash: SC, p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    expect(code(await chat(SC, room, "hi"))).toBe("INVALID_TOKEN");
    expect(other).toBeTruthy();
  });
  it("被新登入取代的舊 session → INVALID_TOKEN;新的 session 可以發言", async () => {
    const fresh = sess("d");
    expect((await rpc("join_room", { p_room_code: room, p_nickname: "Alice", p_nickname_key: "alice", p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: fresh })).status).toBe(200);
    expect(code(await chat(SA, room, "舊的"))).toBe("INVALID_TOKEN");
    expect((await chat(fresh, room, "新的")).status).toBe(200);
  });
  it("同時有無效 session 與超長內容時,先回 INVALID_TOKEN(先驗身分)", async () => {
    expect(code(await chat(sess("9"), room, "x".repeat(501)))).toBe("INVALID_TOKEN");
  });
});

describe("鎖與並行(AC-CONC-04)", () => {
  const hold = (r: string, secs: number) => {
    const p = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select 1 from rooms where room_code = '${r}' for update; select pg_sleep(${secs})`], { stdio: "ignore" });
    return { kill: () => p.kill(), done: new Promise<void>((res) => p.on("exit", () => res())) };
  };
  it("房間列被鎖住時:同房的聊天會等待,另一個房間的聊天不等待", async () => {
    const other = (await create({ p_session_hash: SC, p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    const h = hold(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const t0 = Date.now();
      expect((await chat(SC, other, "另一房", null)).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1200);
      const t1 = Date.now();
      expect((await chat(SA, room, "同房", null)).status).toBe(200);
      expect(Date.now() - t1).toBeGreaterThan(1200);
    } finally { h.kill(); await h.done; }
  }, 30000);
  it("同一位玩家同時送出兩則:恰好一則成功、一則 RATE_LIMITED(頻率限制在鎖內判斷,並行無法繞過)", async () => {
    const rs = await Promise.all([chat(SA, room, "同時一", null), chat(SA, room, "同時二", null)]);
    expect(rs.map((r) => (r.status === 200 ? "OK" : code(r))).sort()).toEqual(["OK", "RATE_LIMITED"]);
    expect(eventsCount(room)).toBe("1");
  }, 30000);
  it("等鎖期間 session 被取代(或刪除):取得鎖後再確認身分,得到 INVALID_TOKEN,不寫入", async () => {
    const h = hold(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 600));
      const pending = chat(SA, room, "等鎖中的訊息", null);
      await new Promise((r) => setTimeout(r, 600));
      sql(`delete from sessions where session_hash = '${SA}'`);
      const r = await pending;
      expect(code(r)).toBe("INVALID_TOKEN");
    } finally { h.kill(); await h.done; }
    expect(eventsCount(room)).toBe("0");
  }, 30000);
  it("無效輸入與無效 session 不需要等待鎖(先於取鎖就拒絕)", async () => {
    await chat(SA, room, "一", 0);
    const h = hold(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const t0 = Date.now();
      expect(code(await chat(SA, room, "x".repeat(501), 0))).toBe("INVALID_INPUT");
      expect(code(await chat(sess("9"), room, "hi", 0))).toBe("INVALID_TOKEN");
      expect(Date.now() - t0).toBeLessThan(1200);
    } finally { h.kill(); await h.done; }
  }, 30000);
});

describe("同步(AC-SYNC-01~04)", () => {
  it("依序號遞增回傳;時間是 ISO 字串;系統公告與聊天一起;房間狀態與目前題目一起回傳,不含答案", async () => {
    await chat(SA, room, "一", 0); system(room, "公告"); await chat(SB, room, "二", 0);
    const r = await sync(SA, room, 0);
    expect(r.status, r.text).toBe(200);
    expect(r.json.events.map((e: any) => [e.seq, e.type, e.nickname, e.content])).toEqual([[1, "chat", "Alice", "一"], [2, "system", null, "公告"], [3, "chat", "Bob", "二"]]);
    for (const e of r.json.events) expect(e.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|\+00:00)$/);
    expect(r.json.last_seq).toBe(3);
    expect(r.json.has_more).toBe(false);
    expect(r.json.room).toMatchObject({ room_code: room, status: "active", progress: 1, total: 5 });
    expect(typeof r.json.room.question).toBe("string");
    expect(r.text).not.toMatch(/answer/i);
  });
  it("只回序號大於客戶端序號的事件;無新事件 → 空陣列、最後序號不變", async () => {
    await chat(SA, room, "一", 0); await chat(SB, room, "二", 0);
    const r = await sync(SA, room, 1);
    expect(r.json.events.map((e: any) => e.seq)).toEqual([2]);
    const none = await sync(SA, room, 2);
    expect(none.json).toMatchObject({ events: [], last_seq: 2, has_more: false });
  });
  it("超過上限(預設 100)只回前 100 則,最後序號是最後一則回傳的,可以續取", async () => {
    sql(`do $$ begin for i in 1..150 loop perform public.append_room_event('${room}', 'system', null, null, 'e' || i); end loop; end $$`);
    const p1 = await sync(SA, room, 0);
    expect(p1.json.events.length).toBe(100);
    expect(p1.json.events[0].seq).toBe(1);
    expect(p1.json.last_seq).toBe(100);
    expect(p1.json.has_more).toBe(true);
    const p2 = await sync(SA, room, p1.json.last_seq);
    expect(p2.json.events.length).toBe(50);
    expect(p2.json.events[0].seq).toBe(101);
    expect(p2.json.last_seq).toBe(150);
    expect(p2.json.has_more).toBe(false);
  });
  it("p_limit 可以縮小單次數量,但不能超過設定的上限", async () => {
    sql(`do $$ begin for i in 1..120 loop perform public.append_room_event('${room}', 'system', null, null, 'e' || i); end loop; end $$`);
    expect((await sync(SA, room, 0, { p_limit: 10 })).json.events.length).toBe(10);
    expect((await sync(SA, room, 0, { p_limit: 1000 })).json.events.length).toBe(100);
  });
  it("不會回別的房間的事件", async () => {
    const other = (await create({ p_session_hash: SC, p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    await chat(SC, other, "祕密的另一房", 0);
    await chat(SA, room, "本房", 0);
    expect((await sync(SA, room, 0)).text).not.toContain("祕密的另一房");
  });

  it("客戶端序號與房間最後序號相同:不讀取事件資料表(把表改名後仍然成功)", async () => {
    await chat(SA, room, "一", 0);
    expect(sql("alter table room_events rename to room_events_x").status).toBe(0);
    try {
      const r = await sync(SA, room, 1);
      expect(r.status, r.text).toBe(200);
      expect(r.json).toMatchObject({ events: [], last_seq: 1 });
    } finally { sql("alter table room_events_x rename to room_events"); }
  });
  it("客戶端序號大於房間最後序號(不該發生):不假設已追上,改為讀取確認;回報伺服端真實的最後序號", async () => {
    await chat(SA, room, "一", 0); await chat(SB, room, "二", 0);
    const r = await sync(SA, room, 999);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ events: [], last_seq: 2, has_more: false });
    // 證明它確實讀了事件表:表不存在時失敗
    expect(sql("alter table room_events rename to room_events_x").status).toBe(0);
    try { expect((await sync(SA, room, 999)).status).not.toBe(200); } finally { sql("alter table room_events_x rename to room_events"); }
  });
  it("客戶端序號小於房間最後序號時會讀取事件(對照組:改名後失敗)", async () => {
    await chat(SA, room, "一", 0);
    expect(sql("alter table room_events rename to room_events_x").status).toBe(0);
    try { expect((await sync(SA, room, 0)).status).not.toBe(200); } finally { sql("alter table room_events_x rename to room_events"); }
  });

  it("無效 session、別的房間的 session、被取代的 session → INVALID_TOKEN,不洩漏任何房間資料", async () => {
    const other = (await create({ p_session_hash: SC, p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    await chat(SA, room, "本房的話", 0);
    for (const [s, r] of [[sess("9"), room], [SC, room], [SA, other]] as const) {
      const res = await sync(s, r, 0);
      expect(code(res)).toBe("INVALID_TOKEN");
      expect(res.text).not.toMatch(/本房的話|question|progress|events/);
    }
  });
  it("輸入檢查:負的序號、非數字、格式錯的房間代碼與 session → INVALID_INPUT", async () => {
    for (const over of [{ p_after_seq: -1 }, { p_limit: 0 }, { p_limit: -5 }]) expect(code(await sync(SA, room, 0, over))).toBe("INVALID_INPUT");
    expect(code(await sync(SA, "abc", 0))).toBe("INVALID_INPUT");
    expect(code(await sync("zz", room, 0))).toBe("INVALID_INPUT");
  });
  it("唯讀:房間列被鎖住時,同步立即回應,而且不寫入任何資料(AC-CONC-03)", async () => {
    await chat(SA, room, "一", 0);
    const snap = () => sql(`select md5((select string_agg(t::text,'|' order by t::text) from (select * from rooms union all select null,null,null,null,null,null,null where false) t))`).out;
    const p = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select 1 from rooms where room_code = '${room}' for update; select pg_sleep(3)`], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 800));
      const before = sql(`select last_seq || '/' || last_activity_at from rooms where room_code = '${room}'`).out;
      const t0 = Date.now();
      expect((await sync(SA, room, 0)).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1200);
      expect(sql(`select last_seq || '/' || last_activity_at from rooms where room_code = '${room}'`).out).toBe(before);
      void snap;
    } finally { p.kill(); }
  }, 30000);
});

describe("授權與資料表", () => {
  it("anon 不能呼叫 post_chat 與 sync_room", async () => {
    const { anonJwt, restUrl } = await import("../support/stack");
    for (const [fn, body] of [["post_chat", { p_session_hash: SA, p_room_code: room, p_content: "x" }], ["sync_room", { p_session_hash: SA, p_room_code: room, p_after_seq: 0 }]] as const) {
      const res = await fetch(`${restUrl()}/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` }, body: JSON.stringify(body) });
      expect([401, 403], fn).toContain(res.status);
    }
  });
  it("room_events 對所有角色(含 service_role)沒有直接權限", () => {
    expect(sql("select has_table_privilege('service_role','room_events','select') or has_table_privilege('anon','room_events','select') or has_table_privilege('authenticated','room_events','select')").out).toBe("f");
  });
  it("房間被刪除時事件一併刪除(級聯)", async () => {
    await chat(SA, room, "一", 0);
    sql(`delete from rooms where room_code = '${room}'`);
    expect(sql("select count(*) from room_events").out).toBe("0");
  });
});
