// 第 12 張(階段 1):加入與重新登入的資料庫層。S1。
// AC-JOIN-01~07、AC-VAL-04、AC-SESS-03、AC-CAP-01、AC-CONC-02(資料庫層:鎖與無效輸入)、AC-JOIN-10。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import path from "node:path";
import { spawn } from "node:child_process";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const hex = (n: number, ch: string) => ch.repeat(n);
const PARAMS = "pbkdf2-sha256:600000+hmac-sha256";
let n = 0;
const uniq = (len: number) => (++n).toString(16).padStart(len, "0");
const create = (over: Record<string, unknown> = {}) => rpc("create_room", {
  p_theme_id: "demo-castle", p_nickname: "Alice", p_nickname_key: "alice",
  p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: uniq(64), ...over,
});
const join = (room: string, over: Record<string, unknown> = {}) => rpc("join_room", {
  p_room_code: room, p_nickname: "Bob", p_nickname_key: "bob",
  p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4"), p_pin_params: PARAMS, p_session_hash: uniq(64), ...over,
});
const cred = (room: string, key: string) => rpc("get_player_credential", { p_room_code: room, p_nickname_key: key });
const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions)").out;
const who = async (hash: string) => (await rpc("resolve_session", { p_session_hash: hash })).json;

let room: string;
let aliceSession: string;
beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  aliceSession = uniq(64);
  const r = await create({ p_session_hash: aliceSession });
  expect(r.status, r.text).toBe(200);
  room = r.json.room_code;
});

describe("取得玩家憑證(讓 Credential Service 在取鎖前先做雜湊)", () => {
  it("房間不存在 → ROOM_NOT_FOUND(AC-JOIN-01)", async () => {
    const r = await cred("ZZZZZZZZ", "alice");
    expect(r.status).toBe(400);
    expect(code(r)).toBe("ROOM_NOT_FOUND");
  });
  it("暱稱鍵不存在 → player 為 null(是註冊)", async () => {
    const r = await cred(room, "nobody");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ player: null, throttled: false, retry_after_ms: null, captcha_required: false });
  });
  it("暱稱鍵存在 → 回傳該玩家的鹽、雜湊與參數(只看暱稱鍵,不看顯示暱稱)", async () => {
    const r = await cred(room, "alice");
    expect(r.json).toEqual({ player: { pin_salt: hex(32, "1"), pin_hash: hex(64, "2"), pin_params: PARAMS }, throttled: false, retry_after_ms: null, captcha_required: false });
  });
  it("只有 service_role 能呼叫(anon 與 authenticated 一律被拒絕)", async () => {
    const { anonJwt, restUrl } = await import("../support/stack");
    const res = await fetch(`${restUrl()}/rpc/get_player_credential`, {
      method: "POST", headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` },
      body: JSON.stringify({ p_room_code: room, p_nickname_key: "alice" }),
    });
    expect([401, 403]).toContain(res.status);
  });
});

describe("join_room 的授權", () => {
  it("anon 一律被拒絕(401 或 403),而且沒有寫入任何資料", async () => {
    const { anonJwt, restUrl } = await import("../support/stack");
    const res = await fetch(`${restUrl()}/rpc/join_room`, {
      method: "POST", headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` },
      body: JSON.stringify({ p_room_code: room, p_nickname: "Eve", p_nickname_key: "eve", p_pin_salt: hex(32, "3"), p_pin_hash: hex(64, "4"), p_pin_params: PARAMS, p_session_hash: uniq(64) }),
    });
    expect([401, 403]).toContain(res.status);
    expect(counts()).toBe("1,1,1");
  });
});

describe("新暱稱 = 註冊(AC-JOIN-02、AC-JOIN-10)", () => {
  it("新增玩家與工作階段,回傳目前的房間狀態與玩家暱稱", async () => {
    const s = uniq(64);
    const r = await join(room, { p_session_hash: s });
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ room_code: room, status: "active", progress: 1, total: 5, nickname: "Bob" });
    expect(typeof r.json.question).toBe("string");
    expect(counts()).toBe("1,2,2");
    expect(await who(s)).toMatchObject({ room_code: room, nickname: "Bob" });
  });
  it("資料庫只有鹽與雜湊,沒有明文 PIN 欄位", () => {
    const cols = sql("select string_agg(column_name, ',') from information_schema.columns where table_name = 'players'").out;
    expect(cols).not.toMatch(/\bpin\b/);
  });
});

describe("既有暱稱 = 重新登入(AC-JOIN-03、04、05、AC-VAL-04、AC-SESS-03)", () => {
  const same = { p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2") };

  it("正確憑證:不產生重複的玩家列;新工作階段有效、舊的立即失效", async () => {
    const s2 = uniq(64);
    const r = await join(room, { ...same, p_nickname: "Alice", p_nickname_key: "alice", p_session_hash: s2 });
    expect(r.status, r.text).toBe(200);
    expect(counts()).toBe("1,1,1");
    expect(await who(s2)).toMatchObject({ nickname: "Alice", room_code: room });
    expect(await who(aliceSession)).toBeNull();
  });

  it("暱稱鍵相同但顯示暱稱不同(大小寫、全形):視為同一人,保留第一次的顯示暱稱", async () => {
    const r = await join(room, { ...same, p_nickname: "ALICE", p_nickname_key: "alice" });
    expect(r.status, r.text).toBe(200);
    expect(r.json.nickname).toBe("Alice");
    expect(sql(`select nickname from players where room_code = '${room}'`).out).toBe("Alice");
    expect(counts()).toBe("1,1,1");
  });

  it("錯誤的 PIN 雜湊 → BAD_CREDENTIALS(以結果回傳,不是例外:失敗紀錄要保留),玩家與工作階段完全不變(舊工作階段仍有效)", async () => {
    const before = sql("select md5(string_agg(t::text, '|' order by t::text)) from (select * from players union all select player_id, room_code, session_hash, null, null, null, created_at from sessions) t").out;
    const r = await join(room, { p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "9"), p_nickname_key: "alice", p_nickname: "Alice" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ error: "BAD_CREDENTIALS" });
    expect(counts()).toBe("1,1,1");
    expect(await who(aliceSession)).toMatchObject({ nickname: "Alice" });
    const after = sql("select md5(string_agg(t::text, '|' order by t::text)) from (select * from players union all select player_id, room_code, session_hash, null, null, null, created_at from sessions) t").out;
    expect(after).toBe(before);
  });

  it("鹽與目前儲存的不同(服務用的憑證已過期,例如並行註冊)→ CREDENTIAL_STALE,不改任何資料", async () => {
    const r = await join(room, { p_pin_salt: hex(32, "7"), p_pin_hash: hex(64, "2"), p_nickname_key: "alice", p_nickname: "Alice" });
    expect(code(r)).toBe("CREDENTIAL_STALE");
    expect(counts()).toBe("1,1,1");
    expect(await who(aliceSession)).toMatchObject({ nickname: "Alice" });
  });
});

describe("加入已破關的房間(AC-JOIN-06)", () => {
  it("回傳真實的已破關狀態,沒有目前題目", async () => {
    expect(sql(`update rooms set progress = 6 where room_code = '${room}'`).status).toBe(0);
    const r = await join(room);
    expect(r.json).toMatchObject({ status: "solved", progress: 6, total: 5, question: null });
  });
});

describe("房間不存在(AC-JOIN-01)", () => {
  it("→ ROOM_NOT_FOUND,不寫入任何資料", async () => {
    const r = await join("ZZZZZZZZ");
    expect(code(r)).toBe("ROOM_NOT_FOUND");
    expect(counts()).toBe("1,1,1");
  });
});

describe("房間容量(AC-CAP-01)", () => {
  const fill = async (code8: string, total: number) => {
    for (let i = 2; i <= total; i++) {
      const r = await join(code8, { p_nickname: `P${i}`, p_nickname_key: `p${i}` });
      expect(r.status, r.text).toBe(200);
    }
  };
  it("滿 8 人時第 9 位新玩家 → ROOM_FULL 且不寫入;既有玩家重新登入不受影響", async () => {
    await fill(room, 8);
    expect(counts()).toBe("1,8,8");
    const r = await join(room, { p_nickname: "Ninth", p_nickname_key: "ninth" });
    expect(r.status).toBe(400);
    expect(code(r)).toBe("ROOM_FULL");
    expect(counts()).toBe("1,8,8");
    const again = await join(room, { p_nickname: "Alice", p_nickname_key: "alice", p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2") });
    expect(again.status, again.text).toBe(200);
    expect(counts()).toBe("1,8,8");
  });
  it("7 人時還能加入第 8 位(界線)", async () => {
    await fill(room, 7);
    const r = await join(room, { p_nickname: "Eighth", p_nickname_key: "eighth" });
    expect(r.status, r.text).toBe(200);
  });
  it("人數以房間計:另一個房間仍有空位", async () => {
    await fill(room, 8);
    const other = (await create({ p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    const r = await join(other, { p_nickname: "Ninth", p_nickname_key: "ninth" });
    expect(r.status, r.text).toBe(200);
  });
});

/** 另開連線鎖住房間列 secs 秒;回傳的 release() 等到鎖放開。讓並行請求「同時在門口等」,競爭變成確定性的。 */
function holdRoomLock(code8: string, secs: number) {
  const holder = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql",
    `select 1 from rooms where room_code = '${code8}' for update; select pg_sleep(${secs})`], { stdio: "ignore" });
  const done = new Promise<void>((r) => holder.on("exit", () => r()));
  return { done, kill: () => holder.kill() };
}

describe("並行(AC-JOIN-07)", () => {
  it("鎖住房間時兩個請求同時用同一個新暱稱加入:放鎖後只存在一位玩家,另一個得到 CREDENTIAL_STALE(由服務以儲存的鹽重試)", async () => {
    const h = holdRoomLock(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const [a, b] = await Promise.all([
        join(room, { p_nickname: "Neo", p_nickname_key: "neo", p_pin_salt: hex(32, "a"), p_pin_hash: hex(64, "b") }),
        join(room, { p_nickname: "Neo", p_nickname_key: "neo", p_pin_salt: hex(32, "c"), p_pin_hash: hex(64, "d") }),
      ]);
      const codes = [a, b].map((r) => (r.status === 200 ? "OK" : code(r))).sort();
      expect(codes).toEqual(["CREDENTIAL_STALE", "OK"]);
    } finally { h.kill(); await h.done; }
    expect(sql(`select count(*) from players where room_code = '${room}' and nickname_key = 'neo'`).out).toBe("1");
  }, 20000);

  it("鎖住房間時兩個請求搶最後一個名額:一個成功、一個 ROOM_FULL,人數不超過上限", async () => {
    for (let i = 2; i <= 7; i++) expect((await join(room, { p_nickname: `P${i}`, p_nickname_key: `p${i}` })).status).toBe(200);
    const h = holdRoomLock(room, 3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const rs = await Promise.all([
        join(room, { p_nickname: "X1", p_nickname_key: "x1" }),
        join(room, { p_nickname: "X2", p_nickname_key: "x2" }),
      ]);
      expect(rs.map((r) => (r.status === 200 ? "OK" : code(r))).sort()).toEqual(["OK", "ROOM_FULL"]);
    } finally { h.kill(); await h.done; }
    expect(sql(`select count(*) from players where room_code = '${room}'`).out).toBe("8");
  }, 20000);
});

describe("房間之間互相隔離", () => {
  it("同一個暱稱鍵在兩個房間各有自己的憑證;登入只比對自己房間的玩家", async () => {
    const other = (await create({ p_pin_salt: hex(32, "5"), p_pin_hash: hex(64, "6") })).json.room_code;
    expect((await cred(room, "alice")).json.player.pin_salt).toBe(hex(32, "1"));
    expect((await cred(other, "alice")).json.player.pin_salt).toBe(hex(32, "5"));
    // 用 A 房的憑證登入 B 房 → 在 B 房看來鹽不同
    const wrong = await join(other, { p_nickname: "Alice", p_nickname_key: "alice", p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2") });
    expect(code(wrong)).toBe("CREDENTIAL_STALE");
    // 用 B 房的憑證登入 B 房成功,而且不影響 A 房的工作階段
    const ok = await join(other, { p_nickname: "Alice", p_nickname_key: "alice", p_pin_salt: hex(32, "5"), p_pin_hash: hex(64, "6") });
    expect(ok.status, ok.text).toBe(200);
    expect(await who(aliceSession)).toMatchObject({ room_code: room });
  });
  it("房間 A 沒有的暱稱,即使房間 B 有同名玩家,在 A 仍是註冊", async () => {
    const other = (await create({ p_nickname: "Zed", p_nickname_key: "zed" })).json.room_code;
    expect((await cred(room, "zed")).json.player).toBeNull();
    expect((await cred(other, "zed")).json.player).not.toBeNull();
  });
});

describe("無效輸入不進入鎖定區段(AC-CONC-02)", () => {
  // 另開一個連線鎖住房間列約 3 秒;有效請求要等鎖,無效輸入必須立即回覆。
  it("房間列被鎖住時:無效輸入立即得到 INVALID_INPUT;有效請求會等待", async () => {
    const holder = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql",
      `select 1 from rooms where room_code = '${room}' for update; select pg_sleep(3)`], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 800));
      const t0 = Date.now();
      const bad = await join(room, { p_pin_hash: "not-hex" });
      const badMs = Date.now() - t0;
      expect(code(bad)).toBe("INVALID_INPUT");
      expect(badMs).toBeLessThan(1500);
      const t1 = Date.now();
      const good = await join(room);
      expect(good.status, good.text).toBe(200);
      expect(Date.now() - t1).toBeGreaterThan(1200); // 確實等過鎖
    } finally { holder.kill(); }
  }, 15000);

  it.each([
    ["暱稱空白", { p_nickname: "  " }], ["暱稱鍵空", { p_nickname_key: "" }], ["鹽格式錯", { p_pin_salt: "zz" }],
    ["雜湊格式錯", { p_pin_hash: "zz" }], ["參數空", { p_pin_params: "" }], ["session 雜湊格式錯", { p_session_hash: "zz" }],
    ["房間代碼格式錯", { p_room_code: "abc" }], ["暱稱過長", { p_nickname: "x".repeat(41) }],
  ])("%s → INVALID_INPUT,不寫入任何資料", async (_n, over) => {
    const r = await join(room, over as Record<string, unknown>);
    expect(code(r)).toBe("INVALID_INPUT");
    expect(counts()).toBe("1,1,1");
  });
});
