// 第 27 張:prod 手動部署與回滾的靜態政策檢查(AC-NEW-07;SPEC §16)。不需要啟動任何服務。
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildWeb } from "../s3/build-helper";

const ROOT = path.resolve(__dirname, "../..");
const WF = path.join(ROOT, ".github/workflows");
const load = (f: string) => parse(readFileSync(path.join(WF, f), "utf8")) as Record<string, any>;
const text = (f: string) => readFileSync(path.join(WF, f), "utf8");
const stepsOf = (wf: Record<string, any>, job: string): any[] => wf.jobs[job].steps;
const byName = (steps: any[], name: string) => steps.find((s) => s.name === name);

/** 去掉 JSONC 的註解(尊重字串內容)。 */
function stripJsonc(src: string): string {
  let out = ""; let i = 0; let inStr = false;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue; }
    out += c; i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}
const wrangler = () => JSON.parse(stripJsonc(readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8"))) as Record<string, any>;

describe("deploy-prod.yml:只能手動觸發", () => {
  it("存在,而且觸發條件恰好只有 workflow_dispatch(沒有 push、排程、pull_request)", () => {
    expect(existsSync(path.join(WF, "deploy-prod.yml"))).toBe(true);
    const wf = load("deploy-prod.yml");
    const on = wf.on ?? wf[true as any];
    expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
  });

  it("手動觸發的輸入:mode(deploy 或 rollback)、ref(commit SHA)、confirm(必須輸入 prod)", () => {
    const inputs = (load("deploy-prod.yml").on ?? load("deploy-prod.yml")[true as any]).workflow_dispatch.inputs;
    expect(Object.keys(inputs).sort()).toEqual(["confirm", "mode", "ref"]);
    expect(inputs.mode.type).toBe("choice");
    expect(inputs.mode.options).toEqual(["deploy", "rollback"]);
    expect(inputs.mode.default).toBe("deploy");
    expect(inputs.confirm.required).toBe(true);
    expect(inputs.ref.required).toBe(false);
  });

  it("預設唯讀;concurrency 群組是 deploy-prod(與 staging 不同)且不取消進行中的部署", () => {
    const wf = load("deploy-prod.yml");
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.concurrency).toEqual({ group: "deploy-prod", "cancel-in-progress": false });
    expect(load("deploy.yml").concurrency.group).not.toBe("deploy-prod");
  });
});

describe("deploy-prod.yml:第一步先檢查輸入與憑證,任何部署動作之前", () => {
  it("guard 是第一個工作:輸入檢查先於安裝套件;prod 憑證檢查帶 --target prod;其他工作都 needs guard", () => {
    const wf = load("deploy-prod.yml");
    expect(Object.keys(wf.jobs)[0]).toBe("guard");
    const runs = stepsOf(wf, "guard").map((s) => String(s.run ?? ""));
    expect(runs.some((r) => r.includes("node scripts/ci/check-prod-dispatch.mjs"))).toBe(true);
    expect(runs.some((r) => r.includes("node scripts/ci/check-deploy-env.mjs --target prod"))).toBe(true);
    expect(runs.join("\n")).not.toMatch(/\bnpm (ci|install)\b|\bnpx\b/); // guard 只需要 node
    for (const [name, job] of Object.entries<any>(wf.jobs)) if (name !== "guard" && name !== "notify-failure") expect(job.needs, name).toContain("guard");
  });

  it("輸入從環境變數傳給腳本(不直接插入 shell 命令):沒有 ${{ inputs.* }} 出現在 run 字串裡", () => {
    const wf = load("deploy-prod.yml");
    for (const [name, job] of Object.entries<any>(wf.jobs)) for (const s of job.steps ?? []) expect(String(s.run ?? ""), `${name}/${s.name}`).not.toMatch(/\$\{\{\s*inputs\./);
  });
});

describe("deploy-prod.yml:憑證與 staging 隔離", () => {
  const SHARED = new Set(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "SUPABASE_ACCESS_TOKEN", "SUPABASE_CLI_VERSION", "GITHUB_TOKEN"]);
  it("只使用共用的帳號層級憑證與 PROD_ 開頭的 prod 專屬憑證;不會用到 staging 的專案 ref、資料庫密碼、CI_IMPORT_KEY", () => {
    const src = text("deploy-prod.yml");
    const used = [...src.matchAll(/\b(secrets|vars)\.([A-Z0-9_]+)/g)].map((m) => m[2]);
    expect(used.length).toBeGreaterThan(8);
    for (const n of used) {
      // 例外:SUPABASE_PROJECT_REF 與 STAGING_URL 只用來交叉檢查「prod 沒有指到 staging」
      if (n === "SUPABASE_PROJECT_REF" || n === "STAGING_URL") continue;
      expect(SHARED.has(n) || n.startsWith("PROD_"), `不該使用 ${n}`).toBe(true);
    }
    for (const forbidden of ["SUPABASE_DB_PASSWORD", "CI_IMPORT_KEY", "TURNSTILE_SITE_KEY", "SUPABASE_PUBLISHABLE_KEY"]) {
      const bare = [...src.matchAll(new RegExp(`(secrets|vars)\\.${forbidden}\\b`, "g"))];
      expect(bare, `${forbidden} 必須是 PROD_ 版本`).toEqual([]);
    }
  });

  it("staging 的專案 ref 與網址只拿來交叉檢查(guard 的環境變數),後面的部署工作拿不到", () => {
    const wf = load("deploy-prod.yml");
    const guardEnv = JSON.stringify({ ...(wf.jobs.guard.env ?? {}), ...Object.assign({}, ...wf.jobs.guard.steps.map((s: any) => s.env ?? {})) });
    expect(guardEnv).toContain("vars.SUPABASE_PROJECT_REF");
    expect(guardEnv).toContain("vars.STAGING_URL");
    expect(JSON.stringify(wf.jobs["deploy-prod"])).not.toMatch(/vars\.SUPABASE_PROJECT_REF|vars\.STAGING_URL/);
  });
});

describe("deploy-prod.yml:重複 staging 的部署流程,不會悄悄脫節", () => {
  const norm = (s: unknown) => String(s ?? "").replace(/^\s*#.*$/gm, "").replace(/ --env production/g, "").replace(/ --target prod/g, "").replace(/STAGING_URL/g, "URL").replace(/PROD_/g, "").replace(/\s+/g, " ").trim();
  const PROD_ONLY = ["寫入部署摘要"]; // prod 才有的步驟(只寫摘要,不做部署動作)
  it("deploy-prod 的每個部署步驟都對應 deploy-staging 的同名步驟,指令(正規化 --env、PROD_ 之後)完全相同;順序相同", () => {
    const stg = stepsOf(load("deploy.yml"), "deploy-staging");
    const prod = stepsOf(load("deploy-prod.yml"), "deploy-prod");
    const names = prod.map((s) => s.name).filter(Boolean);
    const stgNames = stg.map((s) => s.name).filter(Boolean);
    // 順序:prod 的步驟名稱依序出現在 staging 的步驟名稱裡(prod 可以少數幾個、不可以多出沒有對應的)
    let at = 0;
    for (const n of names) { if (PROD_ONLY.includes(n)) continue; const i = stgNames.indexOf(n, at); expect(i, `prod 的步驟「${n}」在 staging 找不到對應(或順序不同)`).toBeGreaterThanOrEqual(0); at = i + 1; }
    for (const p of prod) {
      if (!p.name || PROD_ONLY.includes(p.name)) continue;
      const s = byName(stg, p.name)!;
      expect(norm(p.run), `步驟「${p.name}」的指令`).toBe(norm(s.run));
      expect(String(p.uses ?? ""), p.name).toBe(String(s.uses ?? ""));
    }
  });

  it("沒有名稱的步驟(npm ci、checkout、setup-node、setup-cli)也一樣:指令與釘選的版本(SHA)與 staging 相同", () => {
    const stg = stepsOf(load("deploy.yml"), "deploy-staging");
    const prod = stepsOf(load("deploy-prod.yml"), "deploy-prod");
    const stgRuns = new Set(stg.filter((s) => !s.name && s.run).map((s) => norm(s.run)));
    for (const p of prod.filter((s) => !s.name && s.run)) expect(stgRuns.has(norm(p.run)), `prod 有 staging 沒有的指令:${p.run}`).toBe(true);
    const stgUses = new Set(stg.filter((s) => s.uses).map((s) => String(s.uses)));
    for (const p of prod.filter((s) => s.uses)) expect(stgUses.has(String(p.uses)), `prod 的 ${p.uses} 與 staging 釘選的版本不同`).toBe(true);
    // verify 工作也一樣
    const sv = stepsOf(load("deploy.yml"), "verify"), pv = stepsOf(load("deploy-prod.yml"), "verify");
    for (const p of pv) { const s = sv.find((x) => (x.name ?? x.run ?? x.uses) === (p.name ?? p.run ?? p.uses)); expect(s, `verify 的步驟 ${p.name ?? p.run ?? p.uses} 在 staging 找不到`).toBeTruthy(); expect(String(p.uses ?? ""), p.name).toBe(String(s.uses ?? "")); expect(norm(p.run), p.name).toBe(norm(s.run)); }
    expect(pv.length, "prod 的 verify 不可以比 staging 少步驟").toBe(sv.length);
  });

  it("prod 比 staging 少的步驟只有:staging 才有的 STAGING_URL 檢查名稱不同的那一類;不可以少了任何「檢查密鑰」「部署 Edge Functions」「部署 Worker」「冒煙測試」", () => {
    const names = stepsOf(load("deploy-prod.yml"), "deploy-prod").map((s) => s.name);
    for (const must of ["檢查 Worker 執行期密鑰是否存在", "檢查 Edge Function 執行期密鑰是否存在", "部署 Edge Functions(目前沒有函式時略過)", "建置前端並部署 Worker 與靜態資產", "冒煙測試"]) expect(names, must).toContain(must);
  });
});

describe("deploy-prod.yml:回滾模式", () => {
  const ALWAYS_DEPLOY_ONLY = ["推送資料庫遷移", "同步設定到資料庫(先輸出 git 與資料庫的差異,再以 git 版本覆蓋)", "匯入題庫(驗證失敗會中止,資料庫不變;圖片重新編碼後上傳到 Supabase Storage)"];
  it("推送遷移、同步設定、匯入題庫只在 mode == deploy 執行;回滾不碰資料庫(資料庫向前相容,不回滾)", () => {
    const steps = stepsOf(load("deploy-prod.yml"), "deploy-prod");
    for (const n of ALWAYS_DEPLOY_ONLY) expect(String(byName(steps, n)?.if ?? ""), n).toBe("env.DEPLOY_MODE == 'deploy'");
  });
  it("Edge Functions、Worker、冒煙測試在兩種模式都執行(沒有 if)", () => {
    const steps = stepsOf(load("deploy-prod.yml"), "deploy-prod");
    for (const n of ["部署 Edge Functions(目前沒有函式時略過)", "建置前端並部署 Worker 與靜態資產", "冒煙測試"]) expect(byName(steps, n)?.if, n).toBeUndefined();
  });
  it("驗證(測試)只在 deploy 模式跑;回滾要快,被回滾的 commit 在當初部署時已經通過驗證", () => {
    const wf = load("deploy-prod.yml");
    expect(String(wf.jobs.verify.if)).toContain("inputs.mode == 'deploy'");
    expect(String(wf.jobs["deploy-prod"].if)).toMatch(/needs\.verify\.result == 'skipped'/);
  });
  it("部署的 commit:checkout 用 inputs.ref(沒有就用觸發的 commit),不保留憑證", () => {
    const wf = load("deploy-prod.yml");
    for (const job of ["verify", "deploy-prod"]) {
      const co = stepsOf(wf, job).find((s) => String(s.uses ?? "").startsWith("actions/checkout"))!;
      expect(co.with.ref).toBe("${{ inputs.ref || github.sha }}");
      expect(co.with["persist-credentials"]).toBe(false);
    }
  });
});

describe("deploy-prod.yml:prod 的 Worker 與 Supabase 專案", () => {
  it("wrangler 部署、列密鑰都帶 --env production;Supabase 的密鑰清單與部署都用 prod 專案 ref", () => {
    const steps = stepsOf(load("deploy-prod.yml"), "deploy-prod");
    expect(String(byName(steps, "建置前端並部署 Worker 與靜態資產").run)).toMatch(/npx wrangler deploy --env production/);
    expect(String(byName(steps, "檢查 Worker 執行期密鑰是否存在").run)).toContain("npx wrangler secret list --env production --format json");
    const env = load("deploy-prod.yml").jobs["deploy-prod"].env;
    expect(env.SUPABASE_PROJECT_REF).toBe("${{ vars.PROD_SUPABASE_PROJECT_REF }}");
    expect(env.CI_IMPORT_KEY).toBe("${{ secrets.PROD_CI_IMPORT_KEY }}");
    expect(env.SUPABASE_DB_PASSWORD).toBe("${{ secrets.PROD_SUPABASE_DB_PASSWORD }}");
    expect(env.PROD_URL).toBe("${{ vars.PROD_URL }}");
  });
  it("冒煙測試打的是 prod 網址", () => {
    expect(String(byName(stepsOf(load("deploy-prod.yml"), "deploy-prod"), "冒煙測試").run)).toContain('"$PROD_URL"');
  });
  it("前端建置帶入 prod 的 Turnstile 網站金鑰與 publishable key(兩者在 prod 都是必要的)", () => {
    const step = byName(stepsOf(load("deploy-prod.yml"), "deploy-prod"), "建置前端並部署 Worker 與靜態資產");
    expect(step.env.VITE_TURNSTILE_SITE_KEY).toBe("${{ vars.PROD_TURNSTILE_SITE_KEY }}");
    expect(String(step.run)).toContain("${{ vars.PROD_SUPABASE_PUBLISHABLE_KEY }}");
  });
  it("失敗通知:只有 notify-failure 有 issues: write,只用 GITHUB_TOKEN,標明 prod", () => {
    const wf = load("deploy-prod.yml");
    const job = wf.jobs["notify-failure"];
    expect(job.permissions).toEqual({ contents: "read", issues: "write" });
    expect(String(job.if)).toMatch(/failure\(\)/);
    const run = job.steps.find((s: any) => s.run);
    expect(run.env.ENV_NAME).toBe("prod");
    expect(JSON.stringify(job)).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
    for (const [n, j] of Object.entries<any>(wf.jobs)) if (n !== "notify-failure") expect(j.permissions ?? {}, n).toEqual({});
  });
});

describe("wrangler.jsonc 的 production 環境(第 27 張)", () => {
  it("有自己的 Worker 名稱、排程、限流綁定;名稱與 staging 不同", () => {
    const w = wrangler();
    const p = w.env?.production;
    expect(p, "找不到 env.production").toBeTruthy();
    expect(p.name).toBe("escape-room-prod");
    expect(p.name).not.toBe(w.name);
    expect(p.main).toBe(w.main);
    expect(p.compatibility_date).toBe(w.compatibility_date);
    expect(p.assets).toEqual(w.assets);
    expect(p.triggers.crons.length).toBe(1);
    expect(p.triggers.crons).toEqual(w.triggers.crons);
  });
  it("限流綁定:名稱與額度和 staging 相同,namespace_id 全部不同(否則 staging 與 prod 共用計數)", () => {
    const w = wrangler(), p = w.env.production;
    expect(p.ratelimits.map((r: any) => r.name)).toEqual(w.ratelimits.map((r: any) => r.name));
    expect(p.ratelimits.map((r: any) => r.simple)).toEqual(w.ratelimits.map((r: any) => r.simple));
    const stgIds = new Set(w.ratelimits.map((r: any) => r.namespace_id));
    for (const r of p.ratelimits) expect(stgIds.has(r.namespace_id), `${r.name} 與 staging 的 namespace_id 相同`).toBe(false);
    expect(new Set(p.ratelimits.map((r: any) => r.namespace_id)).size).toBe(p.ratelimits.length);
  });
  it("production 環境沒有 vars 區塊,也沒有測試專用的設定(REST_URL 等由部署流程帶入)", () => {
    const p = wrangler().env.production;
    expect(p.vars).toBeUndefined();
    expect(JSON.stringify(p)).not.toMatch(/DISABLE_RATE_LIMIT|ENABLE_TEST_ROUTES|supabase\.co/);
  });
});

describe("遷移守門在兩個 verify 工作都執行(回滾相容性的前提)", () => {
  for (const [file, job] of [["deploy.yml", "verify"], ["deploy-prod.yml", "verify"]] as const) {
    it(`${file}:verify 執行 node scripts/ci/check-migrations.mjs,而且在測試(npm test)之前`, () => {
      const runs = stepsOf(load(file), job).map((s) => String(s.run ?? ""));
      const i = runs.findIndex((r) => r.includes("node scripts/ci/check-migrations.mjs"));
      expect(i, "找不到遷移檢查").toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(runs.findIndex((r) => r.trim() === "npm test"));
    });
    it(`${file}:verify 的逾時至少 30 分鐘(完整測試近 1700 個,15 分鐘不夠)`, () => {
      expect(load(file).jobs[job]["timeout-minutes"]).toBeGreaterThanOrEqual(30);
    });
  }
  it("部署成功的摘要提醒更新基準(prod 的 deploy 模式)", () => {
    expect(text("deploy-prod.yml")).toContain("npm run migrations:baseline");
  });
});

describe("wrangler 真的接受 production 環境(--dry-run,不需要任何帳號)", () => {
  const dry = (env: string[]) => spawnSync("npx", ["wrangler", "deploy", "--dry-run", ...env, "--assets", buildWeb(), "--outdir", mkdtempSync(path.join(tmpdir(), "wr-")), "--var", "REST_URL:https://abcdefghijklmnopqrst.supabase.co/rest/v1"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  it("--env production:成功,三個限流綁定與額度和 staging 相同", () => {
    const r = dry(["--env", "production"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    for (const b of ["env.API_LIMITER (600 requests/60s)", "env.CREATE_LIMITER (10 requests/60s)", "env.JOIN_LIMITER (30 requests/60s)"]) expect(r.stdout, b).toContain(b);
  }, 120000);
  it("沒有 --env:staging 的設定照舊(綁定相同)", () => {
    const r = dry([]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("env.API_LIMITER");
  }, 120000);
  it("環境名稱打錯(例如 prod):wrangler 不會悄悄用頂層的 staging 設定,而是失敗並指出沒有這個環境", () => {
    const r = dry(["--env", "prod"]);
    const out = r.stderr + r.stdout;
    expect(r.status, out).not.toBe(0);
    expect(out).toContain('No environment found in configuration with name "prod"');
    expect(out).toContain('["production"]');
  }, 120000);
});

