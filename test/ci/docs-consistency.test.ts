// 部署手冊與程式不可漂移:程式要求的每一個設定名稱都必須寫在手冊裡;手冊不可要求編輯已不存在的設定。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

describe("部署手冊與程式一致", () => {
  const manual = read("docs/deployment-manual.md");
  const envScript = read("scripts/ci/check-deploy-env.mjs");
  const names = [...envScript.matchAll(/"([A-Z][A-Z0-9_]{3,})"/g)].map((m) => m[1]);

  it("check-deploy-env 要求的每個名稱都寫在手冊裡", () => {
    expect(names.length).toBeGreaterThanOrEqual(8);
    for (const n of names) expect(manual, n).toContain(n);
  });

  it("手冊不再要求編輯 wrangler.jsonc 的 REST_URL(它由 SUPABASE_PROJECT_REF 自動帶入)", () => {
    expect(manual).not.toContain("REST_URL");
  });

  it("手冊說明如何查 Supabase CLI 版本,且要求固定版本", () => {
    expect(manual).toContain("supabase --version");
    expect(manual).toMatch(/X\.Y\.Z/);
  });

  it("Worker 的執行期密鑰名稱(deploy/required-secrets.json)都寫在手冊裡", () => {
    const required = JSON.parse(read("deploy/required-secrets.json"));
    for (const n of [...required.worker, ...required.functions]) expect(manual, n).toContain(n);
  });

  it("第 11 張:Turnstile 與 PIN pepper 是必要的執行期密鑰,runtime-secrets.md 與手冊都有寫", () => {
    const required = JSON.parse(read("deploy/required-secrets.json"));
    expect(required.worker).toContain("TURNSTILE_SECRET_KEY");
    expect(required.functions).toContain("PIN_PEPPER");
    const runtime = read("docs/runtime-secrets.md");
    for (const n of ["TURNSTILE_SECRET_KEY", "PIN_PEPPER", "TURNSTILE_SITE_KEY"]) {
      expect(runtime, `${n}(runtime-secrets.md 的表格列)`).toMatch(new RegExp(`\\|\\s*\`${n}\`\\s*\\|`));
      expect(manual, n).toContain(n);
    }
  });

  it("官方 Turnstile 測試金鑰只出現在文件(給第一次部署用),不出現在程式與設定中", () => {
    const manual2 = manual + read("docs/runtime-secrets.md");
    expect(manual2).toContain("1x00000000000000000000AA");
    for (const f of ["wrangler.jsonc", ".github/workflows/deploy.yml", "deploy/required-secrets.json"]) {
      expect(read(f), f).not.toContain("1x00000000000000000000AA");
    }
  });
});
