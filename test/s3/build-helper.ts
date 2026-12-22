// 第 24 張:測試用的前端建置。每個測試檔建置一次到暫存資料夾(不依賴根目錄 dist 是否是最新的)。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
let built: string | null = null;

/** 建置前端到暫存資料夾並回傳路徑(同一個行程內只建置一次)。 */
export function buildWeb(): string {
  if (built) return built;
  const out = mkdtempSync(path.join(tmpdir(), "web-build-"));
  const r = spawnSync("npm", ["run", "build:web", "--", "--outDir", out, "--emptyOutDir"], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`前端建置失敗:\n${r.stdout}\n${r.stderr}`);
  built = out;
  return out;
}

export const walkFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walkFiles(p) : [p];
  });

export const readText = (p: string) => readFileSync(p, "utf8");
