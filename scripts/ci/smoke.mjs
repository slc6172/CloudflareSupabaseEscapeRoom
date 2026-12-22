#!/usr/bin/env node
// 冒煙測試:node smoke.mjs <基底網址>。整組檢查在重試次數內通過一次即成功。
// 環境變數:SMOKE_ATTEMPTS(預設 12)、SMOKE_RETRY_MS(預設 5000)。
const base = process.argv[2]?.replace(/\/+$/, "");
if (!base) { console.error("用法:smoke.mjs <基底網址>"); process.exit(2); }
const attempts = Number(process.env.SMOKE_ATTEMPTS ?? 12);
const retryMs = Number(process.env.SMOKE_RETRY_MS ?? 5000);

async function get(path) {
  return fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(10000) });
}

async function checks() {
  const failures = [];
  const expect = (ok, msg) => { if (!ok) failures.push(msg); };

  const health = await get("/api/health");
  expect(health.status === 200, `/api/health 應為 200,實際 ${health.status}`);
  const body = await health.json().catch(() => null);
  expect(body?.ok === true, "/api/health 回應應為 {ok:true}");

  const home = await get("/");
  expect(home.status === 200, `/ 應為 200,實際 ${home.status}`);
  expect((home.headers.get("content-type") ?? "").includes("text/html"), "/ 應為 text/html");
  expect(Boolean(home.headers.get("content-security-policy")), "/ 缺少 Content-Security-Policy");
  expect(home.headers.get("x-content-type-options") === "nosniff", "/ 缺少 nosniff");

  const privacy = await get("/privacy");
  expect(privacy.status === 200, `/privacy(隱私說明)應為 200,實際 ${privacy.status}`);
  expect((privacy.headers.get("content-type") ?? "").includes("text/html"), "/privacy 應為 text/html");

  const nf = await get("/no-such-page");
  expect(nf.status === 404, `未知路徑應為 404,實際 ${nf.status}`);
  expect(!(nf.headers.get("content-type") ?? "").includes("application/json"), "未知路徑不應由 Worker 處理");
  return failures;
}

let last = [];
for (let i = 1; i <= attempts; i++) {
  try { last = await checks(); } catch (e) { last = [`請求失敗:${e.cause?.code ?? e.message}`]; }
  if (last.length === 0) { console.log(`冒煙測試通過(第 ${i} 次嘗試)`); process.exit(0); }
  console.error(`第 ${i}/${attempts} 次未通過:${last.join(";")}`);
  if (i < attempts && retryMs > 0) await new Promise((r) => setTimeout(r, retryMs));
}
console.error("冒煙測試失敗");
process.exit(1);
