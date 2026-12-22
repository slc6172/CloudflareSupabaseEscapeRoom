// 第 11 張(階段 3):建房端點(Worker → Turnstile → Credential Service → 資料庫)與 cookie 工作階段。S1。
// AC-VAL-01~03、05~07、AC-VAL-09、AC-CREATE-04、05、07、08、09、AC-NEW-01、AC-SESS-01、02、04、07、AC-SEC-13、AC-SEC-15、AC-JOIN-10、AC-CONC-01、AC-ERR-03。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { baseUrl, post, sql, dumpData, workerLog, startExtraWorker, turnstileCalls, resetTurnstile, rpc } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const GOOD = { themeId: "demo-castle", nickname: "小明", pin: "73917391", turnstileToken: "valid-token" };
const createRoom = (over: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) =>
  post("/api/v1/rooms", { ...GOOD, ...over }, headers);
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions)").out;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const INVALID = { ok: false, error: { code: "INVALID_INPUT" } };
const CAPTCHA = { ok: false, error: { code: "CAPTCHA_REQUIRED" } };

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => { expect(sql("truncate rooms cascade").status).toBe(0); sql("truncate security_events"); await resetTurnstile(); });

describe("建房成功(AC-CREATE-04、09、NEW-01、VAL-09)", () => {
  it("回傳房間代碼、房間狀態與用戶端設定;建房者是玩家", async () => {
    const res = await createRoom();
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.ok).toBe(true);
    const { roomCode, room } = body.data;
    expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(room).toMatchObject({ roomCode, status: "active", progress: 1, total: 5, theme: { id: "demo-castle", name: "示範:古堡驚魂" } });
    expect(typeof room.question).toBe("string");
    // 讓畫面能顯示「自己是誰」:回傳的是伺服端驗證後的顯示暱稱(與加入、續用的回應同形)
    expect(body.data.player).toEqual({ nickname: "小明" });
    expect(counts()).toBe("1,1,1");
    expect(sql(`select nickname from players where room_code = '${roomCode}'`).out).toBe("小明");
  });

  it("random 題庫恰好 pick 關(NEW-01):不接受使用者指定模式或題數", async () => {
    const ok = await (await createRoom()).json();
    expect(ok.data.room.total).toBe(5);
    for (const extra of [{ mode: "sequential" }, { pick: 9 }, { count: 3 }]) {
      const res = await createRoom(extra);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
    }
  });

  it("用戶端設定只含展示用常數,且等於目前的設定值(AC-VAL-09)", async () => {
    const { data } = await (await createRoom()).json();
    expect(Object.keys(data.client).sort()).toEqual(
      ["answerMinIntervalMs", "chatMinIntervalMs", "fallbackPollSeconds", "messageMax", "nicknameMax", "pinMax", "pinMin", "roomCodeLength"]);
    expect(data.client).toEqual({
      nicknameMax: 20, pinMin: 6, pinMax: 12, messageMax: 500, roomCodeLength: 8,
      chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30,
    });
    expect(JSON.stringify(data)).not.toMatch(/secret|pepper|salt|hash|apikey|token|password/i);
  });

  it("回應不含答案、PIN、雜湊、鹽、工作階段值", async () => {
    const res = await createRoom({ pin: "55556666" });
    const text = await res.text();
    const token = cookieOf(res);
    expect(text).not.toMatch(/"answer"\s*:/); // 注意:answerMinIntervalMs 是合法的用戶端設定
    for (const a of sql("select answer from puzzle_versions").out.split("\n")) if (a.length >= 3) expect(text).not.toContain(`"${a}"`);
    for (const secret of ["55556666", token, sha256(token)]) expect(text, secret).not.toContain(secret);
    const hashInDb = sql("select pin_hash from players").out;
    expect(text).not.toContain(hashInDb);
  });
});

describe("cookie 工作階段(AC-SESS-04、SESS-07)", () => {
  it("cookie 是 __Host- 前綴的會話 cookie:HttpOnly、Secure、SameSite=Strict、Path=/,沒有 Domain、沒有到期時間", async () => {
    const res = await createRoom();
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^__Host-session=[A-Za-z0-9_-]{43}(;|$)/); // 256 位元以上
    const attrs = setCookie.split(";").slice(1).map((a) => a.trim().toLowerCase());
    expect(attrs).toEqual(expect.arrayContaining(["path=/", "secure", "httponly", "samesite=strict"]));
    expect(attrs.find((a) => a.startsWith("domain"))).toBeUndefined();
    expect(attrs.find((a) => a.startsWith("max-age") || a.startsWith("expires"))).toBeUndefined();
  });

  it("每次建房的工作階段值都不同", async () => {
    const a = cookieOf(await createRoom({ nickname: "甲" }));
    const b = cookieOf(await createRoom({ nickname: "乙" }));
    expect(a).not.toBe(b);
  });

  it("資料庫只存工作階段值的 SHA-256;原值不在資料庫任何地方", async () => {
    const token = cookieOf(await createRoom());
    expect(sql("select session_hash from sessions").out).toBe(sha256(token));
    expect(dumpData()).not.toContain(token);
  });

  it("重新整理(帶著 cookie 呼叫 resume)不需要重新輸入就回到房間", async () => {
    const created = await createRoom();
    const token = cookieOf(created);
    const { data } = await created.json();
    const res = await post("/api/v1/session/resume", {}, { cookie: `__Host-session=${token}` });
    expect(res.status, await res.clone().text()).toBe(200);
    const resumed = (await res.json()).data;
    expect(resumed.roomCode).toBe(data.roomCode);
    expect(resumed.room).toEqual(data.room);
    expect(resumed.player).toEqual({ nickname: "小明" });
    expect(resumed.client).toEqual(data.client);
  });

  it("沒有 cookie、亂填的 cookie、格式正確但不存在的 cookie → 都是 INVALID_TOKEN,看不出房間是否存在", async () => {
    const forged = "A".repeat(43);
    for (const cookie of [undefined, "__Host-session=garbage", `__Host-session=${forged}`, "other=1"]) {
      const res = await post("/api/v1/session/resume", {}, cookie ? { cookie } : {});
      expect(res.status, String(cookie)).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_TOKEN" } });
    }
  });

  it("工作階段檢查時資料庫不可用 → UNAVAILABLE,而不是 INVALID_TOKEN(不要因為短暫故障把人登出)", async () => {
    const token = cookieOf(await createRoom());
    const { stopRest, startRest } = await import("../support/stack");
    stopRest();
    try {
      const res = await post("/api/v1/session/resume", {}, { cookie: `__Host-session=${token}` });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    } finally { startRest(); }
  });
});

describe("工作階段檢查遇到資料庫錯誤", () => {
  it("資料庫回傳錯誤狀態(5xx,不是連不上)→ UNAVAILABLE,不是 INVALID_TOKEN", async () => {
    const stub = http.createServer((_req, res) => { res.statusCode = 500; res.end("{}"); });
    await new Promise<void>((r) => stub.listen(8794, "127.0.0.1", () => r()));
    const w = await startExtraWorker(8810, ["--var", "REST_URL:http://127.0.0.1:8794"]);
    try {
      const res = await fetch(`${w.url}/api/v1/session/resume`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url, cookie: `__Host-session=${"A".repeat(43)}` },
        body: "{}",
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    } finally { w.stop(); stub.close(); }
  }, 60000);
});

describe("身分由工作階段決定,不信任呼叫端(AC-SESS-01、02)", () => {
  const whoami = (body: Record<string, unknown>, token: string) => post("/api/v1/_test/whoami", body, { cookie: `__Host-session=${token}` });

  it("回傳的是工作階段對應的玩家;呼叫端自稱的暱稱被忽略", async () => {
    const token = cookieOf(await createRoom({ nickname: "真的我" }));
    const res = await whoami({ nickname: "Mallory", playerId: "someone-else" }, token);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ nickname: "真的我" });
  });

  it("別的房間的工作階段、不存在的房間代碼 → 一律 INVALID_TOKEN(回應相同,不洩漏房間是否存在)", async () => {
    const a = await (await createRoom({ nickname: "甲" })).json();
    const resB = await createRoom({ nickname: "乙" });
    const tokenB = cookieOf(resB);
    const roomA = a.data.roomCode;
    const wrongRoom = await whoami({ roomCode: roomA }, tokenB);          // 乙的工作階段,甲的房間
    const noRoom = await whoami({ roomCode: "ZZZZZZZZ" }, tokenB);        // 不存在的房間
    for (const r of [wrongRoom, noRoom]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ ok: false, error: { code: "INVALID_TOKEN" } });
    }
    // 自己的房間代碼(大小寫不拘)可以通過
    const mine = (await resB.json()).data.roomCode as string;
    expect((await whoami({ roomCode: mine.toLowerCase() }, tokenB)).status).toBe(200);
  });

  it("沒有任何有效工作階段時,被擋下的請求會記錄 INVALID_TOKEN 事件", async () => {
    await post("/api/v1/session/resume", {}, { cookie: "__Host-session=garbage" });
    const end = Date.now() + 4000; let n = "0";
    while (Date.now() < end && n === "0") { n = sql("select count(*) from security_events where event_type = 'INVALID_TOKEN'").out; await new Promise((r) => setTimeout(r, 100)); }
    expect(n).toBe("1");
  });
});

describe("人機驗證 Turnstile(AC-SEC-13)", () => {
  for (const [name, over] of [["缺少 token", { turnstileToken: undefined }], ["空字串", { turnstileToken: "" }], ["無效的 token", { turnstileToken: "forged-token" }]] as const) {
    it(`${name} → 403 CAPTCHA_REQUIRED,不寫入任何資料、不發 cookie,並記錄 CAPTCHA_FAILED`, async () => {
      const res = await createRoom(over as Record<string, unknown>);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(CAPTCHA);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(counts()).toBe("0,0,0");
      const end = Date.now() + 4000; let n = "0";
      while (Date.now() < end && n === "0") { n = sql("select count(*) from security_events where event_type = 'CAPTCHA_FAILED'").out; await new Promise((r) => setTimeout(r, 100)); }
      expect(n).toBe("1");
    });
  }

  it("驗證時送出的是伺服端密鑰與使用者的 token(密鑰不會出現在任何回應)", async () => {
    const res = await createRoom({}, { "cf-connecting-ip": "203.0.113.7" });
    expect(res.status).toBe(200);
    const calls = await turnstileCalls();
    expect(calls.length).toBe(1);
    expect(calls[0].response).toBe("valid-token");
    expect(calls[0].secret).toBe("local-turnstile-secret-for-tests");
    expect(calls[0].remoteip).toBe("203.0.113.7");
    expect(await res.text()).not.toContain("local-turnstile-secret");
  });

  it("token 過長 → INVALID_INPUT(不送去驗證)", async () => {
    const res = await createRoom({ turnstileToken: "x".repeat(2049) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID);
    expect((await turnstileCalls()).length).toBe(0);
  });

  it("Turnstile 服務無回應或出錯 → 503 UNAVAILABLE(失敗關閉,不當作通過),且不寫入", async () => {
    const res = await createRoom({ turnstileToken: "error-token" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(counts()).toBe("0,0,0");
    const w = await startExtraWorker(8806, ["--var", "TURNSTILE_VERIFY_URL:http://127.0.0.1:1/siteverify"]);
    try {
      const r = await fetch(`${w.url}/api/v1/rooms`, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url }, body: JSON.stringify(GOOD) });
      expect(r.status).toBe(503);
      expect(counts()).toBe("0,0,0");
    } finally { w.stop(); }
  }, 60000);

  it("沒有設定 TURNSTILE_SECRET_KEY → 500 INTERNAL(失敗關閉,不略過驗證)", async () => {
    const w = await startExtraWorker(8807, ["--var", "TURNSTILE_SECRET_KEY:__UNSET__"]);
    try {
      const r = await fetch(`${w.url}/api/v1/rooms`, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url }, body: JSON.stringify(GOOD) });
      expect(r.status).toBe(500);
      expect(await r.json()).toEqual({ ok: false, error: { code: "INTERNAL" } });
      expect(counts()).toBe("0,0,0");
    } finally { w.stop(); }
  }, 60000);
});

describe("輸入驗證(AC-VAL-01~03、05~07、ERR-03)", () => {
  const accepted: Array<[string, Record<string, unknown>]> = [
    ["暱稱剛好 20 個字", { nickname: "a".repeat(20) }], ["中文暱稱", { nickname: "小明同學" }],
    ["底線與連字號", { nickname: "a_b-c" }], ["暱稱前後有空白(會被去除)", { nickname: "  小華  " }],
    ["PIN 前導零 0042", { pin: "004200" }], ["PIN 剛好 6 位(預設最短)", { pin: "123456" }], ["PIN 剛好 12 位", { pin: "123456789012" }],
  ];
  for (const [name, over] of accepted) {
    it(`${name} → 接受`, async () => {
      const res = await createRoom(over);
      expect(res.status, await res.clone().text()).toBe(200);
    });
  }
  const rejected: Array<[string, Record<string, unknown>]> = [
    ["暱稱 21 個字", { nickname: "a".repeat(21) }], ["暱稱為空", { nickname: "" }], ["暱稱只有空白", { nickname: "   " }],
    ["暱稱含空白", { nickname: "a b" }], ["暱稱含符號", { nickname: "a!b" }], ["暱稱含換行", { nickname: "a\nb" }],
    ["暱稱不是字串", { nickname: 123 }], ["暱稱是 null", { nickname: null }], ["保留字 system", { nickname: "system" }],
    ["保留字 Admin(大小寫)", { nickname: "Admin" }], ["保留字 系統", { nickname: "系統" }], ["全形保留字", { nickname: "ＡＤＭＩＮ" }],
    ["PIN 3 位", { pin: "123" }], ["PIN 5 位(比預設最短少一位)", { pin: "12345" }], ["PIN 13 位", { pin: "1234567890123" }], ["PIN 含字母", { pin: "12a4" }],
    ["PIN 含空白", { pin: "12 34" }], ["PIN 是數字型別", { pin: 1234 }], ["PIN 為空", { pin: "" }],
    ["題庫 ID 格式不對", { themeId: "Bad Theme" }], ["缺少題庫", { themeId: undefined }],
    ["多餘欄位", { isAdmin: true }],
  ];
  for (const [name, over] of rejected) {
    it(`${name} → 400 INVALID_INPUT,不寫入、不送去人機驗證`, async () => {
      const res = await createRoom(over);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
      expect(counts()).toBe("0,0,0");
      expect((await turnstileCalls()).length, "無效輸入不應該消耗人機驗證").toBe(0);
    });
  }

  it("題庫 ID 格式正確但不存在 → 400 INVALID_INPUT,不寫入、不發 cookie(CREATE-07;存在與否只有資料庫知道,所以會先通過人機驗證)", async () => {
    const res = await createRoom({ themeId: "no-such-theme" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(counts()).toBe("0,0,0");
  });

  it("暱稱去除前後空白後才儲存", async () => {
    await createRoom({ nickname: "  小華  " });
    expect(sql("select nickname from players").out).toBe("小華");
  });

  it("界線跟著執行期設定:把 pin_max 與 nickname_max 調小後,新的上限立即生效", async () => {
    expect(sql("update app_config set value = '8'::jsonb where name = 'pin_max'").status).toBe(0);
    expect(sql("update app_config set value = '10'::jsonb where name = 'nickname_max'").status).toBe(0);
    try {
      const deadline = Date.now() + 8000;
      let res = await createRoom({ pin: "123456789" });
      while (res.status !== 400 && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 300)); res = await createRoom({ pin: "123456789" }); }
      expect(res.status).toBe(400);
      expect((await createRoom({ pin: "12345678", nickname: "a".repeat(10) })).status).toBe(200);
      expect((await createRoom({ pin: "12345678", nickname: "a".repeat(11) })).status).toBe(400);
    } finally {
      sql("update app_config set value = '12'::jsonb where name = 'pin_max'");
      sql("update app_config set value = '20'::jsonb where name = 'nickname_max'");
      await new Promise((r) => setTimeout(r, 1500));
    }
  }, 40000);
});

describe("題庫不足(AC-CREATE-05、07)", () => {
  it("題庫題數少於所需 → INVALID_INPUT,沒有任何資料被寫入", async () => {
    sql(`
      insert into themes(theme_id, name, description, mode, pick) values ('thin', '題數不足', 'd', 'random', 5);
      insert into puzzles(puzzle_id, theme_id) values ('thin-1', 'thin'), ('thin-2', 'thin');
      insert into puzzle_versions(puzzle_id, content_hash, question, answer) values ('thin-1', 'h1', 'q', 'a'), ('thin-2', 'h2', 'q', 'a');`);
    const res = await createRoom({ themeId: "thin" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(counts()).toBe("0,0,0");
  });
});

describe("輸入驗證先於昂貴的步驟(AC-CREATE-08)", () => {
  it("無效輸入不會呼叫 Credential Service;有效輸入才會呼叫一次", async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => { seen.push(req.url ?? ""); res.statusCode = 500; res.end("{}"); });
    await new Promise<void>((r) => server.listen(8793, "127.0.0.1", () => r()));
    const w = await startExtraWorker(8808, ["--var", "CREDENTIAL_URL:http://127.0.0.1:8793"]);
    const hit = (over: Record<string, unknown>) => fetch(`${w.url}/api/v1/rooms`, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url }, body: JSON.stringify({ ...GOOD, ...over }) });
    try {
      for (const over of [{ nickname: "" }, { pin: "12" }, { themeId: "Bad Theme" }]) expect((await hit(over)).status).toBe(400);
      expect((await hit({ turnstileToken: "forged" })).status).toBe(403); // 人機驗證失敗也不會呼叫
      expect(seen.length).toBe(0);
      const ok = await hit({});
      expect(seen.length).toBe(1);
      expect(ok.status).toBe(500); // 假的 Credential Service 回 500 → 對外是 INTERNAL
      expect(await ok.json()).toEqual({ ok: false, error: { code: "INTERNAL" } });
    } finally { w.stop(); server.close(); }
  }, 60000);

  it("Credential Service 無法連線 → 503 UNAVAILABLE,沒有半成品、沒有 cookie(AC-CONC-01)", async () => {
    const w = await startExtraWorker(8809, ["--var", "CREDENTIAL_URL:http://127.0.0.1:1"]);
    try {
      const res = await fetch(`${w.url}/api/v1/rooms`, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url }, body: JSON.stringify(GOOD) });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(counts()).toBe("0,0,0");
    } finally { w.stop(); }
  }, 60000);

  it("CSRF 檢查先於一切:缺少自訂標頭 → 拒絕,不呼叫人機驗證", async () => {
    const res = await createRoom({}, { "x-escape-room-client": null });
    expect(res.status).toBe(400);
    expect((await turnstileCalls()).length).toBe(0);
  });
});

describe("PIN 的儲存(AC-SEC-15、JOIN-10)", () => {
  it("資料庫與 Worker 日誌都沒有明文 PIN;同一個 PIN 的兩位玩家雜湊不同", async () => {
    const pin = "90817263";
    await createRoom({ nickname: "甲", pin });
    await createRoom({ nickname: "乙", pin });
    expect(dumpData()).not.toContain(pin);
    const hashes = sql("select pin_hash from players").out.split("\n");
    expect(new Set(hashes).size).toBe(2);
    await new Promise((r) => setTimeout(r, 500));
    expect(readFileSync(workerLog(), "utf8")).not.toContain(pin);
  });

  it("Worker 日誌不含工作階段值或其雜湊", async () => {
    const res = await createRoom({ nickname: "日誌" });
    const token = cookieOf(res);
    await new Promise((r) => setTimeout(r, 500));
    const log = readFileSync(workerLog(), "utf8");
    expect(log).not.toContain(token);
    expect(log).not.toContain(sha256(token));
  });
});

describe("與資料庫 RPC 的整合", () => {
  it("get_room_state 與 API 回傳的狀態一致", async () => {
    const { data } = await (await createRoom()).json();
    const db = (await rpc("get_room_state", { p_room_code: data.roomCode })).json;
    expect(db.question).toBe(data.room.question);
    expect(db.total).toBe(data.room.total);
  });
});
