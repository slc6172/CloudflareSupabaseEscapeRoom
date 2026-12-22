// 第 21 張(階段 1):容量與頻率上限的資料庫層。S1。
// AC-CAP-02(總數、活躍數、每日)、AC-CAP-03(每小時,整點恢復,被拒不消耗額度)、AC-CHAT-10(每房聊天總量)、
// AC-CONC-04(容量檢查的鎖只由「建房」取得:既有房間的聊天與答題不等待;並行建房不超過上限)。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { spawn } from "node:child_process";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const hex = (n: number, ch: string) => ch.repeat(n);
const PARAMS = "pbkdf2-sha256:600000+hmac-sha256";
const SA = hex(64, "a"), SB = hex(64, "b");
const create = (over: Record<string, unknown> = {}) => rpc("create_room", {
  p_theme_id: "demo-castle", p_nickname: "Alice", p_nickname_key: "alice",
  p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: SA, ...over,
});
const joinAs = (room: string, nick: string, session: string) => rpc("join_room", {
  p_room_code: room, p_nickname: nick, p_nickname_key: nick.toLowerCase(),
  p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4"), p_pin_params: PARAMS, p_session_hash: session,
});
const chat = (session: string, room: string, content: string) => rpc("post_chat", { p_session_hash: session, p_room_code: room, p_content: content });
const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions) || ',' || (select count(*) from room_events)").out;
/** 直接改設定值(資料庫擁有者;繞過 sync_config 的下限,只用於測試)。 */
const DEFAULTS: Record<string, number> = { max_total_rooms: 300, max_active_rooms: 40, active_window_minutes: 10, max_room_creations_per_hour: 60, max_room_creations_per_day: 150, max_chat_events_per_room: 2000 };
const setCfg = (name: string, v: number) => expect(sql(`update app_config set value = '${v}'::jsonb where name = '${name}'`).status).toBe(0);
/** 直接塞 n 間房(不經 RPC):created / active 是 SQL 的時間運算式。 */
const seed = (n: number, created = "now()", active = "now()") => expect(sql(
  `insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at)
   select public.generate_room_code(), 'demo-castle', array[gen_random_uuid()], ${created}, ${active} from generate_series(1, ${n})`).status).toBe(0);
const OLD = "now() - interval '3 days'";

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(() => { expect(sql("truncate rooms cascade").status).toBe(0); });
afterEach(() => { for (const [k, v] of Object.entries(DEFAULTS)) setCfg(k, v); });

describe("建房的容量檢查(AC-CAP-02)", () => {
  it("房間總數達上限 → CAPACITY 且不寫入任何資料;上限減 1 時還能再建一間", async () => {
    setCfg("max_total_rooms", 10); // 設定的下限是 10(信封);更低的值連設定都進不去
    seed(9, OLD, OLD); // 9 間
    const ok = await create();
    expect(ok.status, ok.text).toBe(200); // 第 10 間:剛好到上限(減 1 時還能建)
    const before = counts();
    for (let i = 0; i < 3; i++) {
      const r = await create({ p_nickname: "Bob", p_nickname_key: "bob", p_session_hash: SB });
      expect(code(r)).toBe("CAPACITY"); // PostgREST 對所有 app_error 回 400;對外的 503 由 Worker 對映(見 capacity-api.test.ts)
    }
    expect(counts()).toBe(before);
  });
  it("max_active_rooms:過去 active_window_minutes 內有互動的房間才算;太久沒互動的不算", async () => {
    setCfg("max_active_rooms", 3);
    seed(2, OLD, "now() - interval '11 minutes'"); // 不活躍:不算
    seed(2, OLD, "now() - interval '9 minutes'"); // 活躍
    expect((await create()).status).toBe(200);     // 活躍 3 間(含新房)
    const r = await create({ p_nickname: "Bob", p_nickname_key: "bob", p_session_hash: SB });
    expect(code(r)).toBe("CAPACITY");
    // 時間窗可調:窗縮到 5 分鐘後,9 分鐘前互動的房間不再算活躍
    setCfg("active_window_minutes", 5);
    expect((await create({ p_nickname: "Bob", p_nickname_key: "bob", p_session_hash: SB })).status).toBe(200);
  });
  it("max_room_creations_per_day:今天(UTC)建立的房間達上限 → CAPACITY;昨天以前的不算", async () => {
    setCfg("max_room_creations_per_day", 3);
    seed(5, "date_trunc('day', now() at time zone 'utc') at time zone 'utc' - interval '1 second'", OLD); // 昨天:不算
    seed(3, "now()", OLD);
    expect(code(await create())).toBe("CAPACITY");
    setCfg("max_room_creations_per_day", 4);
    expect((await create()).status).toBe(200);
  });
});

describe("每小時建房上限(AC-CAP-03)", () => {
  it("這個整點內建房達上限 → CAPACITY;上一個整點的不算(下一個整點恢復)", async () => {
    setCfg("max_room_creations_per_hour", 3);
    seed(4, "date_trunc('hour', now()) - interval '1 second'", OLD); // 上一個整點:不算
    seed(3, "now()", OLD);
    expect(code(await create())).toBe("CAPACITY");
  });
  it("上一個整點的建房不影響這個整點", async () => {
    setCfg("max_room_creations_per_hour", 3);
    seed(10, "date_trunc('hour', now()) - interval '1 second'", OLD);
    expect((await create()).status).toBe(200);
  });
  it("被拒的建房不消耗額度:被拒多次後,上限加 1 恰好再放行一間", async () => {
    setCfg("max_room_creations_per_hour", 2);
    seed(2, "now()", OLD);
    for (let i = 0; i < 5; i++) expect(code(await create())).toBe("CAPACITY");
    setCfg("max_room_creations_per_hour", 3);
    expect((await create()).status).toBe(200);
    expect(code(await create({ p_nickname: "Bob", p_nickname_key: "bob", p_session_hash: SB }))).toBe("CAPACITY");
  });
  it("輸入不合法(INVALID_INPUT)的建房不消耗額度、也不被容量蓋過", async () => {
    setCfg("max_room_creations_per_hour", 1);
    expect(code(await create({ p_theme_id: "no-such-theme" }))).toBe("INVALID_INPUT");
    expect((await create()).status).toBe(200);
  });
});

describe("每房聊天事件上限(AC-CHAT-10)", () => {
  let room: string;
  const eventCount = () => Number(sql(`select count(*) from room_events where room_code = '${room}'`).out);
  const chatCount = () => Number(sql(`select chat_event_count from rooms where room_code = '${room}'`).out);
  beforeEach(async () => {
    room = (await create()).json.room_code;
    expect((await joinAs(room, "Bob", SB)).status).toBe(200);
  });
  it("每則聊天讓 chat_event_count 加 1(只算聊天,系統事件不算)", async () => {
    expect(chatCount()).toBe(0);
    expect((await chat(SA, room, "一")).status).toBe(200);
    expect(chatCount()).toBe(1);
    sql(`select public.append_room_event('${room}', 'system', null, null, '公告')`);
    expect(chatCount()).toBe(1);
  });
  it("達上限後新訊息 CAPACITY 且不寫入;剛好第 max 則還能發;不影響別的房間", async () => {
    const max = Number(sql("select value from app_config where name = 'max_chat_events_per_room'").out);
    sql(`update rooms set chat_event_count = ${max - 1} where room_code = '${room}'`);
    expect((await chat(SA, room, "最後一則")).status).toBe(200);
    expect(chatCount()).toBe(max);
    const events = eventCount();
    const r = await chat(SB, room, "太多了");
    expect(code(r)).toBe("CAPACITY");
    expect(eventCount()).toBe(events);
    expect(chatCount()).toBe(max);
    const other = (await create({ p_nickname: "Zed", p_nickname_key: "zed", p_session_hash: hex(64, "c") })).json.room_code;
    expect((await chat(hex(64, "c"), other, "別的房間")).status).toBe(200);
  });
  it("系統事件(換關、公告)不計入,所以聊天額滿後房間仍可繼續解題;額滿時的檢查在頻率限制之前(結果固定為 CAPACITY)", async () => {
    expect((await chat(SA, room, "先發一則")).status).toBe(200); // 讓 Alice 的頻率限制計時窗開著(1 秒內再發會 RATE_LIMITED)
    sql(`update rooms set chat_event_count = 2000 where room_code = '${room}'`);
    sql(`select public.append_room_event('${room}', 'system', null, null, '公告')`);
    expect(chatCount()).toBe(2000);
    expect(code(await chat(SA, room, "一"))).toBe("CAPACITY"); // 同時滿足「額滿」與「太快」:結果固定為 CAPACITY
    expect(code(await chat(SB, room, "二"))).toBe("CAPACITY");
  });
  it("上限讀自設定值(調低後立即生效)", async () => {
    sql(`update rooms set chat_event_count = 200 where room_code = '${room}'`);
    setCfg("max_chat_events_per_room", 200); // 設定的下限是 200
    expect(code(await chat(SA, room, "x"))).toBe("CAPACITY");
  });
});

describe("鎖與並行(AC-CONC-04)", () => {
  const KEY = "hashtextextended('escape-room:create-room', 0)";
  const hold = (secs: number) => {
    const p = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select pg_advisory_lock(${KEY}); select pg_sleep(${secs})`], { stdio: "ignore" });
    return { kill: () => p.kill(), done: new Promise<void>((res) => p.on("exit", () => res())) };
  };
  it("並行建房不超過每小時上限:上限 3、同時 8 個 → 恰好 3 個成功、5 個 CAPACITY", async () => {
    setCfg("max_room_creations_per_hour", 3);
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => create({ p_nickname: `P${i}`, p_nickname_key: `p${i}`, p_session_hash: hex(64, i.toString(16)) })));
    expect(rs.filter((r) => r.status === 200).length).toBe(3);
    expect(rs.filter((r) => code(r) === "CAPACITY").length).toBe(5);
    expect(sql("select count(*) from rooms").out).toBe("3");
  }, 60000);
  it("建房的容量鎖被持有時:既有房間的聊天與答題不等待;建房本身會等到鎖釋放", async () => {
    const room = (await create()).json.room_code;
    expect((await joinAs(room, "Bob", SB)).status).toBe(200);
    const h = hold(4);
    try {
      for (let i = 0; i < 30 && sql("select count(*) from pg_locks where locktype = 'advisory' and granted").out === "0"; i++) await new Promise((r) => setTimeout(r, 200));
      expect(sql("select count(*) from pg_locks where locktype = 'advisory' and granted").out).toBe("1");
      const t0 = Date.now();
      expect((await chat(SA, room, "不等待")).status).toBe(200);
      const ans = await rpc("submit_answer", { p_session_hash: SB, p_room_code: room, p_progress: 1, p_answer: "錯的答案" });
      expect(ans.status, ans.text).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1500);
      const t1 = Date.now();
      const c = await create({ p_nickname: "Zed", p_nickname_key: "zed", p_session_hash: hex(64, "c") });
      expect(c.status, c.text).toBe(200);
      expect(Date.now() - t1).toBeGreaterThan(1200); // 等到持鎖者結束
    } finally { h.kill(); await h.done; }
  }, 30000);
});
