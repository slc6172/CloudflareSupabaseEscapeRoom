// 第 12 張(階段 2):Credential Service 的 join_room 動作(真實 Deno,本機)。S1。
// AC-JOIN-01~05、07、10、AC-SEC-15、AC-CONC-02(服務層:無效輸入不碰資料庫、不雜湊)。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { sql, serviceJwt, dumpData, stopRest, startRest, startExtraCredential } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const PEPPER = "local-test-pin-pepper-0123456789abcdef-0123456789";
const credUrl = () => process.env.S1_CRED_URL!;
const call = (body: unknown, url = credUrl(), headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", apikey: serviceJwt(), ...headers }, body: JSON.stringify(body) });
let n = 0;
const sessionHash = () => (++n + 200000).toString(16).padStart(64, "0");
const create = (over: Record<string, unknown> = {}) =>
  call({ action: "create_room", themeId: "demo-castle", nickname: "Alice", pin: "0042", sessionHash: sessionHash(), ...over });
const join = (roomCode: string, over: Record<string, unknown> = {}, url = credUrl()) =>
  call({ action: "join_room", roomCode, nickname: "Bob", pin: "73917391", sessionHash: sessionHash(), ...over }, url);
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions)").out;
const reference = (pin: string, saltHex: string) => createHmac("sha256", Buffer.from(PEPPER, "utf8"))
  .update(pbkdf2Sync(Buffer.from(pin, "utf8"), Buffer.from(saltHex, "hex"), 600_000, 32, "sha256")).digest("hex");
const errCode = async (res: Response) => (await res.json()).error?.code;

let room: string;
let aliceSession: string;
beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  aliceSession = sessionHash();
  const res = await create({ sessionHash: aliceSession });
  expect(res.status, await res.clone().text()).toBe(200);
  room = (await res.json()).data.room_code;
});

describe("新暱稱 = 註冊(AC-JOIN-02、AC-SEC-15、AC-JOIN-10)", () => {
  it("新增玩家並回傳房間狀態;資料庫的雜湊 = 用 pepper 處理的 PBKDF2,鹽是這位玩家自己的", async () => {
    const res = await join(room);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ room_code: room, status: "active", progress: 1, total: 5, nickname: "Bob" });
    const bob = sql(`select pin_salt || '|' || pin_hash || '|' || pin_params from players where nickname_key = 'bob'`).out.split("|");
    expect(bob[1]).toBe(reference("73917391", bob[0]));
    expect(bob[2]).toBe("pbkdf2-sha256:600000+hmac-sha256");
    const alice = sql(`select pin_salt from players where nickname_key = 'alice'`).out;
    expect(bob[0]).not.toBe(alice);
    expect(counts()).toBe("1,2,2");
  });
  it("資料庫任何地方都沒有明文 PIN(含加入之後)", async () => {
    expect((await join(room, { pin: "55667788" })).status).toBe(200);
    expect(dumpData()).not.toContain("55667788");
  });
});

describe("既有暱稱 = 重新登入(AC-JOIN-03、04、05、AC-SESS-03)", () => {
  it("正確 PIN(含前導零 0042):不產生重複玩家列,雜湊不變,舊工作階段被換掉", async () => {
    const before = sql("select pin_salt || pin_hash from players").out;
    const newSession = sessionHash();
    const res = await join(room, { nickname: "Alice", pin: "0042", sessionHash: newSession });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(counts()).toBe("1,1,1");
    expect(sql("select pin_salt || pin_hash from players").out).toBe(before);
    expect(sql(`select count(*) from sessions where session_hash = '${aliceSession}'`).out).toBe("0");
    expect(sql(`select count(*) from sessions where session_hash = '${newSession}'`).out).toBe("1");
  });
  it("PIN 的前導零有意義:0043、00042 都與 0042 不同 → BAD_CREDENTIALS", async () => {
    const res = await join(room, { nickname: "Alice", pin: "0043" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: { code: "BAD_CREDENTIALS" } });
    const res2 = await join(room, { nickname: "Alice", pin: "00042" });
    expect(await errCode(res2)).toBe("BAD_CREDENTIALS");
  });
  it("錯誤 PIN → 401 BAD_CREDENTIALS;資料完全不變、舊工作階段仍有效", async () => {
    const before = sql("select md5(string_agg(t::text, '|' order by t::text)) from (select player_id::text, pin_salt, pin_hash from players union all select session_hash, room_code, null from sessions) t").out;
    const res = await join(room, { nickname: "Alice", pin: "9999" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: { code: "BAD_CREDENTIALS" } });
    expect(sql("select md5(string_agg(t::text, '|' order by t::text)) from (select player_id::text, pin_salt, pin_hash from players union all select session_hash, room_code, null from sessions) t").out).toBe(before);
    expect(sql(`select count(*) from sessions where session_hash = '${aliceSession}'`).out).toBe("1");
  });
  it("暱稱大小寫與全形半形不同視為同一人;保留第一次的顯示暱稱", async () => {
    const res = await join(room, { nickname: "ＡＬＩＣＥ", pin: "0042" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).data.nickname).toBe("Alice");
    expect(counts()).toBe("1,1,1");
  });
});

describe("房間狀態與容量(AC-JOIN-01、AC-CAP-01)", () => {
  it("房間不存在 → 404 ROOM_NOT_FOUND,不寫入", async () => {
    const res = await join("ZZZZZZZZ");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: { code: "ROOM_NOT_FOUND" } });
    expect(counts()).toBe("1,1,1");
  });
  it("房間滿 8 人:第 9 位新玩家 → 409 ROOM_FULL 且不寫入;既有玩家重新登入不受影響", async () => {
    for (let i = 2; i <= 8; i++) expect((await join(room, { nickname: `P${i}` })).status).toBe(200);
    const res = await join(room, { nickname: "Ninth" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: { code: "ROOM_FULL" } });
    expect(counts()).toBe("1,8,8");
    expect((await join(room, { nickname: "P5" })).status).toBe(200);
    expect(counts()).toBe("1,8,8");
  }, 60000);
  it("加入已破關的房間:回傳真實的已破關狀態", async () => {
    sql(`update rooms set progress = 6 where room_code = '${room}'`);
    const body = await (await join(room)).json();
    expect(body.data).toMatchObject({ status: "solved", progress: 6, question: null });
  });
});

describe("並行註冊同一個暱稱(AC-JOIN-07)", () => {
  // 先鎖住房間列,讓兩個請求都完成雜湊、卡在資料庫的鎖;放鎖後第二個看到鹽已變 → 以儲存的鹽重新雜湊再比對。
  const hold = (secs: number) => {
    const p = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select 1 from rooms where room_code = '${room}' for update; select pg_sleep(${secs})`], { stdio: "ignore" });
    return { kill: () => p.kill(), done: new Promise<void>((r) => p.on("exit", () => r())) };
  };
  it("PIN 相同:兩個請求都成功(同一人),只有一位玩家", async () => {
    const h = hold(3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const rs = await Promise.all([join(room, { nickname: "Neo", pin: "1234" }), join(room, { nickname: "Neo", pin: "1234" })]);
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
    } finally { h.kill(); await h.done; }
    expect(sql(`select count(*) from players where nickname_key = 'neo'`).out).toBe("1");
    expect(sql(`select count(*) from sessions s join players p using (player_id) where p.nickname_key = 'neo'`).out).toBe("1");
  }, 30000);
  it("PIN 不同:先到的成為玩家,後到的得到 BAD_CREDENTIALS,不能覆蓋第一個", async () => {
    const h = hold(3);
    try {
      await new Promise((r) => setTimeout(r, 800));
      const rs = await Promise.all([join(room, { nickname: "Neo", pin: "1111" }), join(room, { nickname: "Neo", pin: "2222" })]);
      const statuses = rs.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 401]);
    } finally { h.kill(); await h.done; }
    expect(sql(`select count(*) from players where nickname_key = 'neo'`).out).toBe("1");
    const winnerPin = sql(`select pin_hash from players where nickname_key = 'neo'`).out;
    const salt = sql(`select pin_salt from players where nickname_key = 'neo'`).out;
    expect([reference("1111", salt), reference("2222", salt)]).toContain(winnerPin);
  }, 30000);
});

describe("輸入檢查:無效輸入不碰資料庫、不雜湊(AC-CONC-02 的服務層)", () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["房間代碼格式錯", { roomCode: "abc" }], ["房間代碼含 0", { roomCode: "ABCD0123" }], ["房間代碼不是字串", { roomCode: 12345678 }],
    ["暱稱為空", { nickname: "" }], ["暱稱含符號", { nickname: "a!b" }], ["保留字", { nickname: "Admin" }],
    ["PIN 含字母", { pin: "12ab" }], ["PIN 太短", { pin: "123" }], ["PIN 不是字串", { pin: 1234 }],
    ["session 雜湊格式錯", { sessionHash: "zz" }],
    ["多餘欄位 themeId(join 不接受)", { themeId: "demo-castle" }], ["呼叫者自己帶雜湊", { pinHash: "x".repeat(64) }],
    ["ipHash 含非十六進位", { ipHash: "xyz" }], ["ipHash 空字串", { ipHash: "" }], ["ipHash 太長", { ipHash: "a".repeat(65) }],
    ["ipHash 不是字串", { ipHash: 123 }], ["captchaVerified 不是布林", { captchaVerified: "true" }],
  ];
  it.each(bad)("%s → 400 INVALID_INPUT,資料不變", async (_n, over) => {
    const res = await join(room, over);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
    expect(counts()).toBe("1,1,1");
  });
  it("資料庫停止時,每一種無效輸入仍立即得到 INVALID_INPUT(證明根本沒有碰資料庫);有效輸入得到 UNAVAILABLE", async () => {
    stopRest();
    try {
      for (const [name, over] of bad) expect(await errCode(await join(room, over)), name).toBe("INVALID_INPUT");
      expect(await errCode(await join(room))).toBe("UNAVAILABLE");
    } finally { startRest(); }
  }, 90000);
  it("create_room 不接受 roomCode(各動作只接受自己的欄位)", async () => {
    const res = await create({ roomCode: room });
    expect(res.status).toBe(400);
  });
});

describe("儲存的雜湊參數", () => {
  it("玩家的雜湊參數不是目前支援的 → 500 INTERNAL(失敗關閉),不改任何資料、不誤判成 BAD_CREDENTIALS", async () => {
    sql("update players set pin_params = 'pbkdf2-sha256:1000+hmac-sha256'");
    const res = await join(room, { nickname: "Alice", pin: "0042" });
    expect(res.status).toBe(500);
    expect(await errCode(res)).toBe("INTERNAL");
    expect(sql(`select count(*) from sessions where session_hash = '${aliceSession}'`).out).toBe("1");
  });
});

describe("憑證過期的重試有上限", () => {
  it("資料庫一直回報 CREDENTIAL_STALE → 服務不會無限重試,回 UNAVAILABLE;讀憑證與寫入都只做有限次", async () => {
    const hits = { cred: 0, join: 0 };
    const fake = http.createServer((req, res) => {
      let body = ""; req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url!.endsWith("/rpc/get_player_credential")) { hits.cred++; res.end(JSON.stringify({ player: { pin_salt: "a".repeat(32), pin_hash: "b".repeat(64), pin_params: "pbkdf2-sha256:600000+hmac-sha256" } })); }
        else { hits.join++; res.statusCode = 400; res.end(JSON.stringify({ message: "app_error:CREDENTIAL_STALE" })); }
      });
    });
    await new Promise<void>((r) => fake.listen(18971, "127.0.0.1", r));
    const svc = await startExtraCredential(18972, { REST_URL: "http://127.0.0.1:18971", PIN_PEPPER: PEPPER });
    try {
      const res = await join("ABCD2345", {}, svc.url);
      expect(res.status).toBe(503);
      expect(await errCode(res)).toBe("UNAVAILABLE");
      expect(hits.join).toBeLessThanOrEqual(3);
      expect(hits.join).toBeGreaterThanOrEqual(2); // 確實重試過
    } finally { svc.stop(); fake.close(); }
  }, 60000);
});

// ───────── 第 13 張:登入節流 ─────────
const IP1 = "1111111111111111";
const ipN = (i: number) => i.toString(16).padStart(16, "0");
const joinFrom = (ipHash: string | undefined, pin: string, over: Record<string, unknown> = {}, url = credUrl()) =>
  call({ action: "join_room", roomCode: room, nickname: "Alice", pin, sessionHash: sessionHash(), ...(ipHash === undefined ? {} : { ipHash }), ...over }, url);
const failRows = () => sql("select ip_hash || ':' || failures from login_failures order by ip_hash").out;

describe("失敗階梯(AC-THR-01~03、06、10、AC-JOIN-08 的服務層)", () => {
  it("前 2 次錯誤:401 BAD_CREDENTIALS;第 3 次仍是 BAD_CREDENTIALS;之後(含正確 PIN)→ 429 THROTTLED,body 只有錯誤碼", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await joinFrom(IP1, "9999");
      expect(res.status, `第 ${i + 1} 次`).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: { code: "BAD_CREDENTIALS" } });
    }
    expect(failRows()).toBe(`${IP1}:3`);
    for (const pin of ["9999", "0042"]) {
      const res = await joinFrom(IP1, pin);
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ ok: false, error: { code: "THROTTLED" } });
    }
    expect(failRows()).toBe(`${IP1}:3`); // 等待期間不寫入
    expect(sql(`select count(*) from sessions where session_hash = '${aliceSession}'`).out).toBe("1");
  }, 60000);

  it("IP 分流:一個 IP 被節流,另一個 IP 對同一暱稱的正常登入不受影響;成功後歸零", async () => {
    for (let i = 0; i < 3; i++) await joinFrom(IP1, "9999");
    expect((await joinFrom(IP1, "0042")).status).toBe(429);
    const ok = await joinFrom(ipN(2), "0042");
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(failRows()).toBe("");
  }, 60000);

  it("等待期間到期後(把等待時間改成過去)正確 PIN 成功並歸零", async () => {
    for (let i = 0; i < 3; i++) await joinFrom(IP1, "9999");
    sql("update login_failures set blocked_until = now() - interval '1 millisecond'");
    expect((await joinFrom(IP1, "0042")).status).toBe(200);
    expect(failRows()).toBe("");
  }, 60000);

  it("沒有 ipHash(取不到 IP):共用同一列,仍會節流", async () => {
    for (let i = 0; i < 3; i++) expect((await joinFrom(undefined, "9999")).status).toBe(401);
    expect((await joinFrom(undefined, "0042")).status).toBe(429);
    expect(failRows()).toBe("-:3");
  }, 60000);

  it("新暱稱(註冊)不產生失敗紀錄", async () => {
    for (const nick of ["N1", "N2", "N3", "N4"]) expect((await joinFrom(IP1, "73917391", { nickname: nick })).status).toBe(200);
    expect(failRows()).toBe("");
  }, 60000);
});

describe("彙總保護(AC-THR-11)", () => {
  it("彙總失敗達 10 次 → 403 CAPTCHA_REQUIRED(沒有 captchaVerified);通過驗證並提供正確 PIN → 成功(不是鎖死)", async () => {
    for (let i = 0; i < 10; i++) expect((await joinFrom(ipN(i + 10), "9999")).status).toBe(401);
    const res = await joinFrom(ipN(99), "0042");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: { code: "CAPTCHA_REQUIRED" } });
    expect((await joinFrom(ipN(99), "0042", { captchaVerified: false })).status).toBe(403);
    const ok = await joinFrom(ipN(99), "0042", { captchaVerified: true });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(failRows()).toBe("");
  }, 120000);
});

describe("等待與人機驗證都在昂貴的雜湊之前(省下 PBKDF2)", () => {
  it("被節流時回應明顯比一次完整的錯誤 PIN 快(沒有做 PBKDF2)", async () => {
    const t = async (f: () => Promise<Response>) => { const s = performance.now(); await f(); return performance.now() - s; };
    const full = Math.min(await t(() => joinFrom(ipN(21), "9999")), await t(() => joinFrom(ipN(22), "9999")));
    for (let i = 0; i < 3; i++) await joinFrom(IP1, "9999");
    const throttled = Math.min(await t(() => joinFrom(IP1, "9999")), await t(() => joinFrom(IP1, "9999")), await t(() => joinFrom(IP1, "9999")));
    expect(throttled).toBeLessThan(full * 0.5);
  }, 60000);

  const fakeRest = (credential: unknown) => {
    const hits = { cred: 0, join: 0 };
    const srv = http.createServer((req, res) => {
      req.on("data", () => {}); req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url!.endsWith("/rpc/get_player_credential")) { hits.cred++; res.end(JSON.stringify(credential)); }
        else { hits.join++; res.end(JSON.stringify({ error: "BAD_CREDENTIALS" })); }
      });
    });
    return { hits, srv };
  };
  const base = { player: { pin_salt: "a".repeat(32), pin_hash: "b".repeat(64), pin_params: "pbkdf2-sha256:600000+hmac-sha256" } };

  it("資料庫說被節流 → THROTTLED,不呼叫 join_room", async () => {
    const f = fakeRest({ ...base, throttled: true, retry_after_ms: 5000, captcha_required: false });
    await new Promise<void>((r) => f.srv.listen(18973, "127.0.0.1", r));
    const svc = await startExtraCredential(18974, { REST_URL: "http://127.0.0.1:18973", PIN_PEPPER: PEPPER });
    try {
      const res = await joinFrom(IP1, "9999", { roomCode: "ABCD2345" }, svc.url);
      expect(res.status).toBe(429);
      expect(f.hits).toEqual({ cred: 1, join: 0 });
    } finally { svc.stop(); f.srv.close(); }
  }, 60000);

  it("資料庫說需要人機驗證而沒有通過 → CAPTCHA_REQUIRED,不呼叫 join_room;已通過則往下做", async () => {
    const f = fakeRest({ ...base, throttled: false, retry_after_ms: null, captcha_required: true });
    await new Promise<void>((r) => f.srv.listen(18975, "127.0.0.1", r));
    const svc = await startExtraCredential(18976, { REST_URL: "http://127.0.0.1:18975", PIN_PEPPER: PEPPER });
    try {
      const res = await joinFrom(IP1, "9999", { roomCode: "ABCD2345" }, svc.url);
      expect(res.status).toBe(403);
      expect(f.hits).toEqual({ cred: 1, join: 0 });
      const res2 = await joinFrom(IP1, "9999", { roomCode: "ABCD2345", captchaVerified: true }, svc.url);
      expect(res2.status).toBe(401); // 往下做了,假資料庫回報 BAD_CREDENTIALS
      expect(f.hits.join).toBe(1);
    } finally { svc.stop(); f.srv.close(); }
  }, 60000);
});

describe("送給資料庫的參數與結果處理", () => {
  it("join_room 收到的是 Worker 給的 ipHash 與「是否已通過人機驗證」(沒給 → false、null);憑證查詢也帶同一個 ipHash", async () => {
    const seen: Record<string, any> = {};
    const srv = http.createServer((req, res) => {
      let body = ""; req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        const fn = req.url!.split("/").pop()!;
        (seen[fn] ??= []).push(JSON.parse(body));
        if (fn === "get_player_credential") res.end(JSON.stringify({ player: null, throttled: false, retry_after_ms: null, captcha_required: false }));
        else res.end(JSON.stringify({ error: "WHATEVER_UNKNOWN" }));
      });
    });
    await new Promise<void>((r) => srv.listen(18977, "127.0.0.1", r));
    const svc = await startExtraCredential(18978, { REST_URL: "http://127.0.0.1:18977", PIN_PEPPER: PEPPER });
    try {
      const a = await joinFrom(IP1, "9999", { roomCode: "ABCD2345" }, svc.url);
      const b = await joinFrom(undefined, "9999", { roomCode: "ABCD2345", captchaVerified: true }, svc.url);
      expect(seen.join_room[0]).toMatchObject({ p_ip_hash: IP1, p_captcha_verified: false });
      expect(seen.join_room[1]).toMatchObject({ p_ip_hash: null, p_captcha_verified: true });
      expect(seen.get_player_credential[0]).toMatchObject({ p_ip_hash: IP1 });
      expect(seen.get_player_credential[1]).toMatchObject({ p_ip_hash: null });
      // 資料庫回了不認得的錯誤結果 → 一律 INTERNAL(失敗關閉),不把它當成功,也不原樣回傳
      for (const r of [a, b]) { expect(r.status).toBe(500); expect(await r.json()).toEqual({ ok: false, error: { code: "INTERNAL" } }); }
    } finally { svc.stop(); srv.close(); }
  }, 60000);
});

describe("節流相關欄位的輸入檢查", () => {
  it.each([
    ["ipHash 含非十六進位", { ipHash: "xyz" }], ["ipHash 空字串", { ipHash: "" }], ["ipHash 太長", { ipHash: "a".repeat(65) }],
    ["ipHash 不是字串", { ipHash: 123 }], ["captchaVerified 不是布林", { captchaVerified: "true" }],
  ])("%s → 400 INVALID_INPUT,資料不變", async (_n, over) => {
    const res = await joinFrom(IP1, "0042", over as Record<string, unknown>);
    expect(res.status).toBe(400);
    expect(counts()).toBe("1,1,1");
    expect(failRows()).toBe("");
  });
  it("create_room 不接受 ipHash 與 captchaVerified", async () => {
    for (const extra of [{ ipHash: IP1 }, { captchaVerified: true }]) expect((await create(extra)).status).toBe(400);
  });
});
