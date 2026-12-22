// 測試用:匯入真實的 content/packs 時,略過附圖的題庫(資料夾內有 media/)。
// 原因:本機測試堆疊沒有 Supabase Storage,附圖的題庫需要上傳圖片,會讓匯入失敗;
// 而且這些測試驗證的是遊戲規則,不依賴任何附圖題庫。附圖本身另有專門的測試(media-*.test.ts)。
import { cpSync, existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const REAL_PACKS = path.resolve(__dirname, "../../content/packs");

export function packsWithoutImages(dir: string): string {
  const entries = readdirSync(dir, { withFileTypes: true });
  const hasImages = (e: (typeof entries)[number]) => e.isDirectory() && existsSync(path.join(dir, e.name, "media"));
  if (!entries.some(hasImages)) return dir;
  const out = mkdtempSync(path.join(tmpdir(), "packs-noimg-"));
  for (const e of entries) if (!hasImages(e)) cpSync(path.join(dir, e.name), path.join(out, e.name), { recursive: true });
  return out;
}
