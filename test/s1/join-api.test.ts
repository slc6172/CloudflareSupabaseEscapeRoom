// 第 12 張(階段 3):加入與重新登入端點(Worker → Credential Service → 資料庫)。S1。
// AC-JOIN-01~07、10、AC-VAL-04、AC-SESS-03、AC-THR-09、12、AC-CAP-01、AC-CONC-02、AC-ERR-03、AC-SEC-13(加入的 token 規則)。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import path from "node:path";
import { post, sql, dumpData, turnstileCalls, resetTurnstile, startExtraWorker } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const CREATE = { themeId: "demo-castle", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" };
const createRoom = (over: Record<string, unknown> = {}) => post("/api/v1/rooms", { ...CREATE, ...over });
const joinRoom = (roomCode: string, over: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) =>
  post("/api/v1/rooms/join", { roomCode, nickname: "Bob", pin: "73917391", ...over }, headers);
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const asSession = (token: string) => ({ cookie: `__Host-session=${token}` });
const whoami = (token: string) => post("/api/v1/_test/whoami", {}, asSession(token));
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions)").out;
const err = (code: string) => ({ ok: false, error: { code } });

let room: string;
let aliceToken: string;
beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  sql("truncate security_events");
  await resetTurnstile();
  const res = await createRoom();
  expect(res.status, await res.clone().text()).toBe(200);
  aliceToken = cookieOf(res);
  room = (await res.json()).data.roomCode;
  await resetTurnstile();
});

describe("新暱稱 = 註冊(AC-JOIN-02、AC-JOIN-10)", () => {
  it("回傳房間代碼、房間狀態(含目前題目)、玩家暱稱與用戶端設定;設定 cookie;新增玩家", async () => {
    const res = await joinRoom(room);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.roomCode).toBe(room);
    expect(body.data.room).toMatchObject({ roomCode: room, status: "active", progress: 1, total: 5 });
    expect(typeof body.data.room.question).toBe("string");
    expect(body.data.player).toEqual({ nickname: "Bob" });
    expect(body.data.client.pinMax).toBe(12);
    expect(counts()).toBe("1,2,2");
    const token = cookieOf(res);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await whoami(token)).status).toBe(200);
  });

  it("cookie 屬性與建房相同:__Host-、HttpOnly、Secure、SameSite=Strict、Path=/,沒有 Domain 與到期時間", async () => {
    const setCookie = (await joinRoom(room)).headers.get("set-cookie")!;
    const attrs = setCookie.split(";").slice(1).map((a) => a.trim().toLowerCase());
    expect(setCookie).toMatch(/^__Host-session=/);
    expect(attrs).toEqual(expect.arrayContaining(["path=/", "secure", "httponly", "samesite=strict"]));
    expect(attrs.find((a) => a.startsWith("domain") || a.startsWith("max-age") || a.startsWith("expires"))).toBeUndefined();
  });

  it("房間代碼不分大小寫、容許前後空白", async () => {
    for (const code of [room.toLowerCase(), `  ${room} `]) {
      const res = await joinRoom(code, { nickname: `U${Math.random().toString(36).slice(2, 7)}` });
      expect(res.status, code).toBe(200);
    }
  });

  it("回應不含 PIN、雜湊、鹽、答案、工作階段雜湊;資料庫沒有明文 PIN(成功與失敗之後都檢查)", async () => {
    const res = await joinRoom(room, { pin: "55667788" });
    const text = await res.text();
    const token = cookieOf(res);
    for (const secret of ["55667788", token]) expect(text, secret).not.toContain(secret);
    expect(text).not.toMatch(/pin_hash|pin_salt|\"answer\"\s*:/);
    for (const h of sql("select pin_hash from players").out.split("\n")) expect(text).not.toContain(h);
    await joinRoom(room, { nickname: "Alice", pin: "99998888" }); // 失敗的重新登入
    const dump = dumpData();
    for (const pin of ["55667788", "99998888", "73917391"]) expect(dump, pin).not.toContain(pin);
  });
});

describe("既有暱稱 = 重新登入(AC-JOIN-03、04、05、AC-VAL-04、AC-SESS-03)", () => {
  it("正確 PIN(含前導零 0042):不產生重複玩家列,看到目前進度;玩家暱稱是第一次的顯示暱稱", async () => {
    const res = await joinRoom(room, { nickname: "ALICE", pin: "004200" });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expect(body.data.room).toMatchObject({ roomCode: room, progress: 1 });
    expect(body.data.player).toEqual({ nickname: "Alice" });
    expect(counts()).toBe("1,1,1");
  });
  it("全形暱稱視為同一人", async () => {
    expect((await joinRoom(room, { nickname: "ＡＬＩＣＥ", pin: "004200" })).status).toBe(200);
    expect(counts()).toBe("1,1,1");
  });
  it("重新登入簽發新 session,舊 session 立即失效(whoami、resume 都是 INVALID_TOKEN),新的有效", async () => {
    expect((await whoami(aliceToken)).status).toBe(200);
    const res = await joinRoom(room, { nickname: "Alice", pin: "004200" });
    const fresh = cookieOf(res);
    expect(fresh).not.toBe(aliceToken);
    const old = await whoami(aliceToken);
    expect(old.status).toBe(401);
    expect(await old.json()).toEqual(err("INVALID_TOKEN"));
    const oldResume = await post("/api/v1/session/resume", {}, asSession(aliceToken));
    expect(await oldResume.json()).toEqual(err("INVALID_TOKEN"));
    expect((await whoami(fresh)).status).toBe(200);
    expect((await post("/api/v1/session/resume", {}, asSession(fresh))).status).toBe(200);
  });
  it("錯誤 PIN → 401 BAD_CREDENTIALS;沒有 set-cookie、舊 session 仍有效、資料不變", async () => {
    const res = await joinRoom(room, { nickname: "Alice", pin: "999900" });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(err("BAD_CREDENTIALS"));
    expect((await whoami(aliceToken)).status).toBe(200);
    expect(counts()).toBe("1,1,1");
  });
  it("重新登入的 session 是 256 位元的新值,資料庫只存它的雜湊", async () => {
    const fresh = cookieOf(await joinRoom(room, { nickname: "Alice", pin: "004200" }));
    expect(dumpData()).not.toContain(fresh);
  });
});

describe("登入失敗的回應不洩漏資訊(AC-THR-12)", () => {
  it("不同房間、不同玩家的 PIN 錯誤,回應完全相同(狀態、本文、標頭中的錯誤碼)", async () => {
    const other = (await (await createRoom({ nickname: "Zed", pin: "111100" })).json()).data.roomCode;
    const a = await joinRoom(room, { nickname: "Alice", pin: "000000" });
    const b = await joinRoom(other, { nickname: "Zed", pin: "000000" });
    const c = await joinRoom(room, { nickname: "ALICE", pin: "12345678" });
    for (const r of [a, b, c]) expect(r.status).toBe(401);
    const texts = await Promise.all([a, b, c].map((r) => r.text()));
    expect(new Set(texts).size).toBe(1);
    expect(JSON.parse(texts[0])).toEqual(err("BAD_CREDENTIALS"));
  });
  it("回應不包含暱稱或房間代碼", async () => {
    const text = await (await joinRoom(room, { nickname: "Alice", pin: "000000" })).text();
    expect(text).not.toMatch(/Alice|alice/);
    expect(text).not.toContain(room);
  });
});

describe("新暱稱不累積節流狀態(AC-THR-09)", () => {
  it("連續用許多新暱稱加入(分散在多個房間):全部是註冊,沒有任何 BAD_CREDENTIALS 或 THROTTLED,也沒有登入失敗事件", async () => {
    const rooms = [room];
    for (let i = 0; i < 2; i++) rooms.push((await (await createRoom({ nickname: `Host${i}` })).json()).data.roomCode);
    for (let i = 0; i < 18; i++) {
      const res = await joinRoom(rooms[i % 3], { nickname: `New${i}` });
      expect(res.status, `第 ${i} 次`).toBe(200);
    }
    expect(sql("select count(*) from security_events").out).toBe("0");
  }, 60000);
});

describe("房間狀態(AC-JOIN-01、06、AC-ERR-03)", () => {
  it("房間不存在 → 404 ROOM_NOT_FOUND,不設定 cookie、不寫入", async () => {
    const res = await joinRoom("ZZZZZZZZ");
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(err("ROOM_NOT_FOUND"));
    expect(counts()).toBe("1,1,1");
  });
  it("加入已破關的房間:真實的已破關狀態(沒有目前題目)", async () => {
    sql(`update rooms set progress = 6 where room_code = '${room}'`);
    const { data } = await (await joinRoom(room)).json();
    expect(data.room).toMatchObject({ status: "solved", progress: 6, total: 5, question: null });
  });
});

describe("房間容量(AC-CAP-01)", () => {
  it("第 9 位新玩家 → 409 ROOM_FULL,不設 cookie、不寫入;既有玩家重新登入不受影響;另一個房間仍可加入;並記錄 ROOM_FULL 事件", async () => {
    for (let i = 2; i <= 8; i++) expect((await joinRoom(room, { nickname: `P${i}` })).status).toBe(200);
    expect(counts()).toBe("1,8,8");
    const res = await joinRoom(room, { nickname: "Ninth" });
    expect(res.status).toBe(409);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(err("ROOM_FULL"));
    expect(counts()).toBe("1,8,8");
    expect((await joinRoom(room, { nickname: "P3", pin: "73917391" })).status).toBe(200);
    const other = (await (await createRoom({ nickname: "Zed" })).json()).data.roomCode;
    expect((await joinRoom(other, { nickname: "Ninth" })).status).toBe(200);
    // 事件寫入在回應之後,稍等
    let ev = "";
    for (let i = 0; i < 20 && !ev; i++) { ev = sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') from security_events").out; if (!ev) await new Promise((r) => setTimeout(r, 200)); }
    expect(ev).toBe(`ROOM_FULL|${room}|ninth`);
  }, 90000);
});

describe("輸入檢查與鎖(AC-CONC-02、AC-VAL-01~03、05~07)", () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["缺少房間代碼", { roomCode: undefined }], ["房間代碼太短", { roomCode: "ABC" }], ["房間代碼含 0/O/1/I", { roomCode: "ABCD0123" }],
    ["房間代碼不是字串", { roomCode: 12345678 }], ["暱稱為空", { nickname: "" }], ["暱稱含符號", { nickname: "a!b" }],
    ["暱稱過長", { nickname: "a".repeat(21) }], ["保留字 admin", { nickname: "Admin" }], ["PIN 太短", { pin: "123" }],
    ["PIN 太長", { pin: "1".repeat(13) }], ["PIN 含字母", { pin: "12ab" }], ["PIN 不是字串", { pin: 1234 }],
    ["未知欄位 themeId", { themeId: "demo-castle" }], ["未知欄位 nicknameKey", { nicknameKey: "x" }],
    ["token 太長", { turnstileToken: "x".repeat(2049) }],
  ];
  it.each(bad)("%s → 400 INVALID_INPUT,不寫入", async (_n, over) => {
    const res = await joinRoom(room, over);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(err("INVALID_INPUT"));
    expect(counts()).toBe("1,1,1");
  });
  it("無效輸入在 Worker 就被擋下,根本不會送到 Credential Service(憑證服務網址指向死埠:無效 → 400,有效 → 503)", async () => {
    const w = await startExtraWorker(8812, ["--var", "CREDENTIAL_URL:http://127.0.0.1:9/credential"]);
    try {
      const send = (over: Record<string, unknown>) => fetch(`${w.url}/api/v1/rooms/join`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url },
        body: JSON.stringify({ roomCode: room, nickname: "Bob", pin: "73917391", ...over }),
      });
      for (const [name, over] of bad) {
        const res = await send(over);
        expect(res.status, name).toBe(400);
        expect(await res.json(), name).toEqual(err("INVALID_INPUT"));
      }
      expect((await send({})).status).toBe(503);
    } finally { w.stop(); }
  }, 90000);

  it("房間列被鎖住時:無效輸入與無效 session 都立即回覆(不進入鎖定區段);有效的加入會等待", async () => {
    const holder = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", `select 1 from rooms where room_code = '${room}' for update; select pg_sleep(4)`], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 800));
      const t0 = Date.now();
      expect((await joinRoom(room, { pin: "12ab" })).status).toBe(400);
      expect((await post("/api/v1/session/resume", {}, asSession("A".repeat(43)))).status).toBe(401);
      expect(Date.now() - t0).toBeLessThan(2500);
      const t1 = Date.now();
      const ok = await joinRoom(room);
      expect(ok.status).toBe(200);
      expect(Date.now() - t1).toBeGreaterThan(1500);
    } finally { holder.kill(); }
  }, 30000);
});

describe("並行(AC-JOIN-07)", () => {
  it("兩個請求同時用同一個新暱稱加入:只存在一位玩家;PIN 相同者都成功,PIN 不同者後到的得到 BAD_CREDENTIALS", async () => {
    const same = await Promise.all([joinRoom(room, { nickname: "Neo", pin: "123400" }), joinRoom(room, { nickname: "Neo", pin: "123400" })]);
    expect(same.map((r) => r.status)).toEqual([200, 200]);
    expect(sql(`select count(*) from players where nickname_key = 'neo'`).out).toBe("1");
    const diff = await Promise.all([joinRoom(room, { nickname: "Trin", pin: "111100" }), joinRoom(room, { nickname: "Trin", pin: "222200" })]);
    expect(diff.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(sql(`select count(*) from players where nickname_key = 'trin'`).out).toBe("1");
  }, 60000);
});

describe("人機驗證(加入與登入:有 token 才驗證;失敗階梯由第 13 張加上)", () => {
  it("token 有效 → 通過,並且確實呼叫了 siteverify", async () => {
    const res = await joinRoom(room, { turnstileToken: "valid-token" });
    expect(res.status).toBe(200);
    expect((await turnstileCalls()).length).toBe(1);
  });
  it("token 存在但無效 → 403 CAPTCHA_REQUIRED(與建房一致),不寫入、不設 cookie,並記錄 CAPTCHA_FAILED(含房間代碼與暱稱鍵)", async () => {
    const res = await joinRoom(room, { turnstileToken: "bad-token" });
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(err("CAPTCHA_REQUIRED"));
    expect(counts()).toBe("1,1,1");
    let ev = "";
    for (let i = 0; i < 20 && !ev; i++) { ev = sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') from security_events").out; if (!ev) await new Promise((r) => setTimeout(r, 200)); }
    expect(ev).toBe(`CAPTCHA_FAILED|${room}|bob`);
  });
  it("沒有 token → 目前不強制(平常不要求,達失敗門檻才強制,見第 13 張):通過,且不呼叫 siteverify", async () => {
    const res = await joinRoom(room);
    expect(res.status).toBe(200);
    expect((await turnstileCalls()).length).toBe(0);
  });
  it("驗證服務故障(token 存在)→ 503 UNAVAILABLE,失敗關閉,不寫入", async () => {
    const res = await joinRoom(room, { turnstileToken: "error-token" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(err("UNAVAILABLE"));
    expect(counts()).toBe("1,1,1");
  });
});

// ───────── 第 13 張:登入節流(Worker → Credential Service → 資料庫)─────────
const ipHeader = (ip: string) => ({ "cf-connecting-ip": ip });
const wrong = (ip: string, over: Record<string, unknown> = {}) => joinRoom(room, { nickname: "Alice", pin: "999900", ...over }, ipHeader(ip));
const right = (ip: string, over: Record<string, unknown> = {}) => joinRoom(room, { nickname: "Alice", pin: "004200", ...over }, ipHeader(ip));
const events = () => sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') || '|' || coalesce(ip_hash,'') from security_events order by created_at, id").out.split("\n").filter(Boolean);
async function eventsSettled(expectCount: number) {
  let ev = events();
  for (let i = 0; i < 25 && ev.length < expectCount; i++) { await new Promise((r) => setTimeout(r, 200)); ev = events(); }
  return ev;
}
const settle = () => new Promise((r) => setTimeout(r, 700)); // 事件在回應之後才寫入,給「沒有事件」的斷言一點時間
const IPA = "203.0.113.50", IPB = "203.0.113.51";

describe("失敗階梯(AC-THR-01~03、06、10、13、AC-JOIN-08)", () => {
  it("錯誤 3 次都是 401 BAD_CREDENTIALS;之後連正確 PIN 也是 429 THROTTLED(沒有 cookie、舊 session 仍有效、不寫入)", async () => {
    for (let i = 1; i <= 3; i++) {
      const res = await wrong(IPA);
      expect(res.status, `第 ${i} 次`).toBe(401);
      expect(await res.json()).toEqual(err("BAD_CREDENTIALS"));
    }
    for (const r of [await right(IPA), await wrong(IPA)]) {
      expect(r.status).toBe(429);
      expect(r.headers.get("set-cookie")).toBeNull();
      expect(await r.json()).toEqual(err("THROTTLED"));
    }
    expect((await whoami(aliceToken)).status).toBe(200);
    expect(sql("select sum(failures) from login_failures").out).toBe("3");
  }, 60000);

  it("安全事件:每次 PIN 錯誤記錄 LOGIN_FAILED、等待期間的嘗試記錄 LOGIN_THROTTLED,含房間代碼、暱稱鍵與 IP 雜湊,沒有 PIN", async () => {
    for (let i = 0; i < 3; i++) await wrong(IPA);
    await right(IPA);
    const ev = await eventsSettled(4);
    expect(ev.filter((e) => e.startsWith("LOGIN_FAILED|")).length).toBe(3);
    expect(ev.filter((e) => e.startsWith("LOGIN_THROTTLED|")).length).toBe(1);
    for (const e of ev) expect(e).toMatch(new RegExp(`^(LOGIN_FAILED|LOGIN_THROTTLED)\\|${room}\\|alice\\|[0-9a-f]{16}$`));
    const dump = sql("select * from security_events").out;
    for (const secret of ["9999", "0042", IPA]) expect(dump, secret).not.toContain(secret);
  }, 60000);

  it("成功登入不記錄任何安全事件(AC-THR-13);等待結束後正確 PIN 成功、輪換 session、歸零", async () => {
    for (let i = 0; i < 3; i++) await wrong(IPA);
    await eventsSettled(3);
    sql("update login_failures set blocked_until = now() - interval '1 millisecond'");
    const res = await right(IPA);
    expect(res.status, await res.clone().text()).toBe(200);
    const fresh = cookieOf(res);
    await settle();
    expect(events().length).toBe(3); // 成功登入沒有新增任何事件(只有先前的 3 筆 LOGIN_FAILED)
    expect((await whoami(aliceToken)).status).toBe(401); // (這個呼叫自己會記一筆 INVALID_TOKEN,所以放在計數之後)
    expect((await whoami(fresh)).status).toBe(200);
    expect(sql("select count(*) from login_failures").out).toBe("0");
    // 歸零後再失敗兩次不被節流
    expect((await wrong(IPA)).status).toBe(401);
    expect((await wrong(IPA)).status).toBe(401);
  }, 60000);

  it("IP 分流(AC-THR-10):IP-A 被節流時,IP-B 對同一暱稱正常登入;其他暱稱與其他房間也不受影響", async () => {
    await joinRoom(room, { nickname: "Bob", pin: "73917391" }, ipHeader(IPA));
    for (let i = 0; i < 3; i++) await wrong(IPA);
    expect((await right(IPA)).status).toBe(429);
    expect((await joinRoom(room, { nickname: "Bob", pin: "73917391" }, ipHeader(IPA))).status).toBe(200);
    const other = (await (await createRoom({ nickname: "Alice", pin: "004200" })).json()).data.roomCode;
    expect((await joinRoom(other, { nickname: "Alice", pin: "004200" }, ipHeader(IPA))).status).toBe(200);
    expect((await right(IPB)).status).toBe(200);
  }, 60000);

  it("資料庫裡只有 IP 雜湊(16 位十六進位),不同 IP 不同列,沒有原始 IP(沒帶標頭時本機 wrangler 會補上自己的 IP,所以也是一列雜湊;取不到 IP 的共同列在資料庫與服務層測試)", async () => {
    await wrong(IPA); await wrong(IPB); await joinRoom(room, { nickname: "Alice", pin: "999900" });
    const rows = sql("select ip_hash from login_failures order by ip_hash").out.split("\n");
    expect(rows.length).toBe(3);
    for (const r of rows) expect(r).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(rows).size).toBe(3);
    expect(sql("select * from login_failures").out).not.toMatch(/203\.0\.113|127\.0\.0\.1/);
  }, 60000);

  it("並行猜測無法繞過階梯:同一 IP 同時送出 12 個錯誤 PIN,恰好 3 個 401、9 個 429", async () => {
    const rs = await Promise.all(Array.from({ length: 12 }, () => wrong(IPA)));
    const statuses = rs.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBe(3);
    expect(statuses.filter((s) => s === 429).length).toBe(9);
  }, 90000);
});

describe("彙總保護(AC-THR-11)", () => {
  const spread = async (k: number) => { for (let i = 0; i < k; i++) expect((await wrong(`198.51.100.${i + 1}`)).status).toBe(401); };
  it("跨 IP 的失敗達 10 次 → 403 CAPTCHA_REQUIRED(沒帶 token),記錄 CAPTCHA_FAILED,不寫入、不輪換;帶有效 token 與正確 PIN → 成功(不是鎖死)", async () => {
    await spread(10);
    const res = await right("198.51.100.99");
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(err("CAPTCHA_REQUIRED"));
    expect((await whoami(aliceToken)).status).toBe(200);
    const ev = await eventsSettled(11);
    expect(ev.filter((e) => e.startsWith("CAPTCHA_FAILED|")).length).toBe(1);
    const ok = await right("198.51.100.99", { turnstileToken: "valid-token" });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(sql("select count(*) from login_failures").out).toBe("0");
    expect((await right("198.51.100.77")).status).toBe(200); // 歸零後不再需要
  }, 120000);
  it("帶有效 token 但 PIN 錯誤 → 仍是 401 BAD_CREDENTIALS 並繼續累積", async () => {
    await spread(10);
    const res = await wrong("198.51.100.99", { turnstileToken: "valid-token" });
    expect(res.status).toBe(401);
    expect(sql("select sum(failures) from login_failures").out).toBe("11");
  }, 120000);
  it("9 次還不需要人機驗證", async () => {
    await spread(9);
    expect((await right("198.51.100.98")).status).toBe(200);
  }, 120000);
});
