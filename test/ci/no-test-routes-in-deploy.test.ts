// 測試專用路由只能由測試以 --var 開啟;部署設定與工作流程裡不可出現。
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
describe("部署設定不含測試路由開關", () => {
  it("wrangler.jsonc 與工作流程都沒有 DISABLE_RATE_LIMIT(只供測試關閉 IP 煞車)", () => {
    expect(readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8")).not.toContain("DISABLE_RATE_LIMIT");
    const dir = path.join(ROOT, ".github/workflows");
    for (const f of readdirSync(dir)) expect(readFileSync(path.join(dir, f), "utf8"), f).not.toContain("DISABLE_RATE_LIMIT");
  });
  it("wrangler.jsonc 沒有 ENABLE_TEST_ROUTES", () => {
    expect(readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8")).not.toContain("ENABLE_TEST_ROUTES");
  });
  it("所有工作流程沒有 ENABLE_TEST_ROUTES", () => {
    const dir = path.join(ROOT, ".github/workflows");
    const files = readdirSync(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(readFileSync(path.join(dir, f), "utf8"), f).not.toContain("ENABLE_TEST_ROUTES");
  });
  it("wrangler.jsonc 不含任何專案專屬的網址:REST_URL 由部署流程自動帶入", () => {
    const text = readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
    expect(text).not.toContain("REST_URL");
    expect(text).not.toMatch(/supabase\.co/);
  });
});
