// 開 GitHub Issue 的共用函式(第 23 張,SPEC §17;用量告警、保活失敗、部署失敗、彙總失敗全部走這一條通道)。
// - 去重:同一個標題只要還有一張「開啟中」的 Issue 就不再開(同一天重跑、同一個提交重跑不會洗版)。
// - 查詢失敗就不開(不知道有沒有重複時不盲目開),任何 GitHub 失敗都拋出錯誤,由呼叫者以退出碼 1 表示。
// - 錯誤訊息不含 token;Issue 內容由呼叫者組成,只能放計數與連結(隱私)。
export const LABEL = "escape-room-alert";

/** 從環境變數取出 GitHub 設定;缺少時拋出指出名稱的錯誤。 */
export function githubConfig(env = process.env) {
  for (const name of ["GITHUB_TOKEN", "GITHUB_REPOSITORY"]) if (!env[name]) throw new Error(`缺少環境變數 ${name}`);
  return {
    token: env.GITHUB_TOKEN,
    repo: env.GITHUB_REPOSITORY,
    apiUrl: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""),
    envName: env.ENV_NAME || "staging",
  };
}

/** 該次 Actions 執行的網址;沒有 GITHUB_RUN_ID 就回傳 null。 */
export function runUrl(env = process.env) {
  if (!env.GITHUB_RUN_ID || !env.GITHUB_REPOSITORY) return null;
  return `${(env.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "")}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
}

async function gh(cfg, method, pathAndQuery, body) {
  let res;
  try {
    res = await fetch(`${cfg.apiUrl}${pathAndQuery}`, {
      method,
      headers: {
        authorization: `Bearer ${cfg.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "escape-room-ci",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) { throw new Error(`無法連線 GitHub API(${e.cause?.code ?? e.message})`); }
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub API 失敗:${method} ${pathAndQuery.split("?")[0]} → HTTP ${res.status} ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return null; }
}

/** 開一張 Issue(同標題已有開啟中的就不開)。回傳 { created, url? }。 */
export async function openIssueOnce(cfg, { title, body }) {
  const open = await gh(cfg, "GET", `/repos/${cfg.repo}/issues?state=open&labels=${LABEL}&per_page=100`);
  if (Array.isArray(open) && open.some((i) => i.title === title)) return { created: false };
  const made = await gh(cfg, "POST", `/repos/${cfg.repo}/issues`, { title, body, labels: [LABEL] });
  return { created: true, url: made?.html_url };
}
