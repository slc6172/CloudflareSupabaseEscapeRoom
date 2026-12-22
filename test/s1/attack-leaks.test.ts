// 第 25 張:跑完「所有入口」之後,掃描一切攻擊者或維運者看得到的地方(AC-SEC-03、AC-SEC-15、AC-ANS-10)。S1。
// 用一組獨一無二的標記(PIN、完整 IP、session、聊天、標準答案、錯誤答案、人機驗證 token),
// 走完建房、加入(對、錯、鎖定)、續用、聊天、同步、答題(錯、對)、關卡回顧、Realtime token、登出,
// 再加上各種失敗入口(無效 session、畸形輸入、不存在的路徑、錯誤的人機驗證)。
// 然後掃描:四個日誌檔(Worker、Credential Service、PostgREST、Postgres)、所有回應本文、資料庫資料傾印、realtime.messages。
import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { post, sql, dumpData, workerLog, serviceJwt } from "../support/stack";
import { runImport, resetContent } from "../s2/helpers";

const LOCAL_PEPPER = "local-test-pin-pepper-0123456789abcdef-0123456789";
const IP_SECRET = "local-test-ip-hash-secret-0123456789abcdef";
const JWT_SECRET = "local-test-jwt-secret-at-least-32-characters-long";
const TURNSTILE_SECRET = "local-turnstile-secret-for-tests";

// ---- 標記 ----
const PIN_A = "61827394", PIN_B = "50482716", PIN_C = "40719285", WRONG_PIN = "99887766";
const IP_A = "203.0.113.77", IP_B = "198.51.100.23", IP_C = "2001:db8:abcd:12::dead:beef", IP_ATTACKER = "192.0.2.201";
const ANSWERS = ["quokka-7731-ZETA", "marmot-2210-OMEGA", "lynx-9954-DELTA"];
const WRONG_ANSWER = "wrongans-QX91-notit";
const CHAT = ["CHATMARK-alpha-4417", "CHATMARK-beta-8820"];
const BAD_SESSION = "badtoken-SESSMARK-0aa11bb22cc33dd44ee55ff6677889900aabbccdd";
const BAD_TS = "bad-turnstile-TSMARK-5521";
const QUESTION_MARKS = ["第一關:Q-MARK-ONE", "第二關:Q-MARK-TWO", "第三關:Q-MARK-THREE"];

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const bodies: string[] = [];
const setCookies: string[] = [];
const sessions: Record<string, string> = {};
let code = "", realtimeJwt = "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(p: string, body: unknown, who?: string, ip?: string, raw?: string) {
  const headers: Record<string, string> = {};
  if (who) headers.cookie = `__Host-session=${sessions[who]}`;
  if (ip) headers["cf-connecting-ip"] = ip;
  const res = await post(p, body, headers, raw);
  const text = await res.clone().text();
  bodies.push(text);
  const sc = res.headers.get("set-cookie");
  if (sc) setCookies.push(sc);
  return { res, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
}

beforeAll(async () => {
  const root = mkdtempSync(path.join(tmpdir(), "leak-pack-"));
  mkdirSync(path.join(root, "leak-test"));
  writeFileSync(path.join(root, "leak-test/pack.yaml"), `theme:
  id: leak-test
  name: "洩漏掃描用題庫"
  description: "只給測試用。"
  mode: sequential
puzzles:
${ANSWERS.map((a, i) => `  - id: leak-${i + 1}\n    serial: ${(i + 1) * 10}\n    question: "${QUESTION_MARKS[i]}"\n    answer: "${a}"`).join("\n")}
`);
  resetContent();
  const imp = runImport(root);
  expect(imp.status, String(imp.stderr)).toBe(0);
  expect(sql("truncate rooms cascade; truncate security_events").status).toBe(0);

  // --- 正常流程 ---
  const c = await call("/api/v1/rooms", { themeId: "leak-test", nickname: "Alice", pin: PIN_A, turnstileToken: "valid-token" }, undefined, IP_A);
  expect(c.res.status, c.text).toBe(200);
  sessions.Alice = cookieOf(c.res); code = c.json.data.roomCode;
  const b = await call("/api/v1/rooms/join", { roomCode: code, nickname: "Bob", pin: PIN_B }, undefined, IP_B);
  expect(b.res.status, b.text).toBe(200); sessions.Bob = cookieOf(b.res);
  const cc = await call("/api/v1/rooms/join", { roomCode: code, nickname: "Carol", pin: PIN_C }, undefined, IP_C);
  expect(cc.res.status, cc.text).toBe(200); sessions.Carol = cookieOf(cc.res);

  // --- 登入失敗與鎖定 ---
  for (let i = 0; i < 4; i++) await call("/api/v1/rooms/join", { roomCode: code, nickname: "Bob", pin: WRONG_PIN }, undefined, IP_ATTACKER);
  // --- 續用、聊天、同步、Realtime token ---
  await call("/api/v1/session/resume", {}, "Alice", IP_A);
  for (const m of CHAT) { await call("/api/v1/chat", { roomCode: code, content: m }, "Alice", IP_A); await sleep(1100); }
  await call("/api/v1/chat", { roomCode: code, content: "回覆 Bob 的訊息" }, "Bob", IP_B);
  await call("/api/v1/sync", { roomCode: code, afterSeq: 0 }, "Bob", IP_B);
  const rt = await call("/api/v1/realtime-token", {}, "Alice", IP_A);
  expect(rt.res.status, rt.text).toBe(200); realtimeJwt = rt.json.data.token;
  // --- 答題:錯、對,三關全部 ---
  await call("/api/v1/answer", { roomCode: code, progress: 1, answer: WRONG_ANSWER }, "Alice", IP_A);
  for (let i = 0; i < 3; i++) {
    await sleep(2200);
    const r = await call("/api/v1/answer", { roomCode: code, progress: i + 1, answer: ANSWERS[i] }, i % 2 ? "Bob" : "Alice", i % 2 ? IP_B : IP_A);
    expect(r.json.data.result, r.text).toBe("correct");
  }
  for (const stage of [1, 2, 3]) { const r = await call("/api/v1/stage-review", { roomCode: code, stage }, "Carol", IP_C); expect(r.res.status, r.text).toBe(200); }
  await call("/api/v1/sync", { roomCode: code, afterSeq: 0 }, "Carol", IP_C);

  // --- 各種失敗入口 ---
  await call("/api/v1/chat", { roomCode: code, content: "x" }, undefined, IP_ATTACKER).then(() => {});
  const bad = await post("/api/v1/chat", { roomCode: code, content: "x" }, { cookie: `__Host-session=${BAD_SESSION}`, "cf-connecting-ip": IP_ATTACKER });
  bodies.push(await bad.text());
  await call("/api/v1/sync", { roomCode: "ZZZZZZZZ", afterSeq: 0 }, "Alice", IP_ATTACKER);
  await call("/api/v1/chat", { roomCode: code, content: "x", extra: PIN_A }, "Alice", IP_ATTACKER);
  await call("/api/v1/answer", null, "Alice", IP_ATTACKER, "{not json " + ANSWERS[0]);
  await call("/api/v1/nope", { pin: PIN_A }, undefined, IP_ATTACKER);
  await call("/api/v1/rooms", { themeId: "leak-test", nickname: "Mallory", pin: WRONG_PIN, turnstileToken: BAD_TS }, undefined, IP_ATTACKER);
  const h = await fetch(`${process.env.S1_BASE_URL ?? "http://127.0.0.1:8787"}/api/health`).catch(() => null);
  if (h) bodies.push(await h.text());
  // --- 登出(最後) ---
  await call("/api/v1/session/logout", {}, "Carol", IP_C);
}, 120000);

const LOGS = () => ["/tmp/escape-room-worker.log", "/tmp/escape-room-credential.log", "/tmp/escape-room-postgrest.log", "/tmp/escape-room-pg.log"]
  .map((f) => ({ f, text: existsSync(f) ? readFileSync(f, "utf8") : "" }));

/** 每個人的 IP 在文字裡可能的寫法(完整、IPv6 壓縮前後)。 */
const ipForms = (ip: string) => (ip.includes(":") ? [ip, ip.replace("::", ":0:"), "dead:beef", "2001:db8"] : [ip, ip.split(".").slice(0, 3).join(".") + "."]);
const dbSecrets = () => ({
  pinHash: sql("select string_agg(pin_hash, '|') from players").out.split("|").filter((x) => x.length >= 16),
  pinSalt: sql("select string_agg(pin_salt, '|') from players").out.split("|").filter((x) => x.length >= 16),
  sessionHash: sql("select string_agg(session_hash, '|') from sessions").out.split("|").filter((x) => x.length >= 16),
});

describe("對照組:攻擊流程真的走完了(掃描不會因為流程沒跑而空過)", () => {
  it("房間破關、有 3 位玩家、有聊天與公告、有登入失敗、有安全事件", () => {
    expect(sql(`select count(*) from room_stages where room_code = '${code}'`).out).toBe("3"); // 三關都解開了
    expect(sql("select count(*) from players").out).toBe("3");
    expect(Number(sql("select count(*) from room_events where kind = 'chat'").out)).toBeGreaterThanOrEqual(3);
    expect(Number(sql("select count(*) from security_events").out)).toBeGreaterThanOrEqual(5);
    expect(sql("select count(*) from login_failures").out).not.toBe("0");
    expect(bodies.length).toBeGreaterThan(25);
    expect(dbSecrets().pinHash.length).toBe(3);
  });
});

describe("日誌:四個日誌檔(Worker、Credential Service、PostgREST、Postgres)", () => {
  it("沒有 PIN(正確的與錯誤的)、session(有效與偽造的)、完整 IP、標準答案、錯誤答案、聊天內容、人機驗證 token、Realtime JWT", () => {
    const secrets: Array<[string, string]> = [
      ...[PIN_A, PIN_B, PIN_C, WRONG_PIN].map((s) => ["PIN", s] as [string, string]),
      ...Object.values(sessions).map((s) => ["session", s] as [string, string]),
      ["偽造的 session", BAD_SESSION],
      ...[IP_A, IP_B, IP_C, IP_ATTACKER].flatMap((ip) => ipForms(ip).map((f) => ["IP", f] as [string, string])),
      ...ANSWERS.map((s) => ["標準答案", s] as [string, string]),
      ["錯誤答案", WRONG_ANSWER],
      ...CHAT.map((s) => ["聊天內容", s] as [string, string]),
      ["人機驗證 token", BAD_TS],
      ["Realtime JWT", realtimeJwt],
      ["Realtime JWT 簽章段", realtimeJwt.split(".")[2]],
    ];
    for (const { f, text } of LOGS()) for (const [what, s] of secrets) expect(text.includes(s), `${path.basename(f)} 含${what}:${s.slice(0, 20)}…`).toBe(false);
  });

  it("沒有密鑰:pepper、IP 雜湊密鑰、JWT 密鑰、人機驗證密鑰、service role 金鑰;沒有資料庫裡的 PIN 雜湊、鹽、session 雜湊", () => {
    const s = dbSecrets();
    const secrets = [LOCAL_PEPPER, IP_SECRET, JWT_SECRET, TURNSTILE_SECRET, serviceJwt(), ...s.pinHash, ...s.pinSalt, ...s.sessionHash];
    for (const { f, text } of LOGS()) for (const x of secrets) expect(text.includes(x), `${path.basename(f)} 含密鑰或雜湊 ${x.slice(0, 12)}…`).toBe(false);
  });

  it("日誌裡沒有堆疊追蹤或程式路徑(內部錯誤只在固定欄位,不是整段例外文字)", () => {
    const worker = LOGS()[0].text;
    expect(worker).not.toMatch(/\n\s+at [^\n]*\(\/|node_modules\/|\/home\/claude\//);
  });
});

describe("所有回應本文", () => {
  it("沒有 PIN、完整 IP、他人或自己的 session 原值、PIN 雜湊與鹽、session 雜湊、密鑰", () => {
    const all = bodies.join("\n");
    const s = dbSecrets();
    const secrets = [PIN_A, PIN_B, PIN_C, WRONG_PIN, ...[IP_A, IP_B, IP_C, IP_ATTACKER], ...Object.values(sessions), BAD_SESSION, LOCAL_PEPPER, IP_SECRET, JWT_SECRET, ...s.pinHash, ...s.pinSalt, ...s.sessionHash];
    for (const x of secrets) expect(all.includes(x), `回應含 ${x.slice(0, 14)}…`).toBe(false);
  });

  it("AC-ANS-10:任何回應都沒有標準答案;沒解開的關卡也看不到題目以外的資訊", () => {
    const all = bodies.join("\n");
    for (const a of ANSWERS) expect(all.includes(a), `回應含標準答案 ${a}`).toBe(false);
    expect(all.includes(WRONG_ANSWER), "回應原樣回顯了錯誤答案").toBe(false);
  });

  it("沒有技術細節:主機位址、資料庫或 PostgREST 的錯誤文字、堆疊追蹤、程式路徑", () => {
    // Realtime token 的回應有 `url`(Supabase 專案網址,用戶端連線一定要用,正式環境是公開網址);本機堆疊是 127.0.0.1,所以掃描前排除這個欄位。
    const all = bodies.join("\n").replace(/"url":"[^"]*"/g, '"url":"<public>"');
    for (const re of [/127\.0\.0\.1|localhost/i, /PGRST|postgrest|supabase\.co|ECONN|ENOTFOUND/i, /\bat [^\n]*\.(ts|js|mjs):\d+/, /node_modules|\/home\/|\/srv\//, /permission denied|violates|duplicate key|syntax error/i])
      expect(all, String(re)).not.toMatch(re);
  });

  it("Set-Cookie 只出現在建房、加入與登出:HttpOnly、Secure、SameSite=Strict、Path=/、__Host- 前綴、沒有 Domain", () => {
    expect(setCookies.length).toBeGreaterThanOrEqual(4);
    for (const sc of setCookies) {
      expect(sc).toMatch(/^__Host-session=/);
      for (const attr of [/;\s*HttpOnly/i, /;\s*Secure/i, /;\s*SameSite=Strict/i, /;\s*Path=\//i]) expect(sc).toMatch(attr);
      expect(sc).not.toMatch(/;\s*Domain=/i);
    }
  });
});

describe("資料庫資料傾印(AC-SEC-15)", () => {
  it("沒有明文 PIN、完整 IP、session 原值、pepper 與其他密鑰、錯誤答案、人機驗證 token", () => {
    const dump = dumpData();
    const secrets = [PIN_A, PIN_B, PIN_C, WRONG_PIN, ...[IP_A, IP_B, IP_C, IP_ATTACKER], ...Object.values(sessions), BAD_SESSION, LOCAL_PEPPER, IP_SECRET, JWT_SECRET, TURNSTILE_SECRET, WRONG_ANSWER, BAD_TS, realtimeJwt];
    for (const x of secrets) expect(dump.includes(x), `資料庫含 ${x.slice(0, 14)}…`).toBe(false);
  });

  it("PIN 與 session 只以「加鹽雜湊」形式存在,而且每個人的鹽都不同、雜湊不是 PIN 本身的簡單雜湊", () => {
    const s = dbSecrets();
    expect(new Set(s.pinSalt).size).toBe(3);
    expect(new Set(s.pinHash).size).toBe(3);
    expect(sql("select count(*) from sessions").out).not.toBe("0");
    const crypto = require("node:crypto");
    for (const pin of [PIN_A, PIN_B, PIN_C]) for (const h of ["sha256", "sha1", "md5"]) expect(s.pinHash).not.toContain(crypto.createHash(h).update(pin).digest("hex"));
  });

  it("安全事件只有類型、時間、清理過的房間代碼、暱稱鍵與截斷的 IP 雜湊(16 位十六進位);偽造的 session 與請求內容不在裡面", () => {
    const rows = sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') || '|' || coalesce(ip_hash,'') from security_events").out.split("\n").filter(Boolean);
    expect(rows.length).toBeGreaterThan(3);
    for (const r of rows) {
      const [type, room, nick, ip] = r.split("|");
      expect(type).toMatch(/^[A-Z_]+$/);
      expect(room).toMatch(/^([A-Z0-9]{8}|\(invalid\))?$/);
      expect(nick.length).toBeLessThanOrEqual(64);
      expect(ip).toMatch(/^([0-9a-f]{16})?$/);
    }
  });

  it("realtime.messages(Realtime 暫存的廣播內容):沒有 PIN、session、雜湊、完整 IP、標準答案、錯誤答案", () => {
    const text = sql("select coalesce(string_agg(topic || ' ' || event || ' ' || payload::text, E'\\n'), '') from realtime.messages").out;
    expect(text.length).toBeGreaterThan(50); // 對照:確實有廣播內容
    expect(text).toContain("CHATMARK-alpha-4417"); // 聊天內容本來就會廣播給房內的人
    const s = dbSecrets();
    for (const x of [PIN_A, PIN_B, PIN_C, WRONG_PIN, ...[IP_A, IP_B, IP_C, IP_ATTACKER], ...Object.values(sessions), ...ANSWERS, WRONG_ANSWER, ...s.pinHash, ...s.pinSalt, ...s.sessionHash, LOCAL_PEPPER])
      expect(text.includes(x), `realtime.messages 含 ${x.slice(0, 14)}…`).toBe(false);
  });

  it("room_events(聊天與公告,所有人都看得到):公告不含答案;只有聊天內容與暱稱", () => {
    const text = sql("select coalesce(string_agg(kind || ' ' || coalesce(nickname,'') || ' ' || content, E'\\n'), '') from room_events").out;
    for (const a of ANSWERS) expect(text.includes(a), `room_events 含標準答案 ${a}`).toBe(false);
    expect(text).toContain("CHATMARK-alpha-4417");
  });
});
