#!/usr/bin/env node
// 部署前檢查:部署憑證與變數都已設定。只輸出名稱,絕不輸出值。
// 用法:node scripts/ci/check-deploy-env.mjs [--target prod]
//   沒有 --target:staging(原本的行為)。
//   --target prod:prod 的部署憑證與變數(第 27 張)。工作流程把 GitHub 上的 PROD_ 開頭名稱對應到下面的內部名稱;
//   錯誤訊息一律說「要在 GitHub 上建立的名稱」(PROD_ 版本),不是內部名稱。prod 不可以指到 staging。
const args = process.argv.slice(2);
const ti = args.indexOf("--target");
const target = ti >= 0 ? args[ti + 1] : "staging";
if (target !== "staging" && target !== "prod") { console.error(`未知的 --target「${target ?? ""}」。可用:staging、prod`); process.exit(2); }

const blank = (n) => !process.env[n] || process.env[n].trim() === "";
const fail = (lines) => { for (const l of lines) console.error(l); process.exit(1); };
const CLI_HELP = [
  "SUPABASE_CLI_VERSION 必須是固定的 X.Y.Z 版本號(例如 3.0.0),不可以是 latest 或帶 v 的版本。",
  "查法:到 GitHub → Actions → 最近一次成功的部署 → deploy-staging → 展開「Print Supabase CLI version」步驟(新版部署流程會印出),",
  "或在本機執行 supabase --version;填入 GitHub 的 Settings → Secrets and variables → Actions → Variables。",
];

// 公開值的格式(staging 與 prod 共用)。SUPABASE_PUBLISHABLE_KEY 會以明文放進 Worker 變數、經 /api/v1/realtime-token 交給每位玩家的瀏覽器,
// 也會被展開進 wrangler deploy 的指令列,所以只接受 sb_publishable_ 加上安全字元:填成 sb_secret_(最常見的接錯)或含特殊字元一律中止。
const PUBLISHABLE_RE = /^sb_publishable_[A-Za-z0-9_-]+$/;
const SITE_KEY_RE = /^[0-3]x[0-9A-Za-z_-]+$/; // 0x 是真的網站金鑰;1x、2x、3x 是 Cloudflare 的官方測試金鑰(永遠通過 / 永遠失敗 / 互動)
const isTestSiteKey = (k) => /^[123]x/.test(k);

if (target === "staging") {
  const NAMES = [
    "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID",
    "SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_PASSWORD",
    "SUPABASE_PROJECT_REF", "STAGING_URL",
    "CI_IMPORT_KEY", "SUPABASE_CLI_VERSION",
  ];
  const missing = NAMES.filter(blank);
  if (missing.length > 0) fail([`部署所需的設定缺少:${missing.join(", ")}`, "請到 GitHub repo 的 Settings → Secrets and variables → Actions 設定(見 docs/runtime-secrets.md)。"]);
  // Supabase CLI 版本必須固定(不可用 latest):新版 CLI 的行為會改變(例如 db push 需要 --yes),
  // 版本漂移會讓部署在沒有任何程式變動的情況下突然壞掉。
  if (!/^\d+\.\d+\.\d+$/.test(process.env.SUPABASE_CLI_VERSION.trim())) fail(CLI_HELP);
  // 選用的公開值:沒設定就略過;有設定就必須格式正確(錯誤訊息只講名稱與原因,不印出值)。
  const badOptional = [];
  const opt = (n) => (blank(n) ? "" : process.env[n].trim());
  if (opt("SUPABASE_PUBLISHABLE_KEY") && !PUBLISHABLE_RE.test(opt("SUPABASE_PUBLISHABLE_KEY"))) {
    badOptional.push(opt("SUPABASE_PUBLISHABLE_KEY").startsWith("sb_secret_")
      ? "SUPABASE_PUBLISHABLE_KEY 填成了 secret key!這裡只能放 publishable key(sb_publishable_ 開頭,公開值);secret key 絕不可以放在這裡,否則會被送到每位玩家的瀏覽器。"
      : "SUPABASE_PUBLISHABLE_KEY 必須是 sb_publishable_ 開頭、只含英數字、底線與連字號的 publishable key。");
  }
  if (opt("TURNSTILE_SITE_KEY") && !SITE_KEY_RE.test(opt("TURNSTILE_SITE_KEY"))) {
    badOptional.push("TURNSTILE_SITE_KEY 必須是 Turnstile 的網站金鑰(0x 開頭;官方測試金鑰是 1x、2x、3x 開頭),不是 secret key。");
  }
  if (badOptional.length > 0) fail(["部署設定的格式有問題:", ...badOptional.map((b) => `- ${b}`)]);
  if (isTestSiteKey(opt("TURNSTILE_SITE_KEY"))) {
    // 不輸出金鑰本身。GitHub Actions 會把 ::warning:: 顯示成黃色的註解。
    console.log("::warning::Turnstile 使用的是測試金鑰:TURNSTILE_SITE_KEY 是 Cloudflare 的官方測試金鑰,人機驗證形同虛設(機器人可以大量建房,登入節流的彙總保護也會失效)。只適合第一次測試;對外開放前請換成真的 Turnstile 小工具(見 docs/deployment-manual.md 第 5.4 節)。");
  }
  console.log("部署憑證與變數都已設定");
} else {
  // [內部名稱(工作流程對應後的環境變數), GitHub 上要建立的名稱]
  const NAMES = [
    ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_TOKEN"], ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID"],
    ["SUPABASE_ACCESS_TOKEN", "SUPABASE_ACCESS_TOKEN"], ["SUPABASE_CLI_VERSION", "SUPABASE_CLI_VERSION"],
    ["SUPABASE_DB_PASSWORD", "PROD_SUPABASE_DB_PASSWORD"], ["SUPABASE_PROJECT_REF", "PROD_SUPABASE_PROJECT_REF"],
    ["CI_IMPORT_KEY", "PROD_CI_IMPORT_KEY"], ["PROD_URL", "PROD_URL"],
    // staging 的這兩項是選用的(沒有就退到備援輪詢與人機驗證關閉);prod 必須有:沒有 publishable key 全員退到輪詢(容量風險),沒有網站金鑰人機驗證無法通過。
    ["SUPABASE_PUBLISHABLE_KEY", "PROD_SUPABASE_PUBLISHABLE_KEY"], ["TURNSTILE_SITE_KEY", "PROD_TURNSTILE_SITE_KEY"],
  ];
  const missing = NAMES.filter(([n]) => blank(n)).map(([, shown]) => shown);
  if (missing.length > 0) fail([`prod 部署所需的設定缺少:${missing.join(", ")}`, "請到 GitHub repo 的 Settings → Secrets and variables → Actions 設定(見 docs/prod-runbook.md)。"]);

  const bad = [];
  const v = (n) => process.env[n].trim();
  if (!/^\d+\.\d+\.\d+$/.test(v("SUPABASE_CLI_VERSION"))) fail(CLI_HELP);
  if (!/^[a-z0-9]{20}$/.test(v("SUPABASE_PROJECT_REF"))) bad.push("PROD_SUPABASE_PROJECT_REF 必須是 20 碼小寫英數(Supabase 專案的 Reference ID)");
  if (!/^https:\/\/[^\s/]+/.test(v("PROD_URL"))) bad.push("PROD_URL 必須是 https:// 開頭的網址");
  if (v("SUPABASE_PUBLISHABLE_KEY").startsWith("sb_secret_")) bad.push("PROD_SUPABASE_PUBLISHABLE_KEY 填成了 secret key!這裡只能放 publishable key(sb_publishable_ 開頭,公開值)");
  else if (!PUBLISHABLE_RE.test(v("SUPABASE_PUBLISHABLE_KEY"))) bad.push("PROD_SUPABASE_PUBLISHABLE_KEY 必須是 sb_publishable_ 開頭、只含英數字、底線與連字號的 publishable key");
  if (!/^0x[0-9A-Za-z_-]+$/.test(v("TURNSTILE_SITE_KEY"))) bad.push("PROD_TURNSTILE_SITE_KEY 必須是 Turnstile 的網站金鑰(0x 開頭,不是 secret key)");
  if (!v("CI_IMPORT_KEY").startsWith("sb_secret_")) bad.push("PROD_CI_IMPORT_KEY 必須是 prod 專案的具名 secret key(sb_secret_ 開頭)");
  // prod 絕不可以指到 staging:專案 ref 或網址相同,代表把 prod 的部署打到 staging(或反過來),而且 staging 的資料會被 prod 的設定覆蓋。
  const norm = (s) => s.trim().toLowerCase().replace(/\/+$/, "");
  if (!blank("STAGING_SUPABASE_PROJECT_REF") && norm(process.env.STAGING_SUPABASE_PROJECT_REF) === norm(process.env.SUPABASE_PROJECT_REF)) bad.push("PROD_SUPABASE_PROJECT_REF 與 staging 的 SUPABASE_PROJECT_REF 相同:prod 不可以指到 staging 的專案");
  if (!blank("STAGING_URL") && norm(process.env.STAGING_URL) === norm(process.env.PROD_URL)) bad.push("PROD_URL 與 staging 的 STAGING_URL 相同:prod 不可以指到 staging 的網址");
  if (bad.length > 0) fail(["prod 部署的設定有問題:", ...bad.map((b) => `- ${b}`)]);
  console.log("prod 部署憑證與變數都已設定,格式正確,而且沒有指到 staging");
}
