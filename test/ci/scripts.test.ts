// 第 05 張:部署流程用到的腳本(密鑰存在檢查、環境檢查、冒煙測試)與遷移檔命名。
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { baseUrl, stopRest, startRest } from "../support/stack";

const ROOT = path.resolve(__dirname, "../..");
const run = (script: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
  spawnSync("node", [path.join(ROOT, "scripts/ci", script), ...args], {
    cwd: ROOT, input: opts.input, encoding: "utf8",
    env: { PATH: process.env.PATH!, ...(opts.env ?? {}) },
  });

describe("check-required-secrets(AC-NEW-07:缺少執行期密鑰就中止)", () => {
  const required = JSON.parse(readFileSync(path.join(ROOT, "deploy/required-secrets.json"), "utf8"));

  it("所有必要密鑰都存在 → 成功", () => {
    const names = required.worker.map((name: string) => ({ name, type: "secret_text" }));
    const r = run("check-required-secrets.mjs", ["worker"], { input: JSON.stringify(names) });
    expect(r.status, r.stderr).toBe(0);
  });

  it("缺少任何一個 → 中止並指出缺少的名稱", () => {
    const r = run("check-required-secrets.mjs", ["worker"], { input: JSON.stringify([]) });
    expect(r.status).toBe(1);
    for (const name of required.worker) expect(r.stderr).toContain(name);
  });

  it("輸出只含名稱,不含輸入裡的任何值", () => {
    const input = JSON.stringify([{ name: "UNRELATED", value: "super-secret-digest-123" }]);
    const r = run("check-required-secrets.mjs", ["worker"], { input });
    expect(r.stdout + r.stderr).not.toContain("super-secret-digest-123");
  });

  it("同時接受物件陣列與字串陣列兩種格式", () => {
    const r = run("check-required-secrets.mjs", ["worker"], { input: JSON.stringify(required.worker) });
    expect(r.status, r.stderr).toBe(0);
  });

  it("輸入不是合法 JSON 或目標未知 → 失敗(不可默默通過)", () => {
    expect(run("check-required-secrets.mjs", ["worker"], { input: "not json" }).status).toBe(1);
    expect(run("check-required-secrets.mjs", ["nope"], { input: "[]" }).status).toBe(2);
  });
});

describe("check-deploy-env", () => {
  const all = {
    CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", SUPABASE_ACCESS_TOKEN: "t",
    SUPABASE_DB_PASSWORD: "p", SUPABASE_PROJECT_REF: "ref", STAGING_URL: "https://x.workers.dev",
    CI_IMPORT_KEY: "k", SUPABASE_CLI_VERSION: "2.122.1",
  };
  it("全部設定 → 成功", () => {
    expect(run("check-deploy-env.mjs", [], { env: all }).status).toBe(0);
  });
  it("缺少任何一項 → 中止,只列名稱不印值", () => {
    const { SUPABASE_DB_PASSWORD: _omit, ...partial } = { ...all, CLOUDFLARE_API_TOKEN: "tok-should-not-print" };
    const r = run("check-deploy-env.mjs", [], { env: partial });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SUPABASE_DB_PASSWORD");
    expect(r.stdout + r.stderr).not.toContain("tok-should-not-print");
  });
  it("缺少 CI_IMPORT_KEY(設定同步用的具名 secret key)→ 中止,只列名稱", () => {
    const { CI_IMPORT_KEY: _omit, ...partial } = { ...all, SUPABASE_ACCESS_TOKEN: "sbp-should-not-print" };
    const r = run("check-deploy-env.mjs", [], { env: partial });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CI_IMPORT_KEY");
    expect(r.stdout + r.stderr).not.toContain("sbp-should-not-print");
  });
  it("SUPABASE_CLI_VERSION 缺少、填 latest 或格式不對 → 中止並說明怎麼查", () => {
    for (const bad of [undefined, "", "latest", "v2.122.1", "2.122", "2.x", "^2.0.0"]) {
      const env: Record<string, string> = { ...all };
      if (bad === undefined) delete (env as any).SUPABASE_CLI_VERSION; else env.SUPABASE_CLI_VERSION = bad;
      const r = run("check-deploy-env.mjs", [], { env });
      expect(r.status, String(bad)).toBe(1);
      expect(r.stderr, String(bad)).toContain("SUPABASE_CLI_VERSION");
    }
  });
  it("SUPABASE_CLI_VERSION 是 X.Y.Z 格式 → 接受", () => {
    for (const ok of ["2.122.1", "3.0.0", "10.20.30"]) {
      expect(run("check-deploy-env.mjs", [], { env: { ...all, SUPABASE_CLI_VERSION: ok } }).status, ok).toBe(0);
    }
  });
  it("空字串視為未設定", () => {
    expect(run("check-deploy-env.mjs", [], { env: { ...all, STAGING_URL: "" } }).status).toBe(1);
  });

  // mycr F-01:公開值的格式。SUPABASE_PUBLISHABLE_KEY 會以明文放進 Worker 變數,並經 /api/v1/realtime-token 交給每位玩家的瀏覽器;
  // 誤填成 sb_secret_(最常見的接錯)等於把資料庫的最高權限金鑰送給所有人,所以 staging 也要和 prod 一樣擋下。
  it("SUPABASE_PUBLISHABLE_KEY 填成 secret key、不是 sb_publishable_ 開頭、或含 shell 特殊字元 → 中止,不印出值", () => {
    for (const bad of ["sb_secret_abcdef", "eyJhbGciOiJIUzI1NiJ9", "sb_publishable_x\"; echo pwned #", "sb_publishable_a b", "sb_publishable_$(id)"]) { // gitleaks:allow 測試用的假字串,不是密鑰
      const r = run("check-deploy-env.mjs", [], { env: { ...all, SUPABASE_PUBLISHABLE_KEY: bad } });
      expect(r.status, bad).toBe(1);
      expect(r.stderr, bad).toContain("SUPABASE_PUBLISHABLE_KEY");
      expect(r.stdout + r.stderr, bad).not.toContain(bad);
    }
  });
  it("SUPABASE_PUBLISHABLE_KEY 沒設定(選用)或是正確的 publishable key → 通過", () => {
    expect(run("check-deploy-env.mjs", [], { env: all }).status).toBe(0);
    expect(run("check-deploy-env.mjs", [], { env: { ...all, SUPABASE_PUBLISHABLE_KEY: "" } }).status).toBe(0);
    expect(run("check-deploy-env.mjs", [], { env: { ...all, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_AbC-123_x" } }).status).toBe(0); // gitleaks:allow 測試用的假字串,不是密鑰
  });
  it("TURNSTILE_SITE_KEY 格式不對 → 中止;沒設定仍然通過(選用)", () => {
    for (const bad of ["not-a-site-key", "0x4AAAA\"; echo pwned #", "sb_secret_abc"]) {
      const r = run("check-deploy-env.mjs", [], { env: { ...all, TURNSTILE_SITE_KEY: bad } });
      expect(r.status, bad).toBe(1);
      expect(r.stderr, bad).toContain("TURNSTILE_SITE_KEY");
      expect(r.stdout + r.stderr, bad).not.toContain(bad);
    }
    expect(run("check-deploy-env.mjs", [], { env: { ...all, TURNSTILE_SITE_KEY: "" } }).status).toBe(0);
  });
  it("Turnstile 官方測試金鑰(永遠通過)→ 仍然部署,但輸出警告,而且不印出金鑰;真的金鑰沒有警告", () => {
    for (const testKey of ["1x00000000000000000000AA", "2x00000000000000000000AB", "3x00000000000000000000FF"]) {
      const r = run("check-deploy-env.mjs", [], { env: { ...all, TURNSTILE_SITE_KEY: testKey } });
      expect(r.status, testKey).toBe(0);
      expect(r.stdout, testKey).toContain("::warning::");
      expect(r.stdout + r.stderr, testKey).not.toContain(testKey);
    }
    const real = run("check-deploy-env.mjs", [], { env: { ...all, TURNSTILE_SITE_KEY: "0x4AAAAAAAxxxxxxxxxxxxx" } });
    expect(real.status, real.stderr).toBe(0);
    expect(real.stdout).not.toContain("::warning::");
  });
});

describe("冒煙測試腳本(AC-NEW-06)", () => {
  it("對健康的環境成功", () => {
    const r = run("smoke.mjs", [baseUrl()], { env: { SMOKE_RETRY_MS: "0" } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
  it("資料庫不可用時失敗", () => {
    stopRest();
    try {
      const r = run("smoke.mjs", [baseUrl()], { env: { SMOKE_RETRY_MS: "0", SMOKE_ATTEMPTS: "1" } });
      expect(r.status).toBe(1);
    } finally { startRest(); }
  });
  it("網址無法連線時失敗", () => {
    const r = run("smoke.mjs", ["http://127.0.0.1:1"], { env: { SMOKE_RETRY_MS: "0", SMOKE_ATTEMPTS: "1" } });
    expect(r.status).toBe(1);
  });
  it("未提供網址 → 失敗", () => {
    expect(run("smoke.mjs", [], {}).status).toBe(2);
  });
});

describe("遷移檔命名", () => {
  it("符合 Supabase CLI 的 <14 位時間戳>_<名稱>.sql,否則 db push 會略過", () => {
    const files = readdirSync(path.join(ROOT, "supabase/migrations"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f, f).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
  });
});

describe("執行期密鑰清單與文件一致", () => {
  const required = JSON.parse(readFileSync(path.join(ROOT, "deploy/required-secrets.json"), "utf8"));
  const docs = readFileSync(path.join(ROOT, "docs/runtime-secrets.md"), "utf8");
  it("Worker 需要 SECRET_KEY 與 IP_HASH_SECRET(安全事件的 IP 雜湊主密鑰)", () => {
    expect(required.worker).toEqual(expect.arrayContaining(["SECRET_KEY", "IP_HASH_SECRET"]));
  });
  it("清單裡的每一個密鑰都有寫在 docs/runtime-secrets.md", () => {
    for (const name of [...required.worker, ...required.functions]) expect(docs, name).toContain(name);
  });
  it("缺少 IP_HASH_SECRET 時部署前檢查會中止", () => {
    const only = required.worker.filter((n: string) => n !== "IP_HASH_SECRET").map((name: string) => ({ name }));
    const r = run("check-required-secrets.mjs", ["worker"], { input: JSON.stringify(only) });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("IP_HASH_SECRET");
  });
});
