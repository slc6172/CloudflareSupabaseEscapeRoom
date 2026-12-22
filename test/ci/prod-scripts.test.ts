// 第 27 張:prod 部署的兩個守門腳本(AC-NEW-07)。
//   check-deploy-env.mjs --target prod:prod 的部署憑證與變數都在、格式正確、而且「不是 staging 的」。
//   check-prod-dispatch.mjs:手動觸發的輸入(確認字樣、模式、commit)與觸發來源(只能從 main)。
import { describe, it, expect, beforeAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const run = (script: string, args: string[], env: Record<string, string>, cwd = ROOT) =>
  spawnSync("node", [path.join(ROOT, script), ...args], { cwd, env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" });

const GOOD: Record<string, string> = {
  CLOUDFLARE_API_TOKEN: "cf-token-value", CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  SUPABASE_ACCESS_TOKEN: "sbp_value", SUPABASE_DB_PASSWORD: "db-password-value",
  SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst", CI_IMPORT_KEY: "sb_secret_importkey",
  SUPABASE_CLI_VERSION: "2.122.1", PROD_URL: "https://escape-room-prod.example.workers.dev",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abcdef", TURNSTILE_SITE_KEY: "0x4AAAAAAAxxxxxxxxxxxxx",
  STAGING_SUPABASE_PROJECT_REF: "zyxwvutsrqponmlkjihg", STAGING_URL: "https://escape-room-staging.example.workers.dev",
};
const env = (over: Record<string, string | undefined> = {}) => Object.fromEntries(Object.entries({ ...GOOD, ...over }).filter(([, v]) => v !== undefined)) as Record<string, string>;

describe("check-deploy-env.mjs --target prod", () => {
  it("全部正確 → 0;不輸出任何值", () => {
    const r = run("scripts/ci/check-deploy-env.mjs", ["--target", "prod"], env());
    expect(r.status, r.stderr).toBe(0);
    for (const v of Object.values(GOOD)) expect(r.stdout + r.stderr).not.toContain(v);
  });

  it("每一個必要項目缺少都中止,訊息指出的是 GitHub 上要建立的名稱(PROD_ 版本),不是內部名稱", () => {
    const MAP: Record<string, string> = {
      SUPABASE_PROJECT_REF: "PROD_SUPABASE_PROJECT_REF", SUPABASE_DB_PASSWORD: "PROD_SUPABASE_DB_PASSWORD", CI_IMPORT_KEY: "PROD_CI_IMPORT_KEY",
      PROD_URL: "PROD_URL", SUPABASE_PUBLISHABLE_KEY: "PROD_SUPABASE_PUBLISHABLE_KEY", TURNSTILE_SITE_KEY: "PROD_TURNSTILE_SITE_KEY",
      CLOUDFLARE_API_TOKEN: "CLOUDFLARE_API_TOKEN", CLOUDFLARE_ACCOUNT_ID: "CLOUDFLARE_ACCOUNT_ID", SUPABASE_ACCESS_TOKEN: "SUPABASE_ACCESS_TOKEN", SUPABASE_CLI_VERSION: "SUPABASE_CLI_VERSION",
    };
    for (const [name, shown] of Object.entries(MAP)) {
      for (const val of [undefined, "", "   "]) {
        const r = run("scripts/ci/check-deploy-env.mjs", ["--target", "prod"], env({ [name]: val }));
        expect(r.status, `${name}=${JSON.stringify(val)}`).toBe(1);
        expect(r.stderr, name).toContain(shown);
      }
    }
  });

  it("格式檢查:專案 ref 要 20 碼小寫英數;網址要 https;publishable key 要 sb_publishable_ 開頭;Turnstile 網站金鑰要 0x 開頭;CLI 版本要 X.Y.Z", () => {
    for (const [name, bad] of [["SUPABASE_PUBLISHABLE_KEY", "sb_publishable_x\"; echo pwned #"], ["SUPABASE_PROJECT_REF", "short"], ["SUPABASE_PROJECT_REF", "ABCDEFGHIJKLMNOPQRST"], ["PROD_URL", "http://x.example"], ["PROD_URL", "x.example"],
      ["SUPABASE_PUBLISHABLE_KEY", "sb_secret_oops"], ["SUPABASE_PUBLISHABLE_KEY", "eyJhbGciOi"], ["TURNSTILE_SITE_KEY", "not-a-site-key"], ["SUPABASE_CLI_VERSION", "latest"], ["SUPABASE_CLI_VERSION", "v2.1.0"]]) {
      const r = run("scripts/ci/check-deploy-env.mjs", ["--target", "prod"], env({ [name]: bad }));
      expect(r.status, `${name}=${bad}`).toBe(1);
      expect(r.stderr + r.stdout).not.toContain(bad === "short" ? "\u0000" : bad.length > 6 ? bad : "\u0000");
    }
  });

  it("secret key 不可以放在 publishable key 的位置(最常見的接錯)", () => {
    const r = run("scripts/ci/check-deploy-env.mjs", ["--target", "prod"], env({ SUPABASE_PUBLISHABLE_KEY: "sb_secret_abc" }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("publishable");
  });

  it("prod 不可以指到 staging:專案 ref 相同、網址相同(忽略大小寫與結尾斜線)都中止", () => {
    let r = run("scripts/ci/check-deploy-env.mjs", ["--target", "prod"], env({ SUPABASE_PROJECT_REF: GOOD.STAGING_SUPABASE_PROJECT_REF }));
    expect(r.status).toBe(1); expect(r.stderr).toMatch(/staging/);
    r = run("scripts/ci/check-deploy-env.mjs", ["--target", "prod"], env({ PROD_URL: GOOD.STAGING_URL.toUpperCase() + "/" }));
    expect(r.status).toBe(1); expect(r.stderr).toMatch(/staging/);
  });

  it("沒有 --target 時維持原本 staging 的行為(需要 STAGING_URL,不要求 prod 的項目)", () => {
    const r = run("scripts/ci/check-deploy-env.mjs", [], { CLOUDFLARE_API_TOKEN: "a", CLOUDFLARE_ACCOUNT_ID: "b", SUPABASE_ACCESS_TOKEN: "c", SUPABASE_DB_PASSWORD: "d", SUPABASE_PROJECT_REF: "e", STAGING_URL: "https://f", CI_IMPORT_KEY: "g", SUPABASE_CLI_VERSION: "2.1.0" });
    expect(r.status, r.stderr).toBe(0);
    const r2 = run("scripts/ci/check-deploy-env.mjs", ["--target", "nope"], GOOD);
    expect(r2.status).toBe(2);
  });
});

describe("check-prod-dispatch.mjs", () => {
  let repo = "", c1 = "", c2 = "", c3 = "", side = "";
  const git = (...a: string[]) => { const r = spawnSync("git", a, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "disp-"));
    git("init", "-q", "-b", "main");
    for (const [i, n] of ["a", "b", "c"].entries()) { git("commit", "-q", "--allow-empty", "-m", n); if (i === 0) c1 = git("rev-parse", "HEAD"); if (i === 1) c2 = git("rev-parse", "HEAD"); }
    c3 = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "side", c1); git("commit", "-q", "--allow-empty", "-m", "side"); side = git("rev-parse", "HEAD"); git("checkout", "-q", "main");
  });
  const go = (over: Record<string, string>) => run("scripts/ci/check-prod-dispatch.mjs", [], { INPUT_CONFIRM: "prod", INPUT_MODE: "deploy", INPUT_REF: "", GITHUB_REF: "refs/heads/main", GITHUB_SHA: c3, GUARD_MAIN_REF: "main", ...over }, repo);

  it("deploy:確認字樣 prod、從 main 觸發、沒有指定 ref → 通過", () => { const r = go({}); expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("deploy"); });
  it("確認字樣不是剛好 prod(空、大小寫、前後空白、staging)→ 中止", () => { for (const c of ["", "PROD", " prod", "prod ", "production", "staging", "yes"]) expect(go({ INPUT_CONFIRM: c }).status, JSON.stringify(c)).toBe(1); });
  it("模式不是 deploy 或 rollback → 中止", () => { for (const m of ["", "DEPLOY", "redeploy", "rollback "]) expect(go({ INPUT_MODE: m }).status, JSON.stringify(m)).toBe(1); });
  it("只能從 main 觸發:其他分支、tag、空的來源 → 中止(避免把沒審核的分支部署到 prod)", () => { for (const r of ["refs/heads/side", "refs/heads/main2", "refs/tags/v1", ""]) expect(go({ GITHUB_REF: r }).status, r).toBe(1); });
  it("deploy 不接受指定別的 commit(舊的 commit 要用 rollback):ref 必須空白或等於觸發的 commit", () => {
    expect(go({ INPUT_REF: c3 }).status).toBe(0);
    expect(go({ INPUT_REF: c2 }).status).toBe(1);
  });
  it("deploy:觸發的 commit 必須在 main 上(不在 → 中止)", () => { expect(go({ GITHUB_SHA: side }).status).toBe(1); });
  it("rollback:必須指定 ref,是 40 碼十六進位,存在,而且是 main 的祖先、不是最新的那一個 → 通過", () => {
    const r = go({ INPUT_MODE: "rollback", INPUT_REF: c2 }); expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain(c2.slice(0, 7));
    expect(go({ INPUT_MODE: "rollback", INPUT_REF: c1 }).status).toBe(0);
  });
  it("rollback 的 ref 不合格 → 中止:空、縮寫、非十六進位、不存在、不在 main 上、等於最新的 commit", () => {
    for (const ref of ["", c2.slice(0, 12), "z".repeat(40), "0".repeat(40), side, c3, c2.toUpperCase()]) expect(go({ INPUT_MODE: "rollback", INPUT_REF: ref }).status, ref).toBe(1);
  });
  it("輸入裡的特殊字元不會被當成命令執行(腳本只從環境變數讀)", () => {
    const r = go({ INPUT_CONFIRM: "prod; touch /tmp/pwned-27", INPUT_REF: "$(touch /tmp/pwned-27)" });
    expect(r.status).toBe(1);
    expect(spawnSync("test", ["-e", "/tmp/pwned-27"]).status).not.toBe(0);
  });
});
