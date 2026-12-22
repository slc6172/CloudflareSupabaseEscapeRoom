// 第 23 張切片 2:每日彙總與告警的 CI 腳本(scripts/ci/daily-summary.mjs、open-issue.mjs)。S2。
// 真實資料庫(經 PostgREST)+ 假的 GitHub API + 假的健康檢查端點。
// 驗證:彙總輸出、超過門檻自動開 Issue(去重)、保活(健康檢查)失敗與彙總失敗走同一通道、部署失敗用同一個開 Issue 腳本、
// 輸出(標準輸出、步驟摘要、Issue 本文)不含任何敏感內容、GitHub 失敗不會被悄悄吞掉。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql, serviceJwt, restUrl } from "../support/stack";
import { ROOT } from "./helpers";
import { startFakeGitHub, startFakeHealth, startFakeCloudflare, cfRows, type FakeGitHub, type FakeHealth, type FakeCloudflare } from "./github-helpers";

let gh: FakeGitHub, health: FakeHealth, cf: FakeCloudflare;
const NOW = "2026-06-15T03:00:00Z"; // 彙總 2026-06-14
function runNode(args: string[], envx: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("node", args, { cwd: ROOT, env: { PATH: process.env.PATH!, ...envx } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const TOKEN = "ghs_faketoken0123456789";
const baseEnv = (): Record<string, string> => ({
  REST_URL: restUrl(), CI_IMPORT_KEY: serviceJwt(), GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: "owner/repo",
  GITHUB_API_URL: gh.url, ENV_NAME: "staging", SUMMARY_NOW: NOW,
});
const summaryScript = path.join(ROOT, "scripts/ci/daily-summary.mjs");
const issueScript = path.join(ROOT, "scripts/ci/open-issue.mjs");
const daily = (extra: Record<string, string> = {}) => runNode([summaryScript], { ...baseEnv(), ...extra });
const ev = (type: string, ts: string, extra = "null, null, null") =>
  expect(sql(`insert into security_events (event_type, created_at, room_code, nickname_key, ip_hash) values ('${type}', '${ts}', ${extra})`).status).toBe(0);

beforeAll(async () => { gh = await startFakeGitHub(8931); health = await startFakeHealth(8932); cf = await startFakeCloudflare(8933); });
afterAll(() => { gh.stop(); health.stop(); cf.stop(); });
beforeEach(() => {
  expect(sql("truncate rooms cascade; truncate security_events").status).toBe(0);
  gh.issues.length = 0; gh.requests.length = 0; gh.setGate(null); health.setResponse(200, JSON.stringify({ ok: true }));
  cf.requests.length = 0; cf.setReply(() => [200, cfRows(0)]);
});

describe("彙總輸出", () => {
  it("平靜的一天:印出前一日的彙總、不開 Issue、退出碼 0;同時寫入 GITHUB_STEP_SUMMARY", async () => {
    ev("LOGIN_FAILED", "2026-06-14T01:00:00Z"); ev("LOGIN_FAILED", "2026-06-14T02:00:00Z");
    const f = path.join(mkdtempSync(path.join(tmpdir(), "gss-")), "summary.md");
    const r = await daily({ GITHUB_STEP_SUMMARY: f });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("2026-06-14");
    expect(r.stdout).toMatch(/LOGIN_FAILED\D+2/);
    expect(gh.requests.filter((q) => q.method === "POST")).toEqual([]);
    expect(existsSync(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toContain("2026-06-14");
  });
});

describe("用量告警開 Issue(AC-NEW-08)", () => {
  it("有額滿被拒 → 開一張 Issue:POST /repos/owner/repo/issues、帶 token 與標籤;標題含環境與日期,本文含告警項目與數值", async () => {
    ev("CAPACITY", "2026-06-14T09:00:00Z"); ev("CAPACITY", "2026-06-14T09:01:00Z");
    const r = await daily();
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const posts = gh.requests.filter((q) => q.method === "POST");
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe("/repos/owner/repo/issues");
    expect(posts[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(posts[0].headers["user-agent"]).toBeTruthy();
    const j = JSON.parse(posts[0].body);
    expect(j.title).toContain("staging");
    expect(j.title).toContain("2026-06-14");
    expect(j.title).toContain("用量告警");
    expect(j.labels).toEqual(["escape-room-alert"]);
    expect(j.body).toContain("capacity_rejections");
    expect(j.body).toMatch(/capacity_rejections \| 2 \|/);
    expect(r.stdout).toContain("https://github.example/owner/repo/issues/1"); // 印出 Issue 連結
  });

  it("同一天重跑不會重複開(已有同標題的開啟中 Issue)", async () => {
    ev("CAPACITY", "2026-06-14T09:00:00Z");
    expect((await daily()).status).toBe(0);
    const r2 = await daily();
    expect(r2.status).toBe(0);
    expect(gh.requests.filter((q) => q.method === "POST").length).toBe(1);
    expect(gh.requests.some((q) => q.method === "GET" && q.url.includes("labels=escape-room-alert") && q.url.includes("state=open"))).toBe(true);
    expect(r2.stdout).toMatch(/已有|已存在/);
  });

  it("不同日期各開各的", async () => {
    ev("CAPACITY", "2026-06-14T09:00:00Z"); ev("CAPACITY", "2026-06-15T09:00:00Z");
    expect((await daily()).status).toBe(0);
    expect((await daily({ SUMMARY_NOW: "2026-06-16T03:00:00Z" })).status).toBe(0);
    expect(gh.issues.map((i) => i.title).sort().length).toBe(2);
    expect(new Set(gh.issues.map((i) => i.title)).size).toBe(2);
  });
});

describe("手動測試用 Issue(TEST_ISSUE,D66)", () => {
  it("TEST_ISSUE=true:即使沒有任何告警也開一張標題標明「測試」的 Issue(走同一條通道:標籤、去重);沒設或 false 不開", async () => {
    expect((await daily()).status).toBe(0);
    expect((await daily({ TEST_ISSUE: "false" })).status).toBe(0);
    expect(gh.issues).toEqual([]);
    const r = await daily({ TEST_ISSUE: "true" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(gh.issues.length).toBe(1);
    expect(gh.issues[0].title).toBe("[逃脫房間 staging] 測試告警 2026-06-15");
    expect(gh.issues[0].labels).toEqual(["escape-room-alert"]);
    expect(gh.issues[0].body).toContain("測試");
    expect((await daily({ TEST_ISSUE: "true" })).status).toBe(0);
    expect(gh.issues.length).toBe(1); // 去重
  });
  it("測試 Issue 開失敗也不會被吞掉(退出碼 1)", async () => {
    gh.setGate((m) => (m === "POST" ? 403 : null));
    expect((await daily({ TEST_ISSUE: "true" })).status).toBe(1);
  });
});

describe("隱私:標準輸出、步驟摘要與 Issue 本文都不含敏感內容", () => {
  it("房間代碼、暱稱鍵、IP 雜湊、PIN 雜湊、session、聊天內容、token、金鑰都不出現", async () => {
    const IP = "abcdef0123456789";
    ev("CAPACITY", "2026-06-14T01:00:00Z", `'CCCCCCCC', 'nickkey-zzz', '${IP}'`);
    expect(sql(`insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at) values ('CCCCCCCC', 'demo-castle', array[gen_random_uuid()], '2026-06-14T10:00:00Z', '2026-06-14T10:00:00Z')`).status).toBe(0);
    expect(sql(`insert into players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params, created_at)
      values ('CCCCCCCC', 'Nicky', 'nicky', repeat('1',32), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'x', '2026-06-14T10:00:00Z')`).status).toBe(0);
    expect(sql(`insert into room_events (room_code, seq, kind, content, created_at) values ('CCCCCCCC', 1, 'chat', 'chat-content-marker-qq', '2026-06-14T11:00:00Z')`).status).toBe(0);
    const f = path.join(mkdtempSync(path.join(tmpdir(), "gss-")), "summary.md");
    const r = await daily({ GITHUB_STEP_SUMMARY: f });
    expect(r.status).toBe(0);
    expect(gh.issues.length).toBe(1);
    const all = [r.stdout, r.stderr, readFileSync(f, "utf8"), JSON.stringify(gh.issues), ...gh.requests.map((q) => q.body + q.url)].join("\n");
    for (const s of [IP, "CCCCCCCC", "nickkey-zzz", "Nicky", "e3b0c442", "chat-content-marker-qq", TOKEN, serviceJwt()])
      expect(all, `不應含 ${s.slice(0, 12)}…`).not.toContain(s);
  });
});

describe("保活(健康檢查)失敗走同一通道", () => {
  it("健康檢查正常:不開 Issue,但有呼叫", async () => {
    const before = health.hits();
    const r = await daily({ HEALTH_URL: `${health.url}/api/health` });
    expect(r.status).toBe(0);
    expect(health.hits()).toBe(before + 1);
    expect(gh.issues).toEqual([]);
  });

  it("回應 503、回應不是 {ok:true}、連不上:各自開一張「保活失敗」Issue,標題含環境與日期", async () => {
    for (const [status, body] of [[503, "{}"], [200, JSON.stringify({ ok: false })], [200, "not-json"]] as const) {
      gh.issues.length = 0; gh.requests.length = 0;
      health.setResponse(status, body);
      const r = await daily({ HEALTH_URL: `${health.url}/api/health` });
      expect(r.status, `${status} ${body}`).toBe(0); // 告警已送出就算成功;失敗不讓整個排程紅燈,以免 Issue 與紅燈雙重通知
      expect(gh.issues.length, `${status} ${body}`).toBe(1);
      expect(gh.issues[0].title).toContain("保活失敗");
      expect(gh.issues[0].title).toContain("staging");
      expect(gh.issues[0].title).toContain("2026-06-15");
      expect(gh.issues[0].labels).toEqual(["escape-room-alert"]);
    }
    gh.issues.length = 0;
    const r = await daily({ HEALTH_URL: "http://127.0.0.1:1/api/health" });
    expect(r.status).toBe(0);
    expect(gh.issues.length).toBe(1);
    expect(gh.issues[0].title).toContain("保活失敗");
  });

  it("沒有設定 HEALTH_URL 就不檢查(不開 Issue)", async () => {
    expect((await daily()).status).toBe(0);
    expect(gh.issues).toEqual([]);
  });
});

describe("彙總本身失敗", () => {
  it("資料庫連不上:開「每日彙總失敗」Issue,並以退出碼 1 結束(排程紅燈);Issue 不含金鑰與內部網址", async () => {
    const r = await daily({ REST_URL: "http://127.0.0.1:1/rest/v1" });
    expect(r.status).toBe(1);
    expect(gh.issues.length).toBe(1);
    expect(gh.issues[0].title).toContain("每日彙總失敗");
    expect(JSON.stringify(gh.issues)).not.toContain(serviceJwt());
    expect(JSON.stringify(gh.issues)).not.toContain("127.0.0.1:1");
  });
});

describe("GitHub 失敗不會被悄悄吞掉", () => {
  it("開 Issue 被拒(HTTP 403):退出碼 1、錯誤訊息有狀態碼、不印 token", async () => {
    ev("CAPACITY", "2026-06-14T09:00:00Z");
    gh.setGate((m) => (m === "POST" ? 403 : null));
    const r = await daily();
    expect(r.status).toBe(1);
    expect(r.stderr + r.stdout).toMatch(/403/);
    expect(r.stderr + r.stdout).not.toContain(TOKEN);
  });

  it("查詢既有 Issue 失敗(HTTP 500):退出碼 1(不在不知道有沒有重複時盲目開)", async () => {
    ev("CAPACITY", "2026-06-14T09:00:00Z");
    gh.setGate((m) => (m === "GET" ? 500 : null));
    const r = await daily();
    expect(r.status).toBe(1);
    expect(gh.requests.filter((q) => q.method === "POST")).toEqual([]);
  });
});

describe("用法錯誤", () => {
  it("缺少必要環境變數:退出碼 1,訊息指出缺哪一個;不碰網路", async () => {
    for (const name of ["REST_URL", "CI_IMPORT_KEY", "GITHUB_TOKEN", "GITHUB_REPOSITORY"]) {
      const env = baseEnv(); delete env[name];
      const r = await runNode([summaryScript], env);
      expect(r.status, name).toBe(1);
      expect(r.stderr, name).toContain(name);
    }
    expect(gh.requests).toEqual([]);
  });
});

describe("部署失敗走同一個開 Issue 腳本(open-issue.mjs)", () => {
  const dEnv = () => ({ ...baseEnv(), GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567", GITHUB_RUN_ID: "424242", GITHUB_SERVER_URL: "https://github.example" });
  it("--kind deploy-failed:標題含環境與提交前 7 碼,本文含該次執行的連結;標籤相同", async () => {
    const r = await runNode([issueScript, "--kind", "deploy-failed"], dEnv());
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(gh.issues.length).toBe(1);
    expect(gh.issues[0].title).toContain("部署失敗");
    expect(gh.issues[0].title).toContain("staging");
    expect(gh.issues[0].title).toBe("[逃脫房間 staging] 部署失敗 0123456");
    expect(gh.issues[0].body).toContain("https://github.example/owner/repo/actions/runs/424242");
    expect(gh.issues[0].labels).toEqual(["escape-room-alert"]);
  });
  it("同一個提交重跑不重複開;不同提交各開各的", async () => {
    await runNode([issueScript, "--kind", "deploy-failed"], dEnv());
    await runNode([issueScript, "--kind", "deploy-failed"], dEnv());
    expect(gh.issues.length).toBe(1);
    await runNode([issueScript, "--kind", "deploy-failed"], { ...dEnv(), GITHUB_SHA: "fedcba9876543210fedcba9876543210fedcba98" });
    expect(gh.issues.length).toBe(2);
  });
  it("不認得的 --kind、缺環境變數:退出碼 1、不開 Issue", async () => {
    expect((await runNode([issueScript, "--kind", "whatever"], dEnv())).status).toBe(1);
    const env = dEnv() as Record<string, string>; delete env.GITHUB_RUN_ID;
    expect((await runNode([issueScript, "--kind", "deploy-failed"], env)).status).toBe(1);
    expect(gh.issues).toEqual([]);
  });
  it("開 Issue 被拒:退出碼 1", async () => {
    gh.setGate((m) => (m === "POST" ? 403 : null));
    expect((await runNode([issueScript, "--kind", "deploy-failed"], dEnv())).status).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// 真實的 Worker 請求數(Cloudflare GraphQL Analytics API;與部署共用同一個 token,需有 Account Analytics 讀取權限)
// ---------------------------------------------------------------------------------------------
const CF_TOKEN = "cf_faketoken_0123456789abcdef";
const CF_ACCOUNT = "0123456789abcdef0123456789abcdef";
const WORKER_NAME = (readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8").match(/"name"\s*:\s*"([^"]+)"/) as RegExpMatchArray)[1];
const cfEnv = (extra: Record<string, string> = {}) => ({ CLOUDFLARE_API_TOKEN: CF_TOKEN, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT, CLOUDFLARE_API_URL: cf.url, ...extra });
const CF_ISSUE_TITLE = "[逃脫房間 staging] 無法取得 Cloudflare 真實請求數";
const seedChat = (n: number) => {
  expect(sql(`insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at) values ('AAAAAAAA', 'demo-castle', array[gen_random_uuid()], '2026-06-10T10:00:00Z', '2026-06-10T10:00:00Z')`).status).toBe(0);
  expect(sql(`insert into room_events (room_code, seq, kind, content, created_at) select 'AAAAAAAA', g, 'chat', 'x', '2026-06-14T11:00:00Z' from generate_series(1, ${n}) g`).status).toBe(0);
};

describe("真實的 Worker 請求數(Cloudflare Analytics)", () => {
  it("查詢的形狀:POST {API}/graphql、Bearer token、帳號與 Worker 名稱(取自 wrangler.jsonc)、前一日的起訖;token 不出現在任何輸出", async () => {
    cf.setReply(() => [200, cfRows(1234)]);
    const f = path.join(mkdtempSync(path.join(tmpdir(), "gss-")), "summary.md");
    const r = await daily({ ...cfEnv(), GITHUB_STEP_SUMMARY: f });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(cf.requests.length).toBe(1);
    const q = cf.requests[0];
    expect(q.method).toBe("POST");
    expect(q.url).toBe("/client/v4/graphql");
    expect(q.headers.authorization).toBe(`Bearer ${CF_TOKEN}`);
    expect(q.headers["content-type"]).toMatch(/application\/json/);
    const query = JSON.parse(q.body).query as string;
    expect(query).toContain("workersInvocationsAdaptive");
    expect(query).toContain(`accountTag: "${CF_ACCOUNT}"`);
    expect(query).toContain(`scriptName: "${WORKER_NAME}"`);
    expect(query).toContain('datetime_geq: "2026-06-14T00:00:00Z"');
    expect(query).toContain('datetime_leq: "2026-06-14T23:59:59Z"');
    expect(query).toMatch(/sum\s*\{\s*requests\s*\}/);
    const all = [r.stdout, r.stderr, readFileSync(f, "utf8"), JSON.stringify(gh.issues), ...gh.requests.map((x) => x.body)].join("\n");
    expect(all).not.toContain(CF_TOKEN);
  });

  it("WORKER_NAME 可以覆寫 Worker 名稱(prod 的 Worker 與 staging 不同);格式不合法就當作設定錯誤,不送出任何請求", async () => {
    cf.setReply(() => [200, cfRows(5)]);
    await daily(cfEnv({ WORKER_NAME: "escape-room-prod" }));
    expect(JSON.parse(cf.requests[0].body).query).toContain('scriptName: "escape-room-prod"');
    cf.requests.length = 0; gh.issues.length = 0;
    const r = await daily(cfEnv({ WORKER_NAME: 'x"){y}' }));
    expect(r.status).toBe(0);
    expect(cf.requests).toEqual([]);
    expect(gh.issues.map((i) => i.title)).toEqual([CF_ISSUE_TITLE]);
  });

  it("彙總印出 Cloudflare 實際的請求數,並與資料庫的估計(下限)並列", async () => {
    cf.setReply(() => [200, cfRows(1234)]);
    const f = path.join(mkdtempSync(path.join(tmpdir(), "gss-")), "summary.md");
    const r = await daily({ ...cfEnv(), GITHUB_STEP_SUMMARY: f });
    expect(r.stdout).toMatch(/Cloudflare 實際 1234 次\/日\(資料庫估計\(下限\)\d+ 次\/日\)/);
    expect(readFileSync(f, "utf8")).toMatch(/Cloudflare 實際[^\n]*1234/);
  });

  it("多列結果加總(依狀態或時間分組時);沒有任何列 = 0 次", async () => {
    cf.setReply(() => [200, cfRows(100, 200, 34)]);
    expect((await daily(cfEnv())).stdout).toMatch(/Cloudflare 實際[^\n]*334/);
    cf.setReply(() => [200, cfRows()]);
    expect((await daily(cfEnv())).stdout).toMatch(/Cloudflare 實際[^\n]*\b0\b/);
  });

  it("嚴格超過「100000 × 門檻 70%」才告警:70000 不告警、70001 告警(key = worker_requests_actual)", async () => {
    cf.setReply(() => [200, cfRows(70000)]);
    expect((await daily(cfEnv())).status).toBe(0);
    expect(gh.issues).toEqual([]);
    cf.setReply(() => [200, cfRows(70001)]);
    const r = await daily(cfEnv());
    expect(r.status, r.stderr).toBe(0);
    expect(gh.issues.length).toBe(1);
    expect(gh.issues[0].title).toBe("[逃脫房間 staging] 用量告警 2026-06-14");
    expect(gh.issues[0].body).toMatch(/worker_requests_actual \| 70001 \|/);
  });

  it("門檻百分比取自設定(50%):50001 就告警", async () => {
    expect(sql("update app_config set value = to_jsonb(50) where name = 'usage_alert_percent'").status).toBe(0);
    try {
      cf.setReply(() => [200, cfRows(50000)]);
      await daily(cfEnv());
      expect(gh.issues).toEqual([]);
      cf.setReply(() => [200, cfRows(50001)]);
      await daily(cfEnv());
      expect(gh.issues.length).toBe(1);
    } finally { sql("update app_config set value = to_jsonb(70) where name = 'usage_alert_percent'"); }
  });

  it("有真實數字時以它為準:資料庫估計(下限)超過門檻但實際很低 → 不告警;沒有 Cloudflare 設定時退回估計 → 告警(worker_requests)", async () => {
    seedChat(70001);
    cf.setReply(() => [200, cfRows(10)]);
    expect((await daily(cfEnv())).status).toBe(0);
    expect(gh.issues).toEqual([]);
    expect((await daily()).status).toBe(0);
    expect(gh.issues.length).toBe(1);
    expect(gh.issues[0].body).toMatch(/\| worker_requests \| 70001 \|/);
    expect(gh.issues[0].body).not.toContain("worker_requests_actual");
  });

  it("沒有設定(兩個變數都沒有或都是空字串,例如 Secret 沒建立)就完全不查、不開 Issue、輸出不提它", async () => {
    for (const env of [{}, { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "", CLOUDFLARE_API_URL: cf.url }] as Array<Record<string, string>>) {
      const r = await daily(env);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain("Cloudflare 實際");
    }
    expect(cf.requests).toEqual([]);
    expect(gh.issues).toEqual([]);
  });
});

describe("真實請求數取不到:不讓彙總壞掉,退回資料庫估計,並開一張(同標題去重的)Issue", () => {
  const cases: Array<[string, () => [number, string]]> = [
    ["HTTP 403(token 缺少 Analytics 權限)", () => [403, JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] })]],
    ["GraphQL errors", () => [200, JSON.stringify({ data: null, errors: [{ message: "not authorized to access this field" }] })]],
    ["回應不是 JSON", () => [200, "<html>oops</html>"]],
    ["帳號沒有資料(accounts 是空的:帳號 ID 填錯)", () => [200, JSON.stringify({ data: { viewer: { accounts: [] } }, errors: null })]],
    ["資料形狀不對", () => [200, JSON.stringify({ data: { viewer: null }, errors: null })]],
    ["HTTP 500", () => [500, "boom"]],
  ];
  for (const [name, reply] of cases) {
    it(name, async () => {
      cf.setReply(reply);
      const f = path.join(mkdtempSync(path.join(tmpdir(), "gss-")), "summary.md");
      const r = await daily({ ...cfEnv(), GITHUB_STEP_SUMMARY: f });
      expect(r.status, r.stderr + r.stdout).toBe(0); // 彙總本身完成;Issue 就是通知
      expect(r.stdout).toContain("2026-06-14"); // 彙總照常輸出
      expect(r.stdout).toMatch(/資料庫估計/);
      expect(gh.issues.map((i) => i.title)).toEqual([CF_ISSUE_TITLE]);
      expect(gh.issues[0].labels).toEqual(["escape-room-alert"]);
      expect(gh.issues[0].body).toMatch(/Account Analytics/);
      const all = [r.stdout, r.stderr, readFileSync(f, "utf8"), JSON.stringify(gh.issues)].join("\n");
      expect(all).not.toContain(CF_TOKEN);
      expect(all).not.toContain("<html>"); // 不轉貼伺服端內容
      // 同標題只開一張
      await daily(cfEnv());
      expect(gh.issues.length).toBe(1);
    });
  }

  it("失敗的原因寫在 Issue 裡(安全的短訊息):HTTP 狀態、GraphQL 錯誤訊息、查不到帳號", async () => {
    const reasonOf = async (reply: () => [number, string]) => { gh.issues.length = 0; cf.setReply(reply); await daily(cfEnv()); return gh.issues[0].body; };
    expect(await reasonOf(() => [403, "{}"])).toContain("HTTP 403");
    expect(await reasonOf(() => [200, JSON.stringify({ data: null, errors: [{ message: "not authorized to access this field" }] })])).toContain("not authorized to access this field");
    expect(await reasonOf(() => [200, JSON.stringify({ data: { viewer: { accounts: [] } }, errors: null })])).toContain("查不到這個帳號");
  });

  it("伺服端的錯誤訊息只取短的一行純文字:去掉 < >、換行,最長 120 字,不轉貼成 HTML 或多行內容", async () => {
    cf.setReply(() => [200, JSON.stringify({ data: null, errors: [{ message: "bad <script>alert(1)</script>\nsecond line " + "x".repeat(300) }] })]);
    await daily(cfEnv());
    const body = gh.issues[0].body;
    expect(body).not.toMatch(/<script>|<\/script>/);
    const reason = body.split("原因:")[1].split("。\n")[0];
    expect(reason).not.toContain("\n");
    expect(reason.length).toBeLessThanOrEqual("Cloudflare GraphQL 回報錯誤:".length + 120);
  });

  it("不信任看起來有資料的失敗回應:HTTP 502 但本文有數字、或有 errors 又帶部分資料 → 都是失敗,不使用那個數字", async () => {
    const good = { data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 99999 } }] }] } } };
    for (const reply of [() => [502, JSON.stringify(good)] as [number, string], () => [200, JSON.stringify({ ...good, errors: [{ message: "partial failure" }] })] as [number, string]]) {
      gh.issues.length = 0; cf.setReply(reply);
      const r = await daily(cfEnv());
      expect(r.status).toBe(0);
      expect(r.stdout).not.toMatch(/Cloudflare 實際/);
      expect(gh.issues.map((i) => i.title)).toEqual([CF_ISSUE_TITLE]); // 沒有用 99999 去觸發用量告警
    }
  });

  it("連不上 Cloudflare", async () => {
    const r = await daily(cfEnv({ CLOUDFLARE_API_URL: "http://127.0.0.1:1/client/v4" }));
    expect(r.status).toBe(0);
    expect(gh.issues.map((i) => i.title)).toEqual([CF_ISSUE_TITLE]);
  });

  it("設定不完整或格式不對:只設了其中一個、帳號 ID 不是 32 位十六進位 → 不送出任何請求,開同一張 Issue", async () => {
    for (const env of [{ CLOUDFLARE_API_TOKEN: CF_TOKEN, CLOUDFLARE_API_URL: cf.url }, { CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT, CLOUDFLARE_API_URL: cf.url }, cfEnv({ CLOUDFLARE_ACCOUNT_ID: 'abc"){x}' })] as Array<Record<string, string>>) {
      gh.issues.length = 0;
      const r = await daily(env);
      expect(r.status).toBe(0);
      expect(gh.issues.map((i) => i.title)).toEqual([CF_ISSUE_TITLE]);
    }
    expect(cf.requests).toEqual([]);
  });

  it("取不到真實數字時,告警仍依資料庫估計運作(估計超過門檻 → worker_requests)", async () => {
    seedChat(70001);
    cf.setReply(() => [403, "{}"]);
    await daily(cfEnv());
    expect(gh.issues.map((i) => i.title).sort()).toEqual([CF_ISSUE_TITLE, "[逃脫房間 staging] 用量告警 2026-06-14"].sort());
  });

  it("開 Cloudflare 失敗的 Issue 時 GitHub 也失敗 → 退出碼 1(不悄悄吞掉)", async () => {
    cf.setReply(() => [403, "{}"]);
    gh.setGate((m) => (m === "POST" ? 403 : null));
    expect((await daily(cfEnv())).status).toBe(1);
  });
});
