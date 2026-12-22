// 第 05 張 / AC-NEW-07:部署工作流程的靜態政策檢查(不需要啟動任何服務)。
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

const DIR = path.resolve(__dirname, "../../.github/workflows");
const files = existsSync(DIR) ? readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)) : [];
const workflows = () => {
  expect(files.length, "找不到任何工作流程檔").toBeGreaterThan(0);
  return files;
};
const load = (f: string) => parse(readFileSync(path.join(DIR, f), "utf8")) as Record<string, any>;

function* allUses(wf: Record<string, any>): Generator<string> {
  for (const job of Object.values<any>(wf.jobs ?? {})) {
    if (job.uses) yield job.uses;
    for (const step of job.steps ?? []) if (step.uses) yield step.uses;
  }
}

describe("部署工作流程政策(AC-NEW-07)", () => {
  it("存在 deploy.yml", () => {
    expect(files).toContain("deploy.yml");
  });

  it("所有第三方 Action 都釘在完整 commit SHA", () => {
    for (const f of workflows()) {
      for (const uses of allUses(load(f))) {
        if (uses.startsWith("./")) continue;
        expect(uses, `${f}: ${uses}`).toMatch(/^[\w.-]+\/[\w.\/-]+@[0-9a-f]{40}$/);
      }
    }
  });

  // 第 23 張:唯一允許的寫入權限是「開 GitHub Issue」(issues: write),而且只給這兩個明列的 job。
  const ISSUE_WRITERS: Record<string, string[]> = { "deploy.yml": ["notify-failure"], "deploy-prod.yml": ["notify-failure"], "daily-summary.yml": ["summarize", "summarize-prod"] };

  it("預設權限為唯讀;唯一的寫入權限是 issues: write,只給明列的 job(部署失敗通知、每日彙總),其餘 job 沒有任何寫入", () => {
    for (const f of workflows()) {
      const wf = load(f);
      expect(wf.permissions, `${f} 頂層 permissions`).toEqual({ contents: "read" });
      for (const [name, job] of Object.entries<any>(wf.jobs ?? {})) {
        const perms = job.permissions ?? {};
        for (const [scope, v] of Object.entries<any>(perms)) {
          if (v === "write") {
            expect(scope, `${f}:${name} 不可要求 ${scope}: write`).toBe("issues");
            expect(ISSUE_WRITERS[f] ?? [], `${f}:${name} 不在可寫入 Issue 的明列 job 內`).toContain(name);
          }
        }
        expect(perms.contents ?? "read", `${f}:${name} 的 contents 必須是 read`).toBe("read");
      }
    }
  });

  it("可寫入 Issue 的 job 不安裝相依套件(不跑 npm、npx):寫入權限與第三方程式碼不同時存在", () => {
    for (const [f, names] of Object.entries(ISSUE_WRITERS)) {
      const wf = load(f);
      for (const n of names) {
        expect(wf.jobs[n], `${f}:${n} 不存在`).toBeTruthy();
        const runs = (wf.jobs[n].steps as any[]).map((st) => String(st.run ?? "")).join("\n");
        expect(runs, `${f}:${n}`).not.toMatch(/\bnpm\b|\bnpx\b|\byarn\b|\bpnpm\b/);
      }
    }
  });

  it("觸發條件:deploy.yml 只有 push main 與手動;deploy-prod.yml 只有手動;daily-summary.yml 只有排程與手動;ci.yml 只有 pull_request(目標 main);任何檔案都不使用 pull_request_target", () => {
    const EXPECTED: Record<string, string[]> = { "deploy.yml": ["push", "workflow_dispatch"], "deploy-prod.yml": ["workflow_dispatch"], "daily-summary.yml": ["schedule", "workflow_dispatch"], "ci.yml": ["pull_request"] };
    for (const f of workflows()) {
      const on = load(f).on ?? load(f)[true as any];
      expect(Object.keys(on).sort(), f).toEqual(EXPECTED[f].sort());
      if (on.push) expect(on.push.branches).toEqual(["main"]);
      if (on.pull_request) expect(on.pull_request.branches).toEqual(["main"]);
    }
  });

  it("使用 concurrency 群組避免同時部署", () => {
    for (const f of workflows()) {
      const wf = load(f);
      expect(wf.concurrency?.group, f).toBeTruthy();
      // 部署類的工作流程不可取消進行中的執行(中途取消會留下做一半的部署);只驗證的 ci.yml 可以(同一個 PR 有新推送時取消舊的)。
      expect(wf.concurrency?.["cancel-in-progress"], f).toBe(f === "ci.yml");
    }
  });

  it("部署順序:遷移 → 同步設定 → 部署 Worker(Worker 依賴資料庫裡的設定)", () => {
    const wf = load("deploy.yml");
    const steps: string[] = (wf.jobs["deploy-staging"].steps as any[]).map((st) => String(st.run ?? ""));
    const idx = (needle: string) => steps.findIndex((r) => r.includes(needle));
    const push = idx("supabase db push"), sync = idx("scripts/config/sync.mjs"), deploy = idx("wrangler deploy");
    expect(push, "找不到 db push").toBeGreaterThanOrEqual(0);
    expect(sync, "找不到設定同步").toBeGreaterThanOrEqual(0);
    expect(deploy, "找不到 wrangler deploy").toBeGreaterThanOrEqual(0);
    expect(push).toBeLessThan(sync);
    expect(sync).toBeLessThan(deploy);
  });

  it("第 17 張:部署時把 CSP 的佔位符換成自己的專案、確認換成功,並帶入公開的 publishable key(不是 secret key)", () => {
    const wf = load("deploy.yml");
    const run = (wf.jobs["deploy-staging"].steps as any[]).map((st) => String(st.run ?? "")).find((r) => r.includes("wrangler deploy"))!;
    expect(run).toMatch(/sed -i "s#wss:\/\/SUPABASE_PROJECT_REF\\\.supabase\\\.co#wss:\/\/\$\{SUPABASE_PROJECT_REF\}\.supabase\.co#" dist\/_headers/);
    expect(run).toMatch(/grep -q "wss:\/\/\$\{SUPABASE_PROJECT_REF\}\.supabase\.co" dist\/_headers/);
    expect(run.indexOf("sed -i")).toBeGreaterThan(run.indexOf("build:web"));
    expect(run.indexOf("sed -i")).toBeLessThan(run.indexOf("wrangler deploy"));
    expect(run).toContain('--var "SUPABASE_PUBLISHABLE_KEY:${{ vars.SUPABASE_PUBLISHABLE_KEY }}"');
    expect(JSON.stringify(wf)).not.toMatch(/secrets\.(SUPABASE_PUBLISHABLE|REALTIME)/); // 簽章私鑰只存在 Worker 的執行期密鑰,不經 CI
  });

  it("verify 工作會檢查設定與產生檔", () => {
    const wf = load("deploy.yml");
    const runs = (wf.jobs.verify.steps as any[]).map((st) => String(st.run ?? "")).join("\n");
    expect(runs).toMatch(/config:check|scripts\/config\/validate\.mjs/);
  });

  it("部署順序:同步設定 → 匯入內容 → 產生 themes.json → 建置並部署(themes.json 要隨前端一起部署)", () => {
    const wf = load("deploy.yml");
    const steps: string[] = (wf.jobs["deploy-staging"].steps as any[]).map((st) => String(st.run ?? ""));
    const idx = (needle: string) => steps.findIndex((r) => r.includes(needle));
    const sync = idx("scripts/config/sync.mjs"), imp = idx("scripts/content/import.mjs"),
      gen = idx("scripts/content/gen-themes.mjs"), build = idx("build:web");
    for (const [n, v] of Object.entries({ sync, imp, gen, build })) expect(v, `找不到 ${n}`).toBeGreaterThanOrEqual(0);
    expect(sync).toBeLessThan(imp);
    expect(imp).toBeLessThan(gen);
    expect(gen).toBeLessThan(build);
  });

  it("第 22 張:部署開始時間在任何部署動作之前記錄;Storage 刪除步驟在整個部署與冒煙測試成功之後,只警告不擋部署(D47、D48)", () => {
    const wf = load("deploy.yml");
    const steps = wf.jobs["deploy-staging"].steps as any[];
    const at = (re: RegExp) => steps.findIndex((s) => re.test(String(s.run ?? "")));
    const start = at(/DEPLOY_STARTED_AT=.*date -u/);
    const push = at(/supabase db push/);
    const deploy = at(/wrangler deploy/);
    const smoke = at(/smoke\.mjs/);
    const purge = at(/purge-media\.mjs/);
    expect(start, "缺少記錄部署開始時間的步驟").toBeGreaterThan(-1);
    expect(purge, "缺少 Storage 刪除步驟").toBeGreaterThan(-1);
    expect(start).toBeLessThan(push);
    expect(purge).toBeGreaterThan(deploy);
    expect(purge).toBeGreaterThan(smoke);
    expect(String(steps[purge].run)).toMatch(/--before "\$DEPLOY_STARTED_AT"/);
    expect(String(steps[purge].run)).toMatch(/REST_URL="https:\/\/\$\{SUPABASE_PROJECT_REF\}\.supabase\.co\/rest\/v1"/);
    expect(steps[purge]["continue-on-error"]).toBe(true); // 失敗只警告、不擋部署
  });

  it("verify 工作會離線檢查匯入包", () => {
    const wf = load("deploy.yml");
    const runs = (wf.jobs.verify.steps as any[]).map((st) => String(st.run ?? "")).join("\n");
    expect(runs).toMatch(/scripts\/content\/import\.mjs --check/);
  });

  it("supabase db push 必須是非互動模式(--yes);否則新版 CLI 在 CI 會因為無法詢問確認而拒絕執行", () => {
    const wf = load("deploy.yml");
    const runs: string[] = (wf.jobs["deploy-staging"].steps as any[]).map((st) => String(st.run ?? ""));
    const push = runs.find((r) => r.includes("supabase db push"));
    expect(push, "找不到 db push").toBeTruthy();
    expect(push).toMatch(/supabase db push[^\n]*--yes/);
  });

  it("supabase functions deploy 也必須是非互動模式(--yes):staging 實測在 CI 部署 Edge Function 時,沒有 --yes 會失敗(2026-11-30)", () => {
    const wf = load("deploy.yml");
    const runs: string[] = (wf.jobs["deploy-staging"].steps as any[]).map((st) => String(st.run ?? ""));
    const fn = runs.find((r) => r.includes("supabase functions deploy"));
    expect(fn, "找不到 functions deploy").toBeTruthy();
    expect(fn).toMatch(/supabase functions deploy[^\n]*--yes/);
  });

  it("gitleaks 步驟必須帶 GITHUB_TOKEN:action 要用 API 確認帳號類型,沒帶會被限流而誤判成需要授權碼(2026-12-01 staging 實測)", () => {
    const wf = load("deploy.yml");
    const st = (wf.jobs.verify.steps as any[]).find((x) => String(x.uses ?? "").startsWith("gitleaks/gitleaks-action"));
    expect(st, "找不到 gitleaks 步驟").toBeTruthy();
    expect(st.env?.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  describe("單一設定來源:專案 Ref 與 CLI 版本", () => {
    const steps = () => (load("deploy.yml").jobs["deploy-staging"].steps as any[]);
    const findIdx = (pred: (st: any) => boolean) => steps().findIndex(pred);

    it("Supabase CLI 版本固定,取自 GitHub Variable SUPABASE_CLI_VERSION(不使用 latest)", () => {
      const st = steps().find((x) => String(x.uses ?? "").startsWith("supabase/setup-cli@"));
      expect(st, "找不到 setup-cli").toBeTruthy();
      expect(st.with.version).toBe("${{ vars.SUPABASE_CLI_VERSION }}");
      expect(String(st.with.version)).not.toMatch(/latest/i);
    });

    it("部署前先檢查變數(含 CLI 版本格式),且在安裝 CLI 之前,這樣缺少版本時第一步就中止", () => {
      const env = findIdx((x) => String(x.run ?? "").includes("check-deploy-env.mjs"));
      const setup = findIdx((x) => String(x.uses ?? "").startsWith("supabase/setup-cli@"));
      expect(env).toBeGreaterThanOrEqual(0);
      expect(env).toBeLessThan(setup);
      expect(load("deploy.yml").jobs["deploy-staging"].env.SUPABASE_CLI_VERSION).toBe("${{ vars.SUPABASE_CLI_VERSION }}");
    });

    it("每次部署都印出實際的 Supabase CLI 版本(方便日後固定與除錯)", () => {
      expect(steps().some((x) => String(x.run ?? "").includes("supabase --version"))).toBe(true);
    });

    it("REST_URL 由 SUPABASE_PROJECT_REF 在部署時帶入,不需要修改 wrangler.jsonc", () => {
      const deploy = steps().map((x) => String(x.run ?? "").replace(/\\\n\s*/g, " ")).find((r) => r.includes("wrangler deploy"))!;
      expect(deploy).toMatch(/wrangler deploy[^\n]*--var[^\n]*REST_URL:https:\/\/\$\{?SUPABASE_PROJECT_REF\}?\.supabase\.co\/rest\/v1/);
    });
  });

  describe("第 11 張:憑證服務與 Turnstile 的部署設定", () => {
    const steps = () => (load("deploy.yml").jobs["deploy-staging"].steps as any[]);
    // 把 shell 的行尾續行(\\ + 換行)接成單行,再比對內容。
    const runOf = (needle: string) => steps().map((x) => String(x.run ?? "").replace(/\\\n\s*/g, " ")).find((r) => r.includes(needle))!;

    it("CREDENTIAL_URL 由 SUPABASE_PROJECT_REF 在部署時帶入 Worker(與 REST_URL 同樣方式)", () => {
      expect(runOf("wrangler deploy")).toMatch(/wrangler deploy[^\n]*--var[^\n]*"?CREDENTIAL_URL:https:\/\/\$\{?SUPABASE_PROJECT_REF\}?\.supabase\.co\/functions\/v1\/credential(?=["\s]|$)/);
    });

    it("wrangler.jsonc 不含任何專案專屬設定(REST_URL、CREDENTIAL_URL)也沒有 vars 區塊", () => {
      const raw = readFileSync(path.resolve(__dirname, "../../wrangler.jsonc"), "utf8")
        .split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
      expect(raw).not.toMatch(/CREDENTIAL_URL|REST_URL|supabase\.co/);
      expect(raw).not.toMatch(/"vars"/);
    });

    it("前端建置步驟帶入選用的 GitHub Variable TURNSTILE_SITE_KEY(VITE_TURNSTILE_SITE_KEY);不是 Secret", () => {
      const st = steps().find((x) => String(x.run ?? "").includes("build:web"));
      expect(st, "找不到建置步驟").toBeTruthy();
      const env = { ...(load("deploy.yml").jobs["deploy-staging"].env ?? {}), ...(st.env ?? {}) };
      expect(env.VITE_TURNSTILE_SITE_KEY).toBe("${{ vars.TURNSTILE_SITE_KEY }}");
      expect(JSON.stringify(load("deploy.yml"))).not.toMatch(/secrets\.TURNSTILE/);
    });

    it("TURNSTILE_SITE_KEY 在 staging 是選用的:check-deploy-env(staging)不把它列為必要;prod 才必要(prod-scripts.test.ts)", () => {
      const env = { PATH: process.env.PATH!, CLOUDFLARE_API_TOKEN: "a", CLOUDFLARE_ACCOUNT_ID: "b", SUPABASE_ACCESS_TOKEN: "c", SUPABASE_DB_PASSWORD: "d", SUPABASE_PROJECT_REF: "e", STAGING_URL: "https://f", CI_IMPORT_KEY: "g", SUPABASE_CLI_VERSION: "2.1.0" };
      const r = spawnSync("node", [path.resolve(__dirname, "../../scripts/ci/check-deploy-env.mjs")], { env, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
    });

    it("Edge Functions 在 Worker 之前部署,並帶專案 ref;函式目錄含 credential 且平台 JWT 驗證關閉", () => {
      const fn = steps().findIndex((x) => String(x.run ?? "").includes("supabase functions deploy"));
      const worker = steps().findIndex((x) => String(x.run ?? "").includes("wrangler deploy"));
      expect(fn, "找不到 functions deploy").toBeGreaterThanOrEqual(0);
      expect(fn).toBeLessThan(worker);
      expect(runOf("supabase functions deploy")).toMatch(/supabase functions deploy[^\n]*--project-ref/);
      const root = path.resolve(__dirname, "../..");
      expect(existsSync(path.join(root, "supabase/functions/credential/index.ts"))).toBe(true);
      expect(readFileSync(path.join(root, "supabase/config.toml"), "utf8")).toMatch(/\[functions\.credential\][^\[]*verify_jwt\s*=\s*false/);
    });
  });
});

/** 去掉 JSONC 的註解(尊重字串內容)。 */
function parseJsonc(src: string): unknown {
  let out = ""; let i = 0; let inStr = false;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

describe("第 23 張:每日彙總與告警的工作流程", () => {
  const ONLY = (obj: unknown, allowed: string[]) => {
    const used = [...JSON.stringify(obj).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
    for (const s of used) expect(allowed, `不應使用 secrets.${s}`).toContain(s);
  };

  it("daily-summary.yml:每日排程(5 欄位 cron)、手動觸發;呼叫 daily-summary.mjs;只用 CI_IMPORT_KEY、GITHUB_TOKEN 與 Cloudflare 的兩個密鑰", () => {
    const wf = load("daily-summary.yml");
    const crons = (wf.on.schedule as any[]).map((s) => s.cron as string);
    expect(crons.length).toBe(1);
    expect(crons[0]).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/); // 每天一次
    const job = wf.jobs.summarize;
    expect(job.permissions).toEqual({ contents: "read", issues: "write" });
    const steps = job.steps as any[];
    const step = steps.find((st) => String(st.run ?? "").includes("scripts/ci/daily-summary.mjs"))!;
    expect(step, "找不到彙總步驟").toBeTruthy();
    const run = String(step.run);
    expect(run).toMatch(/REST_URL="https:\/\/\$\{SUPABASE_PROJECT_REF\}\.supabase\.co\/rest\/v1"/);
    expect(run).toMatch(/HEALTH_URL="\$\{STAGING_URL%\/\}\/api\/health"/);
    // 與部署共用的 Cloudflare token(需有 Account Analytics 讀取權限):查真實的 Worker 請求數(D73)。這是唯一能碰到它的非部署工作。
    ONLY(wf, ["CI_IMPORT_KEY", "PROD_CI_IMPORT_KEY", "GITHUB_TOKEN", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
    const env = { ...(job.env ?? {}), ...(step.env ?? {}) };
    expect(env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(env.CI_IMPORT_KEY).toBe("${{ secrets.CI_IMPORT_KEY }}");
    expect(env.CLOUDFLARE_API_TOKEN).toBe("${{ secrets.CLOUDFLARE_API_TOKEN }}");
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe("${{ secrets.CLOUDFLARE_ACCOUNT_ID }}");
    expect(env.ENV_NAME).toBe("staging");
  });

  it("daily-summary.yml:手動觸發有布林選項 test_issue(預設 false),並以 TEST_ISSUE 傳給腳本(D66)", () => {
    const wf = load("daily-summary.yml");
    const input = wf.on.workflow_dispatch?.inputs?.test_issue;
    expect(input?.type).toBe("boolean");
    expect(input?.default).toBe(false);
    const step = (wf.jobs.summarize.steps as any[]).find((st) => String(st.run ?? "").includes("daily-summary.mjs"))!;
    expect(step.env.TEST_ISSUE).toBe("${{ inputs.test_issue }}");
  });

  it("daily-summary.yml:缺少專案 ref 或網址時先中止(不拿空網址去呼叫)", () => {
    const run = (load("daily-summary.yml").jobs.summarize.steps as any[]).map((st) => String(st.run ?? "")).find((r) => r.includes("daily-summary.mjs"))!;
    expect(run).toMatch(/SUPABASE_PROJECT_REF:\?/);
    expect(run).toMatch(/STAGING_URL:\?/);
  });

  it("daily-summary.yml:summarize-prod 與 summarize 同一個流程,只換成 prod 的憑證與 Worker 名稱;prod 專案沒設定時整個工作略過", () => {
    const wf = load("daily-summary.yml");
    const job = wf.jobs["summarize-prod"];
    expect(job, "找不到 summarize-prod").toBeTruthy();
    expect(String(job.if)).toContain("vars.PROD_SUPABASE_PROJECT_REF != ''");
    expect(job.permissions).toEqual({ contents: "read", issues: "write" });
    const step = (job.steps as any[]).find((st) => String(st.run ?? "").includes("daily-summary.mjs"))!;
    const env = { ...(job.env ?? {}), ...(step.env ?? {}) };
    expect(env.CI_IMPORT_KEY).toBe("${{ secrets.PROD_CI_IMPORT_KEY }}");
    expect(env.ENV_NAME).toBe("prod");
    expect(env.WORKER_NAME).toBe(JSON.parse(JSON.stringify(parseJsonc(readFileSync(path.resolve(__dirname, "../../wrangler.jsonc"), "utf8")))).env.production.name);
    expect(env.CLOUDFLARE_API_TOKEN).toBe("${{ secrets.CLOUDFLARE_API_TOKEN }}");
    expect(env.TEST_ISSUE).toBe("${{ inputs.test_issue }}");
    const run = String(step.run);
    expect(run).toContain("PROD_SUPABASE_PROJECT_REF");
    expect(run).toContain("PROD_URL");
    // 這個工作不碰 staging 的憑證與變數
    const src = JSON.stringify(job);
    expect(src).not.toMatch(/secrets\.CI_IMPORT_KEY|vars\.SUPABASE_PROJECT_REF|vars\.STAGING_URL/);
    // staging 的工作也不碰 prod 的
    expect(JSON.stringify(wf.jobs.summarize)).not.toMatch(/PROD_/);
  });

  it("deploy.yml:notify-failure 在部署或驗證失敗時執行(needs verify 與 deploy-staging、if failure()),只開 Issue,只用 GITHUB_TOKEN", () => {
    const job = load("deploy.yml").jobs["notify-failure"];
    expect(job, "找不到 notify-failure").toBeTruthy();
    expect([...job.needs].sort()).toEqual(["deploy-staging", "verify"]);
    expect(String(job.if)).toMatch(/failure\(\)/);
    expect(job.permissions).toEqual({ contents: "read", issues: "write" });
    const runSteps = (job.steps as any[]).filter((st) => st.run);
    expect(runSteps.map((st) => String(st.run))).toEqual(["node scripts/ci/open-issue.mjs --kind deploy-failed"]);
    ONLY(job, ["GITHUB_TOKEN"]);
    expect(runSteps[0].env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(runSteps[0].env.ENV_NAME).toBe("staging");
    for (const st of job.steps as any[]) if (String(st.uses ?? "").startsWith("actions/checkout")) expect(st.with["persist-credentials"]).toBe(false);
  });

  it("deploy.yml 的 verify、deploy-staging 不要求任何 job 層級的權限(寫入只在通知 job)", () => {
    const wf = load("deploy.yml");
    for (const n of ["verify", "deploy-staging"]) expect(wf.jobs[n].permissions ?? {}).toEqual({});
  });
});

describe("ci.yml:合併前驗證(只驗證、不部署)", () => {
  const ci = () => load("ci.yml");
  const norm = (steps: any[]) => steps.map((st) => ({ uses: st.uses ?? null, run: st.run ?? null, with: st.with ?? null, env: st.env ?? null }));

  it("存在,而且 verify 的每一個步驟與 deploy.yml 的 verify 完全相同(避免兩邊走樣)", () => {
    expect(files).toContain("ci.yml");
    const a = norm(ci().jobs.verify.steps);
    const b = norm(load("deploy.yml").jobs.verify.steps);
    expect(a.length).toBeGreaterThan(5);
    expect(a).toEqual(b);
  });

  it("只有 verify 一個工作,沒有部署:不碰 wrangler、supabase CLI、部署用的 Secrets 與 Variables", () => {
    const wf = ci();
    expect(Object.keys(wf.jobs)).toEqual(["verify"]);
    const text = readFileSync(path.join(DIR, "ci.yml"), "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(text).not.toMatch(/wrangler|supabase\/setup-cli|supabase (db|functions|link)/);
    expect(text).not.toMatch(/\bvars\./);
    const secrets = [...text.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    expect(secrets.every((n) => n === "GITHUB_TOKEN"), `只允許 GITHUB_TOKEN:${secrets.join(",")}`).toBe(true);
  });

  it("權限:頂層只有 contents: read;verify 多一個唯讀的 pull-requests(gitleaks 列出 PR 的 commit 用);沒有任何寫入", () => {
    const wf = ci();
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.verify.permissions).toEqual({ contents: "read", "pull-requests": "read" });
  });

  it("checkout 不保留憑證(persist-credentials: false),並取完整歷史給密鑰掃描", () => {
    const co = (ci().jobs.verify.steps as any[]).find((st) => String(st.uses ?? "").startsWith("actions/checkout"));
    expect(co.with["persist-credentials"]).toBe(false);
    expect(co.with["fetch-depth"]).toBe(0);
  });
});

describe("dependabot.yml:分組與數量限制(每個 PR 都會跑一次完整驗證,要省分鐘數)", () => {
  const cfg = parse(readFileSync(path.resolve(__dirname, "../../.github/dependabot.yml"), "utf8")) as any;
  it("npm 與 github-actions 都有分組,npm 限制同時開啟的 PR 數", () => {
    const by = Object.fromEntries(cfg.updates.map((u: any) => [u["package-ecosystem"], u]));
    expect(Object.keys(by).sort()).toEqual(["github-actions", "npm"]);
    expect(by.npm.groups["dev-tooling"]["update-types"]).toEqual(["minor", "patch"]); // 主要版本不分組,各自一個 PR
    expect(by.npm["open-pull-requests-limit"]).toBeLessThanOrEqual(3);
    expect(by["github-actions"].groups.actions.patterns).toEqual(["*"]);
  });
});
