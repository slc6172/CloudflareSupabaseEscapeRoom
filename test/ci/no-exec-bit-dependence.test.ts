// 專案可能經由 ZIP、網頁上傳或 Windows 檔案系統取得,檔案的「可執行」權限會遺失。
// 因此測試輔助與工作流程不可依賴 .sh 檔的執行權限:一律用 bash 明確執行。
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

describe("不依賴 .sh 的執行權限", () => {
  it("測試輔助程式不會直接把 .sh 當成可執行檔(execFileSync / spawnSync / spawn 的第一個參數)", () => {
    const files = walk(path.join(ROOT, "test")).filter((f) => f.endsWith(".ts") && !f.includes("/ci/"));
    expect(files.length).toBeGreaterThan(3);
    const direct = /(execFileSync|spawnSync|spawn|execFile)\(\s*(path\.join\([^)]*\.sh["'`][^)]*\)|["'`][^"'`]*\.sh["'`])/;
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(direct);
  });

  it("工作流程以 bash 執行 .sh", () => {
    const wf = readFileSync(path.join(ROOT, ".github/workflows/deploy.yml"), "utf8");
    for (const line of wf.split("\n")) {
      if (/\.sh\b/.test(line) && !line.trim().startsWith("#")) expect(line, line).toMatch(/\bbash\s+\S*\.sh/);
    }
  });
});
