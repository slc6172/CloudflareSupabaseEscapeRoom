#!/usr/bin/env node
// 用法:REST_URL=... CI_IMPORT_KEY=... GITHUB_TOKEN=... GITHUB_REPOSITORY=... [HEALTH_URL=...] [ENV_NAME=staging] node scripts/ci/daily-summary.mjs
// 每日彙總與告警(第 23 張,SPEC §17、AC-NEW-08):
//   1. 以 secret key 呼叫受保護的 daily_summary RPC,印出「前一個 UTC 日曆日」的統計(也寫進 GITHUB_STEP_SUMMARY)。
//   2. 有 alerts(用量超過門檻、額滿拒絕)就開一張 GitHub Issue(同標題去重)。
//   3. 有 HEALTH_URL 就檢查健康端點(它會真的碰資料庫);失敗就開「保活失敗」Issue(D65)。
//   4. 彙總本身失敗(資料庫連不上)也開 Issue,並以退出碼 1 結束。
//   5. 有 CLOUDFLARE_API_TOKEN 與 CLOUDFLARE_ACCOUNT_ID 就查 Cloudflare 真實的 Worker 請求數(D73);取不到就退回資料庫估計並開 Issue。
//   6. TEST_ISSUE=true(手動觸發的選項)時開一張測試 Issue,確認告警通道正常(D66)。
// 輸出與 Issue 內容只有計數、位元組數與連結:不含房間代碼、暱稱、IP 雜湊、PIN、session、聊天內容、金鑰(RPC 本來就不回傳這些)。
// 退出碼:0 = 彙總完成(告警已送出也是 0);1 = 用法錯誤、彙總失敗,或 GitHub 開 Issue 失敗(不悄悄吞掉)。
import { appendFileSync } from "node:fs";
import { callRpc } from "../content/rest.mjs";
import { githubConfig, openIssueOnce, runUrl } from "./github-issue.mjs";
import { cfConfig, fetchWorkerRequests, WORKER_FREE_LIMIT } from "./cf-analytics.mjs";

const fail = (m) => { console.error(m); process.exit(1); };
for (const name of ["REST_URL", "CI_IMPORT_KEY"]) if (!process.env[name]) fail(`缺少環境變數 ${name}`);
let cfg;
try { cfg = githubConfig(); } catch (e) { fail(e.message); }
const restUrl = process.env.REST_URL.replace(/\/+$/, "");
const now = process.env.SUMMARY_NOW ? new Date(process.env.SUMMARY_NOW) : new Date();
if (Number.isNaN(now.getTime())) fail("SUMMARY_NOW 不是有效的時間");
const today = now.toISOString().slice(0, 10);
const prefix = `[逃脫房間 ${cfg.envName}]`;
const run = runUrl();
const runLine = run ? `\n- 該次排程執行:${run}` : "";
let exitCode = 0;

async function issue(title, body) {
  try {
    const r = await openIssueOnce(cfg, { title, body });
    console.log(r.created ? `已開 Issue:${r.url}` : `已有同標題的開啟中 Issue,不重複開:${title}`);
  } catch (e) { console.error(e.message); exitCode = 1; }
}

const NAMES = {
  capacity_rejections: "額滿拒絕建房(次)",
  worker_requests: "Worker 請求(資料庫估計,次/日,下限)",
  worker_requests_actual: "Worker 請求(Cloudflare 實際,次/日)",
  realtime_messages: "Realtime 訊息估計(則/月累計)",
  db_size: "資料庫容量",
  storage_size: "Storage 容量",
};
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const fmt = (key, n) => (key === "db_size" || key === "storage_size" ? mb(n) : String(n));

function summaryMarkdown(s, real) {
  const lines = [
    `## 每日彙總 ${s.day}(${cfg.envName})`, "",
    "### 安全事件(次)", "", "| 類型 | 次數 |", "|---|---|",
    ...Object.entries(s.events).map(([k, v]) => `| ${k} | ${v} |`), "",
    "### 活動", "",
    `- 建房 ${s.rooms.created} 間(目前共 ${s.rooms.total} 間)`,
    `- 加入玩家 ${s.players_joined} 人、聊天 ${s.chat_events} 則`, "",
    "### 用量(Worker 請求有平台回報的真實值時以它為準;其餘是資料庫估計,Realtime 沒有同時連線峰值)", "",
    ...(real.state === "ok"
      ? [`- Worker 請求:Cloudflare 實際 ${real.n} 次/日(資料庫估計(下限)${s.worker_requests_est} 次/日)`]
      : [`- Worker 請求:資料庫估計(下限)${s.worker_requests_est} 次/日` + (real.state === "error" ? `;Cloudflare 真實請求數取得失敗(${real.why})` : "")]),
    `- Realtime 訊息估計:${s.realtime_messages_est} 則(當月累計)`,
    `- 資料庫容量:${mb(s.db_bytes)};Storage 容量:${mb(s.storage_bytes)}`,
    `- 告警門檻:免費上限的 ${s.threshold_percent}%`, "",
    s.alerts.length ? `**告警 ${s.alerts.length} 項:${s.alerts.map((a) => a.key).join("、")}**` : "沒有告警。",
  ];
  return lines.join("\n");
}

function alertBody(s) {
  return [
    `${s.day} 的每日彙總有 ${s.alerts.length} 項告警(門檻:免費上限的 ${s.threshold_percent}%)。`, "",
    "| 項目 | 代碼 | 數值 | 免費上限 |", "|---|---|---|---|",
    ...s.alerts.map((a) => `| ${NAMES[a.key] ?? a.key} | ${a.key} | ${fmt(a.key, a.value)} | ${a.limit === null || a.limit === undefined ? "—" : fmt(a.key, a.limit)} |`),
    "", "數值是依資料庫紀錄的估計(見每日彙總輸出);這不是即時告警,最長有一天的延遲。" + runLine,
  ].join("\n");
}

/** 查 Cloudflare 真實的 Worker 請求數。state:off(沒設定)、ok、error(帶安全的原因)。 */
async function realRequests(day) {
  let cfg;
  try { cfg = cfConfig(); } catch (e) { return { state: "error", why: e.message }; }
  if (!cfg) return { state: "off" };
  try { return { state: "ok", n: await fetchWorkerRequests(cfg, day) }; } catch (e) { return { state: "error", why: e.message }; }
}

// 1 + 2:彙總與用量告警
let summary = null;
try {
  summary = await callRpc(restUrl, process.env.CI_IMPORT_KEY, "daily_summary", process.env.SUMMARY_NOW ? { p_now: now.toISOString() } : {});
} catch (e) {
  console.error(e.message);
  exitCode = 1;
  await issue(`${prefix} 每日彙總失敗 ${today}`, `每日彙總無法取得資料庫的統計(資料庫呼叫失敗)。詳細錯誤請看該次執行的日誌。${runLine}`);
}
if (summary) {
  // Cloudflare 真實的 Worker 請求數(D73):沒設定就完全不查;失敗就退回資料庫估計,並開同一張(固定標題、去重)Issue。
  const real = await realRequests(summary.day);
  if (real.state === "ok") {
    // 有真實數字就以它為準,資料庫的估計(下限)告警讓位,避免同一件事兩種告警。
    summary.alerts = summary.alerts.filter((a) => a.key !== "worker_requests");
    if (real.n * 100 > WORKER_FREE_LIMIT * summary.threshold_percent)
      summary.alerts.push({ key: "worker_requests_actual", value: real.n, limit: WORKER_FREE_LIMIT, percent: summary.threshold_percent });
  }
  const md = summaryMarkdown(summary, real);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  if (summary.alerts.length) await issue(`${prefix} 用量告警 ${summary.day}`, alertBody(summary));
  if (real.state === "error")
    await issue(`${prefix} 無法取得 Cloudflare 真實請求數`,
      `每日彙總查不到 Cloudflare 的真實 Worker 請求數,已退回資料庫的估計(下限)。原因:${real.why}。\n\n請確認 GitHub 的 Secret \`CLOUDFLARE_API_TOKEN\` 有「Account → Account Analytics → Read」權限,且 \`CLOUDFLARE_ACCOUNT_ID\` 正確。修好後關閉這張 Issue。${runLine}`);
}

// 手動測試(D66):workflow_dispatch 的 test_issue 選項。不論有沒有告警,都走同一條通道開一張標明「測試」的 Issue,
// 讓擁有者確認 Issues 功能、權限與 email 通知都正常(Issue 內容只有說明文字)。
if (process.env.TEST_ISSUE === "true" || process.env.TEST_ISSUE === "1") {
  await issue(`${prefix} 測試告警 ${today}`,
    `這是手動觸發 daily-summary 時勾選「test_issue」開出的測試 Issue,代表告警通道(Issues 功能、權限、通知)運作正常。確認後可以直接關閉。${runLine}`);
}

// 3:保活(健康檢查)
if (process.env.HEALTH_URL) {
  let ok = false, why = "";
  try {
    const res = await fetch(process.env.HEALTH_URL, { signal: AbortSignal.timeout(15000) });
    const body = await res.json().catch(() => null);
    ok = res.status === 200 && body?.ok === true;
    if (!ok) why = `HTTP ${res.status}${body?.ok === true ? "" : ",回應不是 {ok:true}"}`;
  } catch (e) { why = `連不上(${e.cause?.code ?? e.name})`; }
  console.log(ok ? "健康檢查正常" : `健康檢查失敗:${why}`);
  if (!ok) await issue(`${prefix} 保活失敗(健康檢查)${today}`,
    `健康檢查端點沒有回報正常:${why}。這代表 Worker 或資料庫不可用;資料庫閒置太久會被暫停,請盡快處理。${runLine}`);
}

process.exit(exitCode);
