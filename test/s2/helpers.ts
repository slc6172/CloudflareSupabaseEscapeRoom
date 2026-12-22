// S2 測試輔助:建立匯入包、執行匯入器、觀察資料庫。
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restUrl, serviceJwt, sql, rpc } from "../support/stack";
import { REAL_PACKS, packsWithoutImages } from "../support/real-packs";

export const ROOT = path.resolve(__dirname, "../..");

export interface PuzzleSpec { id: string; q?: string; a?: string; extra?: string }
/** 產生一份匯入包的 YAML。答案以「原始文字」放入,測試可以自己決定有沒有加引號。 */
export function packYaml(o: { id?: string; name?: string; description?: string; mode?: string; pick?: number | string | null; puzzles: PuzzleSpec[]; themeExtra?: string }): string {
  const lines = [
    "theme:",
    `  id: ${o.id ?? "t1"}`,
    `  name: ${o.name ?? "測試題庫"}`,
    `  description: ${o.description ?? "給測試用的題庫"}`,
    `  mode: ${o.mode ?? "random"}`,
  ];
  if (o.pick !== null) lines.push(`  pick: ${o.pick ?? 2}`);
  if (o.themeExtra) lines.push(o.themeExtra);
  lines.push("puzzles:");
  for (const p of o.puzzles) {
    lines.push(`  - id: ${p.id}`);
    lines.push(`    question: ${p.q ?? `"題目 ${p.id}"`}`);
    if (p.a !== undefined) lines.push(`    answer: ${p.a}`);
    else lines.push(`    answer: "ans-${p.id}"`);
    if (p.extra) lines.push(p.extra);
  }
  return lines.join("\n") + "\n";
}

/** 把 {資料夾名: YAML 文字} 寫成一個暫存的 packs 目錄。 */
export function makePacks(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "packs-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, "pack.yaml"), text);
  }
  return dir;
}

const env = () => ({ PATH: process.env.PATH!, REST_URL: restUrl(), CI_IMPORT_KEY: serviceJwt() });
// 匯入真實的 content/packs 時略過附圖的題庫(本機沒有 Storage);其他資料夾原樣使用。
export const runImport = (packsDir: string, extra: string[] = [], envOverride: Record<string, string> = {}) =>
  spawnSync("node", [path.join(ROOT, "scripts/content/import.mjs"), "--packs", path.resolve(packsDir) === REAL_PACKS ? packsWithoutImages(packsDir) : packsDir, ...extra], { cwd: ROOT, encoding: "utf8", env: { ...env(), ...envOverride } });
export const runThemes = (out: string) =>
  spawnSync("node", [path.join(ROOT, "scripts/content/gen-themes.mjs"), "--out", out], { cwd: ROOT, encoding: "utf8", env: env() });

export const resetContent = () => {
  const r = sql("truncate puzzle_versions, puzzles, themes cascade");
  if (r.status !== 0) throw new Error("清空內容失敗:" + r.err);
};
/** 資料庫內容快照:主題、題目、版本的筆數。 */
export const counts = () => sql("select (select count(*) from themes) || ',' || (select count(*) from puzzles) || ',' || (select count(*) from puzzle_versions)").out;
export const listThemes = async () => (await rpc("list_themes")).json as any[];
