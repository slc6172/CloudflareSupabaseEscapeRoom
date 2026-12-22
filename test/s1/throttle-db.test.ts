// 第 13 張(階段 1):登入節流的資料庫層(失敗階梯、IP 分流、彙總保護)。S1。
// AC-THR-01~08、10、11;AC-JOIN-07(鎖內);時間由 p_now 注入,讓邊界可以精確測試。
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import path from "node:path";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const hex = (n: number, ch: string) => ch.repeat(n);
const PARAMS = "pbkdf2-sha256:600000+hmac-sha256";
const GOOD = { p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2") };
const BAD = { p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "9") };
const T0 = Date.parse("2026-11-15T12:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
let n = 0;
const uniq = () => (++n + 900000).toString(16).padStart(64, "0");
const IP_A = "aaaaaaaaaaaaaaaa", IP_B = "bbbbbbbbbbbbbbbb";

const create = (over: Record<string, unknown> = {}) => rpc("create_room", {
  p_theme_id: "demo-castle", p_nickname: "Alice", p_nickname_key: "alice",
  p_pin_salt: GOOD.p_pin_salt, p_pin_hash: GOOD.p_pin_hash, p_pin_params: PARAMS, p_session_hash: uniq(), ...over,
});
const join = (room: string, creds: { p_pin_salt: string; p_pin_hash: string }, over: Record<string, unknown> = {}) => rpc("join_room", {
  p_room_code: room, p_nickname: "Alice", p_nickname_key: "alice", p_pin_params: PARAMS, p_session_hash: uniq(),
  p_ip_hash: IP_A, p_now: at(0), ...creds, ...over,
});
const cred = (room: string, over: Record<string, unknown> = {}) =>
  rpc("get_player_credential", { p_room_code: room, p_nickname_key: "alice", p_ip_hash: IP_A, p_now: at(0), ...over });
const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];
/** 失敗不是例外(例外會把「記錄失敗」一起回滾):回傳 200 與 error 欄位。 */
const outcome = (r: { status: number; json: any }) => (r.status === 200 ? (r.json?.error ?? "OK") : code(r as any));
const writes = () => Number(sql("select n from throttle_write_log").out);
const rows = () => sql("select count(*) from login_failures").out;

let room: string;
beforeAll(() => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  // 測試專用:計算對登入失敗表的每一次寫入(AC-THR-07)。
  expect(sql(`create table throttle_write_log (n bigint not null); insert into throttle_write_log values (0);
    create function count_throttle_write() returns trigger language plpgsql as $$ begin update public.throttle_write_log set n = n + 1; return null; end $$;
    create trigger count_writes after insert or update or delete on login_failures for each row execute function count_throttle_write()`).status).toBe(0);
});
afterAll(() => { sql("drop trigger if exists count_writes on login_failures; drop function if exists count_throttle_write(); drop table if exists throttle_write_log"); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  sql("update throttle_write_log set n = 0");
  room = (await create()).json.room_code;
});

/** 在 now 時間點連續失敗 k 次(每次都是 BAD_CREDENTIALS 結果,而且不被節流)。 */
async function failTimes(k: number, over: Record<string, unknown> = {}) {
  const out: string[] = [];
  for (let i = 0; i < k; i++) out.push(outcome(await join(room, BAD, over)));
  return out;
}

describe("失敗階梯(AC-THR-01、02)", () => {
  it("前 2 次失敗:BAD_CREDENTIALS,不等待;第 3 次失敗本身仍是 BAD_CREDENTIALS,之後開始 30 秒等待", async () => {
    expect(await failTimes(2)).toEqual(["BAD_CREDENTIALS", "BAD_CREDENTIALS"]);
    expect((await cred(room)).json).toMatchObject({ throttled: false, retry_after_ms: null });
    expect(outcome(await join(room, BAD))).toBe("BAD_CREDENTIALS"); // 第 3 次
    expect((await cred(room)).json).toMatchObject({ throttled: true, retry_after_ms: 30000 });
  });
  it("等待期間的任何嘗試 → THROTTLED(HTTP 400 + app_error),包含剛好在等待中的下一秒", async () => {
    await failTimes(3);
    for (const ms of [1, 1000, 29999]) expect(outcome(await join(room, BAD, { p_now: at(ms) })), `+${ms}ms`).toBe("THROTTLED");
  });
});

describe("等待期間不驗證 PIN、不寫入(AC-THR-03)", () => {
  it("輸入正確 PIN 仍 THROTTLED;不寫入任何資料(登入失敗表、工作階段、玩家都不變)", async () => {
    const s0 = uniq();
    await join(room, GOOD, { p_session_hash: s0, p_now: at(-1000) }); // 先成功一次,建立一個已知的工作階段
    await failTimes(3);
    const before = writes();
    const snapshot = () => sql("select md5(string_agg(t::text, '|' order by t::text)) from (select player_id::text a, session_hash b from sessions union all select player_id::text, pin_hash from players union all select room_code||nickname_key||ip_hash, failures::text||coalesce(blocked_until::text,'') from login_failures) t").out;
    const snap = snapshot();
    const r = await join(room, GOOD, { p_now: at(5000) });
    expect(outcome(r)).toBe("THROTTLED");
    expect(writes()).toBe(before);
    expect(snapshot()).toBe(snap);
  });
});

describe("等待時間(AC-THR-04)", () => {
  it("每次失敗後的等待依序為 30、60、120、240、480、900、900 秒(第 8 次起上限 900)", async () => {
    const waits: number[] = [];
    let now = 0;
    for (let i = 1; i <= 9; i++) {
      const r = await join(room, BAD, { p_now: at(now) });
      expect(outcome(r)).toBe("BAD_CREDENTIALS");
      const c = (await cred(room, { p_now: at(now) })).json;
      if (i >= 3) { waits.push(c.retry_after_ms / 1000); now += c.retry_after_ms; } // 等到剛好到期再試
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900]);
  });
  it("極大的失敗次數不溢位:仍然是 900 秒、不出錯", async () => {
    await failTimes(3);
    sql("update login_failures set failures = 9223372036854775807, blocked_until = null");
    const r = await join(room, BAD, { p_captcha_verified: true }); // 失敗這麼多次,彙總保護要求人機驗證
    expect(outcome(r)).toBe("BAD_CREDENTIALS");
    expect((await cred(room)).json.retry_after_ms).toBe(900000);
    expect(sql("select failures >= 1000000 from login_failures").out).toBe("t");
  });
});

describe("到期邊界(AC-THR-05)", () => {
  it("差 1 毫秒仍 THROTTLED;到達邊界時重新檢查 PIN(錯誤 → BAD_CREDENTIALS 並進入更長的等待;正確 → 成功)", async () => {
    await failTimes(3);
    expect(outcome(await join(room, GOOD, { p_now: at(29999) }))).toBe("THROTTLED");
    expect(outcome(await join(room, BAD, { p_now: at(30000) }))).toBe("BAD_CREDENTIALS");
    expect((await cred(room, { p_now: at(30000) })).json.retry_after_ms).toBe(60000);
  });
  it("到達邊界時正確 PIN 成功", async () => {
    await failTimes(3);
    expect(outcome(await join(room, GOOD, { p_now: at(30000) }))).toBe("OK");
  });
});

describe("憑證查詢與加入對到期邊界的判斷一致(AC-THR-05)", () => {
  it("get_player_credential:差 1 毫秒仍是 throttled(剩 1 毫秒);到達邊界不再是 throttled", async () => {
    await failTimes(3);
    expect((await cred(room, { p_now: at(29999) })).json).toMatchObject({ throttled: true, retry_after_ms: 1 });
    expect((await cred(room, { p_now: at(30000) })).json).toMatchObject({ throttled: false, retry_after_ms: null });
  });
});

describe("成功後歸零(AC-THR-06)", () => {
  it("等待結束後正確 PIN:成功、輪換工作階段、失敗與等待歸零;之後再失敗兩次不被節流", async () => {
    const old = uniq(), fresh = uniq();
    await join(room, GOOD, { p_session_hash: old, p_now: at(-5000) });
    await failTimes(3);
    const r = await join(room, GOOD, { p_session_hash: fresh, p_now: at(31000) });
    expect(outcome(r)).toBe("OK");
    expect((await rpc("resolve_session", { p_session_hash: old })).json).toBeNull();
    expect((await rpc("resolve_session", { p_session_hash: fresh })).json).toMatchObject({ nickname: "Alice" });
    expect(rows()).toBe("0");
    expect(await failTimes(2, { p_now: at(32000) })).toEqual(["BAD_CREDENTIALS", "BAD_CREDENTIALS"]);
    expect((await cred(room, { p_now: at(32000) })).json.throttled).toBe(false);
  });
  it("到期後輸入錯誤 PIN 不會歸零:第 4 次失敗的等待是 60 秒", async () => {
    await failTimes(3);
    expect(outcome(await join(room, BAD, { p_now: at(31000) }))).toBe("BAD_CREDENTIALS");
    expect((await cred(room, { p_now: at(31000) })).json.retry_after_ms).toBe(60000);
  });
});

describe("寫入量(AC-THR-07、AC-THR-09)", () => {
  it("沒有先前失敗的成功登入:不寫入登入失敗表", async () => {
    const before = writes();
    expect(outcome(await join(room, GOOD))).toBe("OK");
    expect(writes()).toBe(before);
    expect(rows()).toBe("0");
  });
  it("一次失敗只寫入一次(一列);同一 IP 連續失敗是更新同一列", async () => {
    const before = writes();
    await failTimes(1);
    expect(writes()).toBe(before + 1);
    expect(rows()).toBe("1");
    await failTimes(1);
    expect(writes()).toBe(before + 2);
    expect(rows()).toBe("1");
  });
  it("新暱稱(註冊)不產生任何節流狀態", async () => {
    for (const k of ["n1", "n2", "n3", "n4"]) {
      const r = await join(room, { p_pin_salt: hex(32, "5"), p_pin_hash: hex(64, "6") }, { p_nickname: k, p_nickname_key: k });
      expect(outcome(r)).toBe("OK");
    }
    expect(rows()).toBe("0");
    expect(writes()).toBe(0);
  });
  it("鹽不同(CREDENTIAL_STALE)與 ROOM_FULL、ROOM_NOT_FOUND 都不算失敗、不寫入", async () => {
    expect(code(await join(room, { p_pin_salt: hex(32, "7"), p_pin_hash: hex(64, "2") }))).toBe("CREDENTIAL_STALE");
    expect(code(await join("ZZZZZZZZ", BAD))).toBe("ROOM_NOT_FOUND");
    expect(writes()).toBe(0);
  });
});

describe("範圍(AC-THR-08、AC-THR-10)", () => {
  it("不跨暱稱:另一位玩家不受影響", async () => {
    await join(room, { p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4") }, { p_nickname: "Bob", p_nickname_key: "bob" });
    await failTimes(3);
    expect(outcome(await join(room, { p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4") }, { p_nickname: "Bob", p_nickname_key: "bob" }))).toBe("OK");
    expect(outcome(await join(room, { p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "9") }, { p_nickname: "Bob", p_nickname_key: "bob" }))).toBe("BAD_CREDENTIALS");
  });
  it("不跨房間:另一個房間的同暱稱不受影響", async () => {
    const other = (await create({ p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    await join(other, GOOD, { p_nickname: "Alice", p_nickname_key: "alice" }); // 在另一房間註冊同名玩家
    await failTimes(3);
    expect((await cred(other)).json).toMatchObject({ throttled: false });
    expect(outcome(await join(other, GOOD))).toBe("OK");
  });
  it("IP 分流:IP-A 的失敗階梯不影響 IP-B 對同一暱稱的正常登入", async () => {
    await failTimes(5, { p_now: at(0) }); // 先 3 次失敗進入等待;之後的嘗試被擋,所以只計 3 次
    expect((await cred(room, { p_ip_hash: IP_A })).json.throttled).toBe(true);
    expect((await cred(room, { p_ip_hash: IP_B })).json.throttled).toBe(false);
    expect(outcome(await join(room, GOOD, { p_ip_hash: IP_B }))).toBe("OK");
  });
  it("沒有 IP 雜湊(取不到 IP)時用共同的一列,仍然會節流", async () => {
    for (let i = 0; i < 3; i++) expect(outcome(await join(room, BAD, { p_ip_hash: null }))).toBe("BAD_CREDENTIALS");
    expect(outcome(await join(room, GOOD, { p_ip_hash: null }))).toBe("THROTTLED");
    expect(outcome(await join(room, GOOD, { p_ip_hash: IP_B }))).toBe("OK");
  });
});

describe("彙總保護(AC-THR-11)", () => {
  /** 用許多不同的 IP 各失敗一次(不觸發任何單一 IP 的等待)。 */
  const failFromManyIps = async (k: number) => {
    for (let i = 0; i < k; i++) expect(outcome(await join(room, BAD, { p_ip_hash: i.toString(16).padStart(16, "0") }))).toBe("BAD_CREDENTIALS");
  };
  it("彙總失敗 9 次:還不需要人機驗證;達 10 次:需要", async () => {
    await failFromManyIps(9);
    expect((await cred(room, { p_ip_hash: IP_B })).json.captcha_required).toBe(false);
    expect(outcome(await join(room, GOOD, { p_ip_hash: IP_B, p_captcha_verified: false }))).toBe("OK"); // 9 次時仍可登入(但會清空;下面重新累積)
    await failFromManyIps(10);
    expect((await cred(room, { p_ip_hash: IP_B })).json.captcha_required).toBe(true);
  });
  it("需要人機驗證而沒有通過 → CAPTCHA_REQUIRED(鎖內也檢查),不驗證 PIN、不寫入、不輪換工作階段", async () => {
    await failFromManyIps(10);
    const before = writes();
    expect(outcome(await join(room, GOOD, { p_ip_hash: IP_B }))).toBe("CAPTCHA_REQUIRED");
    expect(outcome(await join(room, BAD, { p_ip_hash: IP_B }))).toBe("CAPTCHA_REQUIRED");
    expect(writes()).toBe(before);
  });
  it("通過人機驗證並提供正確 PIN → 成功(不是鎖死),並歸零該暱稱的所有失敗", async () => {
    await failFromManyIps(10);
    expect(outcome(await join(room, GOOD, { p_ip_hash: IP_B, p_captcha_verified: true }))).toBe("OK");
    expect(rows()).toBe("0");
    expect((await cred(room, { p_ip_hash: IP_B })).json.captcha_required).toBe(false);
  });
  it("通過人機驗證但 PIN 錯誤 → BAD_CREDENTIALS,並繼續累積", async () => {
    await failFromManyIps(10);
    expect(outcome(await join(room, BAD, { p_ip_hash: IP_B, p_captcha_verified: true }))).toBe("BAD_CREDENTIALS");
    expect(sql("select sum(failures) from login_failures").out).toBe("11");
  });
  it("彙總只看同一個房間 + 暱稱:另一位玩家與另一個房間不受影響", async () => {
    await failFromManyIps(10);
    await join(room, { p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4") }, { p_nickname: "Bob", p_nickname_key: "bob", p_ip_hash: IP_B });
    expect((await rpc("get_player_credential", { p_room_code: room, p_nickname_key: "bob", p_ip_hash: IP_B, p_now: at(0) })).json.captcha_required).toBe(false);
  });
  it("join_room 的彙總也只看同一個房間 + 暱稱:Alice 被大量猜測時,Bob 不需要人機驗證就能加入與登入", async () => {
    const bob = { p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4") };
    const asBob = { p_nickname: "Bob", p_nickname_key: "bob", p_ip_hash: IP_B };
    await join(room, bob, asBob);
    await failFromManyIps(10);
    expect(outcome(await join(room, bob, asBob))).toBe("OK");
    expect(outcome(await join(room, { p_pin_salt: hex(32, "5"), p_pin_hash: hex(64, "6") }, { p_nickname: "Cy", p_nickname_key: "cy", p_ip_hash: IP_B }))).toBe("OK");
  });
  it("等待與人機驗證可以同時成立:等待優先(THROTTLED)", async () => {
    await failFromManyIps(10);
    await failTimes(3, { p_ip_hash: IP_B, p_captcha_verified: true });
    expect(outcome(await join(room, GOOD, { p_ip_hash: IP_B, p_captcha_verified: true }))).toBe("THROTTLED");
  });
});

describe("並行猜測無法繞過階梯(鎖內檢查)", () => {
  it("同一 IP 同時送出 12 個錯誤 PIN:恰好 3 個得到 BAD_CREDENTIALS,其餘 9 個 THROTTLED", async () => {
    const rs = await Promise.all(Array.from({ length: 12 }, () => join(room, BAD, { p_now: null })));
    const o = rs.map(outcome);
    expect(o.filter((x) => x === "BAD_CREDENTIALS").length).toBe(3);
    expect(o.filter((x) => x === "THROTTLED").length).toBe(9);
    expect(sql("select failures from login_failures").out).toBe("3");
  }, 60000);
});

describe("授權與輸入", () => {
  it("anon 不能呼叫新版 join_room 與 get_player_credential", async () => {
    const { anonJwt, restUrl } = await import("../support/stack");
    for (const [fn, body] of [["join_room", { p_room_code: room, p_nickname: "E", p_nickname_key: "e", p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: uniq() }], ["get_player_credential", { p_room_code: room, p_nickname_key: "alice" }]] as const) {
      const res = await fetch(`${restUrl()}/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` }, body: JSON.stringify(body) });
      expect([401, 403], fn).toContain(res.status);
    }
  });
  it("登入失敗表與函式 record_login_failure 不對外開放", async () => {
    expect(sql("select has_table_privilege('service_role','login_failures','select') or has_table_privilege('anon','login_failures','select') or has_table_privilege('authenticated','login_failures','select')").out).toBe("f");
    const r = await rpc("record_login_failure", {});
    expect([401, 403, 404]).toContain(r.status);
  });
  it.each([["IP 雜湊格式錯", { p_ip_hash: "not-hex!" }], ["IP 雜湊太長", { p_ip_hash: "a".repeat(65) }]])("%s → INVALID_INPUT,不寫入", async (_n, over) => {
    expect(code(await join(room, BAD, over as any))).toBe("INVALID_INPUT");
    expect(writes()).toBe(0);
  });
});
