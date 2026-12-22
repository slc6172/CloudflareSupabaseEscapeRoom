// 第 27 張:災難復原演練(SPEC §17;AC-NEW-07)。
// 情境:雲端專案整個沒了(或被刪)。從 git 重建一個全新的專案,玩家資料是暫時性的、不需要保留。
// 這個演練在同一個 Postgres 上另外建一個「全新的專案」(新資料庫、新 PostgREST、全新的 JWT 密鑰、新的 PIN pepper、
// 新的 IP 雜湊密鑰、新的 Realtime 簽章金鑰、新的 service key),用的是和正式部署相同的腳本,依手冊的順序:
//   1 建立專案並推送遷移 → 2 同步設定 → 3 匯入題庫 → 4 重設執行期密鑰 → 5 啟動服務(Edge Function、Worker) → 6 冒煙測試 → 7 完整遊戲流程
// 然後證明新舊專案完全獨立:舊的房間、session、Realtime token、service key、PIN 雜湊在新專案裡全部無效。
// 每一步的耗時寫到 /tmp/escape-room-dr-drill.json(寫進 docs/prod-runbook.md 的演練紀錄)。
//
// 沒有涵蓋(要在真實的雲端做,見手冊的逐步程序):在 Supabase 建立專案、Cloudflare 的 Worker 與 Turnstile 小工具、GitHub 的 Secrets 與 Variables、DNS。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID, generateKeyPairSync, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startExtraWorker, startExtraCredential, sql as mainSql, serviceJwt as oldServiceJwt } from "../support/stack";
import { ROOT } from "../s2/helpers";

const DB = "app_drill", REST_PORT = 54340, WORKER_PORT = 8890, CRED_PORT = 8891;
const JWT_SECRET = randomBytes(32).toString("hex");            // 新專案的 JWT 密鑰(與舊專案不同)
const PIN_PEPPER = randomBytes(32).toString("hex");            // 新的 PIN pepper
const IP_HASH_SECRET = randomBytes(32).toString("hex");        // 新的 IP 雜湊主密鑰
const REST_URL = `http://127.0.0.1:${REST_PORT}`;
const stackEnv = { ...process.env, DB_NAME: DB, REST_PORT: String(REST_PORT), REST_PID: "/tmp/escape-room-drill-rest.pid", REST_CONF: "/tmp/escape-room-drill-rest.conf", JWT_SECRET };
const stack = (...a: string[]) => spawnSync("bash", [path.join(ROOT, "scripts/stack.sh"), ...a], { env: stackEnv, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const drillSql = (q: string) => { const r = stack("sql", q); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };

const b64 = (x: unknown) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
const signJwt = (role: string, secret = JWT_SECRET) => { const h = b64({ alg: "HS256", typ: "JWT" }), p = b64({ iss: "drill", role, exp: 4102444800 }); return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`; };
const NEW_SERVICE = signJwt("service_role");

function makeRealtimeKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = randomUUID();
  return {
    privateJwk: JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig", key_ops: ["sign", "verify"] }),
    publicJwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig", key_ops: ["verify"] } as Record<string, unknown>,
  };
}
const RT = makeRealtimeKey();

const timings: Array<{ step: string; ms: number }> = [];
async function step<T>(name: string, fn: () => T | Promise<T>): Promise<T> { const t0 = performance.now(); const r = await fn(); timings.push({ step: name, ms: Math.round(performance.now() - t0) }); return r; }

let worker: { url: string; stop(): void } | null = null, cred: { url: string; stop(): void } | null = null;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const post = (p: string, body: unknown, token?: string) => fetch(worker!.url + p, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: worker!.url, ...(token ? { cookie: `__Host-session=${token}` } : {}) }, body: JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 舊專案(測試用的主堆疊)裡的東西:演練之後必須在新專案裡全部無效
let oldRoom = "", oldToken = "", oldRealtimeJwt = "";
const mainPost = (p: string, body: unknown, cookie?: string) => fetch(`${process.env.S1_BASE_URL}${p}`, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: process.env.S1_BASE_URL!, ...(cookie ? { cookie: `__Host-session=${cookie}` } : {}) }, body: JSON.stringify(body) });

beforeAll(async () => {
  mainSql("truncate rooms cascade");
  const c = await mainPost("/api/v1/rooms", { themeId: "demo-castle", nickname: "OldAlice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  oldToken = cookieOf(c); oldRoom = (await c.json()).data.roomCode;
  const t = await mainPost("/api/v1/realtime-token", {}, oldToken);
  oldRealtimeJwt = (await t.json()).data.token;
}, 60000);

afterAll(() => {
  worker?.stop(); cred?.stop();
  stack("stop-rest");
  mainSql(`drop database if exists ${DB} with (force)`);
  writeFileSync("/tmp/escape-room-dr-drill.json", JSON.stringify({ timings, totalMs: timings.reduce((n, t) => n + t.ms, 0) }, null, 2));
});

describe("災難復原演練:從 git 重建一個全新的專案", () => {
  it("1 建立專案並推送遷移(等同 supabase db push):所有遷移套用成功,沒有任何一個失敗", async () => {
    const r = await step("1 建立資料庫並套用所有遷移", () => stack("start"));
    expect(r.status, r.stderr).toBe(0);
    const tables = Number(drillSql("select count(*) from information_schema.tables where table_schema = 'public'"));
    expect(tables).toBeGreaterThanOrEqual(12);
    // 重建是「等價」的:資料表、欄位、函式、政策、索引的結構指紋與舊專案(同一套遷移)完全相同。
    // (stack.sh 在某個遷移失敗時不一定回傳非 0,所以不能只看結束碼。)
    const FP = "select md5(string_agg(x, '|' order by x)) from (" +
      "select 'col ' || table_name || '.' || column_name || ':' || data_type || ':' || coalesce(column_default, '') || ':' || is_nullable as x from information_schema.columns where table_schema = 'public' " +
      "union all select 'fn ' || p.oid::regprocedure::text || ':' || coalesce(p.proacl::text, '') from pg_proc p where p.pronamespace = 'public'::regnamespace " +
      "union all select 'pol ' || schemaname || '.' || tablename || '.' || policyname || ':' || cmd || ':' || roles::text from pg_policies where schemaname in ('public', 'realtime') " +
      "union all select 'idx ' || indexname || ':' || indexdef from pg_indexes where schemaname = 'public' " +
      "union all select 'rls ' || c.relname || ':' || c.relrowsecurity from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r') s";
    expect(drillSql(FP)).toBe(mainSql(FP).out);
    expect(drillSql(FP).length).toBe(32);
    // 新專案是空的:沒有任何舊專案的資料
    expect(drillSql("select count(*) from rooms")).toBe("0");
    expect(drillSql("select count(*) from players")).toBe("0");
    expect(drillSql("select count(*) from sessions")).toBe("0");
  }, 180000);

  it("2 同步設定(與正式部署相同的腳本):資料庫的設定等於 git 的 config/limits.json", async () => {
    const r = await step("2 同步設定", () => spawnSync("node", [path.join(ROOT, "scripts/config/sync.mjs")], { env: { ...process.env, REST_URL, CI_IMPORT_KEY: NEW_SERVICE }, encoding: "utf8" }));
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const limits = JSON.parse(readFileSync(path.join(ROOT, "config/limits.json"), "utf8")).limits as Record<string, { value: number }>;
    expect(Number(drillSql("select count(*) from app_config"))).toBe(Object.keys(limits).length);
    expect(drillSql("select value from app_config where name = 'max_active_rooms'")).toBe(String(limits.max_active_rooms.value));
    // 再跑一次:沒有差異(冪等)
    const again = spawnSync("node", [path.join(ROOT, "scripts/config/sync.mjs")], { env: { ...process.env, REST_URL, CI_IMPORT_KEY: NEW_SERVICE }, encoding: "utf8" });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("git 與資料庫沒有差異");
  }, 60000);

  it("3 匯入題庫(與正式部署相同的腳本):主題與題目都進來了", async () => {
    const packs = mkdtempSync(path.join(tmpdir(), "drill-packs-"));
    for (const p of ["demo-castle", "demo-sequence"]) cpSync(path.join(ROOT, "content/packs", p), path.join(packs, p), { recursive: true });
    const r = await step("3 匯入題庫", () => spawnSync("node", [path.join(ROOT, "scripts/content/import.mjs"), "--packs", packs], { env: { ...process.env, REST_URL, CI_IMPORT_KEY: NEW_SERVICE }, encoding: "utf8" }));
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(drillSql("select count(*) from themes")).toBe("2");
    expect(Number(drillSql("select count(*) from puzzle_versions"))).toBeGreaterThanOrEqual(8);
  }, 60000);

  it("4 重設執行期密鑰並啟動服務:Credential Service 與 Worker 用全新的 pepper、IP 雜湊密鑰、Realtime 金鑰、service key;Worker 沒有測試路由、限流開啟(像正式環境)", async () => {
    cred = await step("4a 啟動 Edge Function(Credential Service)", () => startExtraCredential(CRED_PORT, { REST_URL, PIN_PEPPER, SUPABASE_SECRET_KEYS: JSON.stringify({ worker: NEW_SERVICE }) }));
    worker = await step("4b 啟動 Worker", () => startExtraWorker(WORKER_PORT, [
      "--var", `REST_URL:${REST_URL}`, "--var", `SECRET_KEY:${NEW_SERVICE}`, "--var", `CREDENTIAL_URL:${cred!.url}`,
      "--var", `REALTIME_JWT_PRIVATE_JWK:${RT.privateJwk}`, "--var", "SUPABASE_PUBLISHABLE_KEY:sb_publishable_drill_key", "--var", `IP_HASH_SECRET:${IP_HASH_SECRET}`,
      "--var", "ENABLE_TEST_ROUTES:__UNSET__", "--var", "DISABLE_RATE_LIMIT:__UNSET__",
    ]));
    expect((await fetch(worker.url + "/api/health")).status).toBe(200);
    // 像正式環境:測試專用的路由沒有開放(ENABLE_TEST_ROUTES 沒有設定)
    // (未知的路徑一律是固定的 400,所以證明「沒開放」的方式是:用「合法的」請求打測試路由,回應與一個根本不存在的路徑完全相同。
    //  用不合法的本文打會得到同樣的 400,什麼也證明不了。)
    const unknownPost = await post("/api/v1/definitely-not-a-route", { text: "x" });
    expect(unknownPost.status).toBe(400);
    const unknownPostBody = await unknownPost.text();
    const echo = await post("/api/v1/_test/echo", { text: "合法的本文" });
    expect({ status: echo.status, body: await echo.text() }, "/_test/echo 不該存在").toEqual({ status: 400, body: unknownPostBody });
    const get = (p: string) => fetch(worker!.url + p, { headers: { origin: worker!.url, "x-escape-room-client": "web" } });
    const unknownGet = await get("/api/v1/definitely-not-a-route");
    const unknownGetBody = await unknownGet.text();
    for (const p of ["/api/v1/_test/counter", "/api/v1/_test/config"]) {
      const r = await get(p);
      expect({ p, status: r.status, body: await r.text() }, `${p} 不該存在`).toEqual({ p, status: unknownGet.status, body: unknownGetBody });
    }
  }, 180000);

  it("5 冒煙測試(與正式部署相同的腳本)通過", async () => {
    const r = await step("5 冒煙測試", () => spawnSync("node", [path.join(ROOT, "scripts/ci/smoke.mjs"), worker!.url], { env: { ...process.env, SMOKE_RETRY_MS: "500", SMOKE_ATTEMPTS: "6" }, encoding: "utf8" }));
    expect(r.status, r.stderr + r.stdout).toBe(0);
  }, 60000);

  it("6 完整的遊戲流程在新專案上運作:建房、加入、續用、聊天、同步、答題到破關、回顧、Realtime token、登出", async () => {
    const t0 = performance.now();
    const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
    expect(c.status, await c.clone().text()).toBe(200);
    const code = (await c.json()).data.roomCode as string; const alice = cookieOf(c);
    const j = await post("/api/v1/rooms/join", { roomCode: code, nickname: "Bob", pin: "73917391" });
    expect(j.status, await j.clone().text()).toBe(200); const bob = cookieOf(j);
    for (const [name, run] of [
      ["resume", () => post("/api/v1/session/resume", {}, alice)],
      ["chat", () => post("/api/v1/chat", { roomCode: code, content: "重建後的第一則訊息" }, alice)],
      ["sync", () => post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, bob)],
    ] as Array<[string, () => Promise<Response>]>) { const r = await run(); expect(r.status, `${name} ${await r.clone().text()}`).toBe(200); }
    for (const [i, a] of ["12", "5", "5"].entries()) {
      await sleep(2200);
      const r = await post("/api/v1/answer", { roomCode: code, progress: i + 1, answer: a }, i % 2 ? bob : alice);
      expect((await r.json()).data.result, `第 ${i + 1} 關`).toBe("correct");
    }
    expect(drillSql(`select count(*) from room_stages where room_code = '${code}'`)).toBe("3");
    expect((await post("/api/v1/stage-review", { roomCode: code, stage: 1 }, bob)).status).toBe(200);
    const rt = await post("/api/v1/realtime-token", {}, alice);
    expect(rt.status).toBe(200);
    const newJwt = (await rt.json()).data.token as string;
    expect((await post("/api/v1/session/logout", {}, bob)).status).toBe(200);
    timings.push({ step: "6 完整遊戲流程(含等待答題間隔 6.6 秒)", ms: Math.round(performance.now() - t0) });
    // 新 token 用「新的公鑰」驗證通過
    const [h, p, s] = newJwt.split("."); const key = createPublicKey({ key: RT.publicJwk as never, format: "jwk" });
    expect(cryptoVerify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(h, "base64url").toString()).kid).toBe(RT.publicJwk.kid);
  }, 120000);
});

describe("新舊專案完全獨立:舊的一切在新專案裡都無效(玩家資料是暫時性的,重建後玩家重新加入)", () => {
  it("舊專案的房間不存在於新專案;舊的 session cookie 被拒絕", async () => {
    expect(drillSql(`select count(*) from rooms where room_code = '${oldRoom}'`)).toBe("0");
    const r = await post("/api/v1/session/resume", {}, oldToken);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ ok: false, error: { code: "INVALID_TOKEN" } });
    const j = await post("/api/v1/rooms/join", { roomCode: oldRoom, nickname: "OldAlice", pin: "004200" });
    expect(j.status).toBeGreaterThanOrEqual(400);
  });

  it("舊的 Realtime token(舊金鑰簽的)用新的公鑰驗證失敗;kid 也不同", () => {
    const [h, p, s] = oldRealtimeJwt.split(".");
    const key = createPublicKey({ key: RT.publicJwk as never, format: "jwk" });
    expect(cryptoVerify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(false);
    expect(JSON.parse(Buffer.from(h, "base64url").toString()).kid).not.toBe(RT.publicJwk.kid);
  });

  it("舊的 service key(舊 JWT 密鑰簽的)打新專案的資料庫被拒絕;新的 service key 可以", async () => {
    const old = await fetch(`${REST_URL}/rpc/health_ping`, { method: "POST", headers: { apikey: oldServiceJwt(), authorization: `Bearer ${oldServiceJwt()}`, "content-type": "application/json" }, body: "{}" });
    expect(old.status).toBe(401);
    const ok = await fetch(`${REST_URL}/rpc/health_ping`, { method: "POST", headers: { apikey: NEW_SERVICE, authorization: `Bearer ${NEW_SERVICE}`, "content-type": "application/json" }, body: "{}" });
    expect(ok.status).toBe(200);
  });

  it("PIN pepper 已更換:把舊專案存的鹽與 PIN 雜湊「原封不動」複製到新專案,用同一個 PIN 登入 → 新專案拒絕;同樣的資料在舊專案可以登入(對照組)", async () => {
    const row = mainSql("select pin_salt || '|' || pin_hash || '|' || pin_params from players where nickname = 'OldAlice' limit 1").out.split("|");
    expect(row.length).toBe(3);
    // 對照組:同一個 PIN、同一份雜湊資料,在舊專案(舊 pepper)驗證成功
    const okOld = await mainPost("/api/v1/rooms/join", { roomCode: oldRoom, nickname: "OldAlice", pin: "004200" });
    expect(okOld.status, await okOld.clone().text()).toBe(200);
    oldToken = cookieOf(okOld); // 重新加入會取代舊的 session(既定行為);之後驗證「舊專案仍可用」要用新的 cookie
    drillSql(`insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at) values ('ABCD2345', 'demo-castle', array[gen_random_uuid()], now(), now())`);
    drillSql(`insert into players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params, created_at) values ('ABCD2345', 'OldAlice', 'oldalice', '${row[0]}', '${row[1]}', '${row[2]}', now())`);
    const bad = await post("/api/v1/rooms/join", { roomCode: "ABCD2345", nickname: "OldAlice", pin: "004200" });
    expect(bad.status, "新 pepper 驗證不了舊 pepper 產生的雜湊").toBe(401);
    expect(await bad.json()).toEqual({ ok: false, error: { code: "BAD_CREDENTIALS" } });
    // 新專案的資料庫裡沒有新舊任何一個 pepper
    const dump = stack("dump").stdout;
    expect(dump).not.toContain(PIN_PEPPER);
    expect(dump).not.toContain("local-test-pin-pepper");
  });

  it("舊專案(主堆疊)完全沒有被影響:房間還在、玩家還能續用", async () => {
    expect(mainSql(`select count(*) from rooms where room_code = '${oldRoom}'`).out).toBe("1");
    expect((await mainPost("/api/v1/session/resume", {}, oldToken)).status).toBe(200);
  });

  it("演練總耗時(本機,不含雲端的建立專案、設定密鑰、DNS 等手動步驟)記錄下來,供手冊參考", () => {
    const total = timings.reduce((n, t) => n + t.ms, 0);
    expect(timings.length).toBeGreaterThanOrEqual(6);
    expect(total, "本機重建不應超過 3 分鐘").toBeLessThan(180_000);
  });
});
