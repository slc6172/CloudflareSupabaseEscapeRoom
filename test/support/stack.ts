import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const run = (arg: string) => execFileSync("bash", [path.join(ROOT, "scripts/stack.sh"), arg], { stdio: "ignore" });
export const stopRest = () => run("stop-rest");
export const startRest = () => run("start-rest");
export const baseUrl = () => process.env.S1_BASE_URL!;
export const restUrl = () => process.env.S1_REST_URL!;
export const anonJwt = () => process.env.S1_ANON_JWT!;
export const workerLog = () => process.env.S1_WORKER_LOG!;

/** 以符合 CSRF 規則的瀏覽器式請求呼叫 POST 端點;可覆寫任何標頭來測試拒絕情境。 */
export async function post(path: string, body: unknown, headers: Record<string, string | null> = {}, raw?: string) {
  const base = baseUrl();
  const h: Record<string, string> = {
    "content-type": "application/json",
    "x-escape-room-client": "web",
    origin: base,
    "sec-fetch-site": "same-origin",
  };
  for (const [k, v] of Object.entries(headers)) { if (v === null) delete h[k]; else h[k] = v; }
  return fetch(`${base}${path}`, { method: "POST", headers: h, body: raw ?? JSON.stringify(body) });
}

export const serviceJwt = () => process.env.S1_SERVICE_JWT!;

/** 以資料庫擁有者身分執行 SQL(模擬儀表板 SQL Editor)。失敗時 status 不為 0。 */
export function sql(query: string) {
  const r = spawnSync("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", query], { encoding: "utf8" });
  return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** 以 service_role 呼叫資料庫 RPC(PostgREST 公開介面)。 */
export async function rpc(name: string, body: unknown = {}) {
  const res = await fetch(`${restUrl()}/rpc/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: serviceJwt(), authorization: `Bearer ${serviceJwt()}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}

/** 結束整個行程群組(npx 會再啟動子行程,只殺 npx 會讓真正的服務繼續佔著埠)。 */
export function killTree(proc: ChildProcess): void {
  if (proc.pid === undefined) return;
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* 已結束 */ }
}

/**
 * 啟動額外的 wrangler dev(用於需要不同設定的測試)。
 * extraVars 是 ["--var", "K:V", ...];同名會覆寫預設值,值為 __UNSET__ 表示移除該變數。
 */
export async function startExtraWorker(port: number, extraVars: string[] = [], extraArgs: string[] = []): Promise<{ url: string; stop: () => void }> {
  const vars: Record<string, string> = {
    REST_URL: restUrl(), SECRET_KEY: serviceJwt(), ENABLE_TEST_ROUTES: "1", DISABLE_RATE_LIMIT: "1",
    CREDENTIAL_URL: process.env.S1_CRED_URL!, TURNSTILE_SECRET_KEY: "local-turnstile-secret-for-tests",
    TURNSTILE_VERIFY_URL: `${process.env.S1_TURNSTILE_CTRL}/siteverify`,
  };
  for (let i = 0; i < extraVars.length; i += 2) {
    const [k, ...rest] = extraVars[i + 1].split(":");
    const v = rest.join(":");
    if (v === "__UNSET__") delete vars[k]; else vars[k] = v;
  }
  const args = ["wrangler", "dev", "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", String(port + 1000), ...extraArgs];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const proc: ChildProcess = spawn("npx", args, { cwd: ROOT, stdio: "ignore", detached: true, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try { await fetch(url + "/"); return { url, stop: () => killTree(proc) }; } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  killTree(proc);
  throw new Error("額外的 Worker 沒有啟動");
}

export const turnstileCalls = async (): Promise<Array<Record<string, string>>> =>
  (await (await fetch(`${process.env.S1_TURNSTILE_CTRL}/__calls`)).json()) as Array<Record<string, string>>;
export const resetTurnstile = async () => { await fetch(`${process.env.S1_TURNSTILE_CTRL}/__reset`); };

/** 整個測試資料庫的資料內容(純文字),用來證明某個值(PIN、pepper)沒有被儲存在任何地方。 */
export function dumpData(): string {
  const r = spawnSync("bash", [path.join(ROOT, "scripts/stack.sh"), "dump"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error("pg_dump 失敗:" + r.stderr);
  return r.stdout;
}

/** 啟動額外的 Credential Service(用於測試缺少 pepper 等設定)。 */
export async function startExtraCredential(port: number, env: Record<string, string | undefined>): Promise<{ url: string; stop: () => void }> {
  const proc: ChildProcess = spawn("npx", ["deno", "run", "--allow-net", "--allow-env", "--allow-read", path.join(ROOT, "test/support/credential-server.ts")], {
    cwd: ROOT, stdio: "ignore", detached: true,
    env: { ...process.env, PORT: String(port), REST_URL: restUrl(), SUPABASE_SECRET_KEYS: JSON.stringify({ worker: serviceJwt() }), ...env } as NodeJS.ProcessEnv,
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try { await fetch(url + "/"); return { url, stop: () => killTree(proc) }; } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  killTree(proc);
  throw new Error("額外的 Credential Service 沒有啟動");
}

/** 所有 public 資料表的列數總和(證明攻擊沒有改動任何資料)。`except`:排除的資料表(例如本來就會記錄被拒絕請求的 security_events)。 */
export function rowCount(except: string[] = []): string {
  const skip = except.map((x) => `'${x.replace(/'/g, "''")}'`).join(",") || "''";
  const r = sql(`select sum((xpath('/row/c/text()', query_to_xml('select count(*) as c from ' || c.oid::regclass, false, true, '')))[1]::text::bigint) from pg_class c where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace and c.relname not in (${skip})`);
  if (r.status !== 0) throw new Error(r.err);
  return r.out;
}
