// S1 測試框架:啟動本機資料庫堆疊(Postgres + PostgREST)與 `wrangler dev`(Worker 在 workerd 內執行),
// 測試只透過公開 HTTP 介面與它們互動。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { openSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { REAL_PACKS, packsWithoutImages } from "./real-packs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKER_PORT = 8799;
const REST_PORT = 14330;
const JWT_SECRET = "local-test-jwt-secret-at-least-32-characters-long";

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}
export function signLocalJwt(role: string): string {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ role, iss: "local-test", exp: 4102444800 }));
  const sig = createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

let worker: ChildProcess | undefined;
let turnstile: http.Server | undefined;
const TURNSTILE_PORT = 8792;
export const LOCAL_TURNSTILE_SECRET = "local-turnstile-secret-for-tests";

/** 假的 Cloudflare Turnstile siteverify:token「valid-token」通過,「error-token」回 500,其餘失敗;另有控制介面。 */
function startFakeTurnstile(): Promise<void> {
  const calls: Array<Record<string, string>> = [];
  turnstile = http.createServer((req, res) => {
    if (req.url === "/__calls") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(calls)); return; }
    if (req.url === "/__reset") { calls.length = 0; res.end("ok"); return; }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      calls.push(form);
      if (form.response === "error-token") { res.statusCode = 500; res.end("boom"); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(form.secret === LOCAL_TURNSTILE_SECRET && form.response === "valid-token"
        ? { success: true, hostname: "localhost" } : { success: false, "error-codes": ["invalid-input-response"] }));
    });
  });
  return new Promise((resolve) => turnstile!.listen(TURNSTILE_PORT, "127.0.0.1", () => resolve()));
}
let credential: ChildProcess | undefined;
const CRED_PORT = 8790;
export const LOCAL_PEPPER = "local-test-pin-pepper-0123456789abcdef-0123456789";

async function waitFor(url: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  throw new Error(`等不到 ${url}`);
}

/** 測試用的 Realtime 簽章金鑰(ES256)。私鑰交給 Worker;公鑰讓測試驗證簽章。格式與 Supabase 儀表板的要求相同(kid 為 UUID、key_ops 正好兩項)。 */
function makeRealtimeKey(): { privateJwk: string; publicJwk: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = randomUUID();
  const priv = { ...privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig", key_ops: ["sign", "verify"] };
  const pub = { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig", key_ops: ["verify"] };
  return { privateJwk: JSON.stringify(priv), publicJwk: JSON.stringify(pub) };
}

export async function setup(): Promise<void> {
  execFileSync("bash", [path.join(ROOT, "scripts/stack.sh"), "reset"], { stdio: "inherit" });
  // 與 CI 相同的流程:遷移之後把 git 的設定同步進資料庫。
  execFileSync("node", [path.join(ROOT, "scripts/config/sync.mjs")], {
    stdio: "inherit", env: { ...process.env, REST_URL: `http://127.0.0.1:${REST_PORT}`, CI_IMPORT_KEY: signLocalJwt("service_role") },
  });
  // 匯入示範題庫並產生 themes.json(隨前端部署),與 CI 的順序相同。
  const contentEnv = { ...process.env, REST_URL: `http://127.0.0.1:${REST_PORT}`, CI_IMPORT_KEY: signLocalJwt("service_role") };
  execFileSync("node", [path.join(ROOT, "scripts/content/import.mjs"), "--packs", packsWithoutImages(REAL_PACKS)], { stdio: "inherit", env: contentEnv });
  execFileSync("node", [path.join(ROOT, "scripts/content/gen-themes.mjs")], { stdio: "inherit", env: contentEnv });
  execFileSync("npx", ["vite", "build", "web", "--outDir", "../dist", "--emptyOutDir", "--logLevel", "warn"], { cwd: ROOT, stdio: "inherit" });
  // Credential Service:以真實 Deno 執行(正式環境是 Supabase Edge Function)。
  const credLog = "/tmp/escape-room-credential.log";
  writeFileSync(credLog, "");
  const credFd = openSync(credLog, "a");
  credential = spawn("npx", ["deno", "run", "--allow-net", "--allow-env", "--allow-read", path.join(ROOT, "test/support/credential-server.ts")], {
    cwd: ROOT, stdio: ["ignore", credFd, credFd], detached: true,
    env: {
      ...process.env, PORT: String(CRED_PORT), REST_URL: `http://127.0.0.1:${REST_PORT}`,
      SUPABASE_SECRET_KEYS: JSON.stringify({ worker: signLocalJwt("service_role") }), PIN_PEPPER: LOCAL_PEPPER,
    },
  });
  await waitFor(`http://127.0.0.1:${CRED_PORT}/`, 60000);
  process.env.S1_CRED_URL = `http://127.0.0.1:${CRED_PORT}`;
  process.env.S1_CRED_LOG = credLog;

  await startFakeTurnstile();
  process.env.S1_TURNSTILE_CTRL = `http://127.0.0.1:${TURNSTILE_PORT}`;

  const realtimeKey = makeRealtimeKey();
  process.env.S1_REALTIME_PUBLIC_JWK = realtimeKey.publicJwk;
  process.env.S1_REALTIME_PRIVATE_JWK = realtimeKey.privateJwk; // 計量用的額外 Worker(第 26 張)需要同一把金鑰
  const logPath = "/tmp/escape-room-worker.log";
  writeFileSync(logPath, "");
  const logFd = openSync(logPath, "a");
  worker = spawn("npx", [
    "wrangler", "dev", "--port", String(WORKER_PORT), "--ip", "127.0.0.1",
    "--var", `REST_URL:http://127.0.0.1:${REST_PORT}`,
    "--var", `SECRET_KEY:${signLocalJwt("service_role")}`,
    "--var", "ENABLE_TEST_ROUTES:1",
    "--var", "DISABLE_RATE_LIMIT:1", // 大量建房的既有測試不能被 IP 煞車擋下;煞車本身另有測試(rate-brake.test.ts)用沒有這個變數的 Worker
    "--var", `REALTIME_JWT_PRIVATE_JWK:${realtimeKey.privateJwk}`,
    "--var", "SUPABASE_PUBLISHABLE_KEY:sb_publishable_local_test_key",
    "--var", `CREDENTIAL_URL:http://127.0.0.1:${CRED_PORT}`,
    "--var", `TURNSTILE_SECRET_KEY:${LOCAL_TURNSTILE_SECRET}`,
    "--var", `TURNSTILE_VERIFY_URL:http://127.0.0.1:${TURNSTILE_PORT}/siteverify`,
    "--var", "IP_HASH_SECRET:local-test-ip-hash-secret-0123456789abcdef",
    "--var", "CONFIG_CACHE_TTL_MS:1000", // 主測試 Worker 縮短快取以加速測試;預設 60 秒另有獨立測試
  ], { cwd: ROOT, stdio: ["ignore", logFd, logFd], detached: true, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  await waitFor(`http://127.0.0.1:${WORKER_PORT}/`, 60000);
  process.env.S1_WORKER_LOG = logPath;
  process.env.S1_BASE_URL = `http://127.0.0.1:${WORKER_PORT}`;
  process.env.S1_REST_URL = `http://127.0.0.1:${REST_PORT}`;
  process.env.S1_ANON_JWT = signLocalJwt("anon");
  process.env.S1_SERVICE_JWT = signLocalJwt("service_role");
}

export async function teardown(): Promise<void> {
  // 殺整個行程群組:npx 會啟動子行程,只殺 npx 會讓 wrangler / Deno 繼續佔著埠。
  turnstile?.close();
  for (const p of [worker, credential]) { if (p?.pid !== undefined) { try { process.kill(-p.pid, "SIGTERM"); } catch { /* 已結束 */ } } }
  execFileSync("bash", [path.join(ROOT, "scripts/stack.sh"), "stop"], { stdio: "inherit" });
}
