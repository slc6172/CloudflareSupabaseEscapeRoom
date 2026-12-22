// Cloudflare GraphQL Analytics API:查 Worker 前一日的真實請求數(第 23 張後續,D73)。
// 與部署共用同一個 CLOUDFLARE_API_TOKEN(需有 Account → Account Analytics → Read)與 CLOUDFLARE_ACCOUNT_ID。
// - 沒有設定(兩個變數都沒有或都是空字串)→ 回傳 null,呼叫者完全不查。
// - 設定不完整、格式不對、查詢失敗 → 拋出「安全」的錯誤(不含 token、不轉貼伺服端的 HTML),呼叫者退回資料庫估計並開 Issue。
// - 查詢形狀依官方文件(Querying Workers Metrics with GraphQL):POST {API}/graphql,workersInvocationsAdaptive 以 scriptName 與
//   datetime_geq / datetime_leq 篩選,取 sum { requests };值直接放進查詢文字,所以每個值都先嚴格驗證格式。
import { readFileSync } from "node:fs";

/** Worker 免費方案每日請求上限(SPEC §15 的平台事實)。 */
export const WORKER_FREE_LIMIT = 100000;

/** 取自 wrangler.jsonc 的 Worker 名稱(第一個 "name")。 */
export function workerName() {
  const text = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
  const m = text.match(/"name"\s*:\s*"([^"]+)"/);
  if (!m) throw new Error("wrangler.jsonc 找不到 Worker 名稱");
  return m[1];
}

/** 讀設定。回傳 null = 沒有設定;格式不對或不完整就拋出。 */
export function cfConfig(env = process.env) {
  const token = env.CLOUDFLARE_API_TOKEN ?? "";
  const account = env.CLOUDFLARE_ACCOUNT_ID ?? "";
  if (!token && !account) return null;
  if (!token || !account) throw new Error("設定不完整:CLOUDFLARE_API_TOKEN 與 CLOUDFLARE_ACCOUNT_ID 要一起設定");
  if (!/^[0-9a-f]{32}$/i.test(account)) throw new Error("CLOUDFLARE_ACCOUNT_ID 格式不正確(應為 32 位十六進位)");
  // WORKER_NAME 覆寫(prod 的 Worker 名稱與 wrangler.jsonc 頂層的 staging 不同,第 27 張);沒有就用 wrangler.jsonc 的名稱。
  const script = (env.WORKER_NAME ?? "").trim() || workerName();
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(script)) throw new Error("Worker 名稱格式不正確");
  return { token, account, script, apiUrl: (env.CLOUDFLARE_API_URL || "https://api.cloudflare.com/client/v4").replace(/\/+$/, "") };
}

/** 前一日(day = YYYY-MM-DD,UTC)Worker 的請求總數。 */
export async function fetchWorkerRequests(cfg, day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("日期格式不正確");
  const query = `query { viewer { accounts(filter: {accountTag: "${cfg.account}"}) { workersInvocationsAdaptive(limit: 100, filter: {scriptName: "${cfg.script}", datetime_geq: "${day}T00:00:00Z", datetime_leq: "${day}T23:59:59Z"}) { sum { requests } } } } }`;
  let res;
  try {
    res = await fetch(`${cfg.apiUrl}/graphql`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json", accept: "application/json", "user-agent": "escape-room-ci" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(30000),
    });
  } catch { throw new Error("無法連線 Cloudflare API"); }
  if (!res.ok) throw new Error(`Cloudflare API 回應 HTTP ${res.status}`);
  let json;
  try { json = await res.json(); } catch { throw new Error("Cloudflare API 的回應不是 JSON"); }
  if (Array.isArray(json?.errors) && json.errors.length > 0) {
    const msg = String(json.errors[0]?.message ?? "").replace(/[\r\n<>]/g, " ").slice(0, 120);
    throw new Error(`Cloudflare GraphQL 回報錯誤:${msg}`);
  }
  const accounts = json?.data?.viewer?.accounts;
  if (!Array.isArray(accounts)) throw new Error("Cloudflare API 的回應形狀不正確");
  if (accounts.length === 0) throw new Error("查不到這個帳號(CLOUDFLARE_ACCOUNT_ID 可能填錯,或 token 沒有這個帳號的權限)");
  const rows = accounts[0]?.workersInvocationsAdaptive;
  if (!Array.isArray(rows)) throw new Error("Cloudflare API 的回應形狀不正確");
  return rows.reduce((n, r) => n + (Number(r?.sum?.requests) || 0), 0);
}
