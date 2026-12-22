// 讀取所有匯入包並驗證(含圖片的真實內容檢查與重新編碼)。import.mjs 與 gen-media.mjs 共用。
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { parsePack, crossCheck } from "./lib.mjs";
import { loadPackMedia, MEDIA, randomPath } from "./media.mjs";

export function readLimits(root) {
  const cfg = JSON.parse(readFileSync(path.join(root, "config/limits.json"), "utf8"));
  return {
    bounds: { pickMin: cfg.limits.puzzle_pick_min.value, pickMax: cfg.limits.puzzle_pick_max.value, maxSequential: cfg.limits.max_sequential_puzzles.value },
    media: { maxBytes: cfg.limits.media_max_bytes_image.value, maxDimension: cfg.limits.media_max_dimension_image.value },
  };
}

/** 回傳 { entries, processed, errors }。processed:Map<sha256, { data, mime, ext }>(重新編碼後的位元組)。 */
export async function loadPacks(packsDir, root) {
  const errors = [], entries = [];
  const limits = readLimits(root);
  const dirs = readdirSync(packsDir).filter((d) => statSync(path.join(packsDir, d)).isDirectory()).sort();
  const files = dirs.map((d) => path.join(packsDir, d, "pack.yaml")).filter((f) => existsSync(f));
  if (files.length === 0) return { entries, processed: new Map(), errors: [`${packsDir} 底下沒有任何 <題庫>/pack.yaml`] };
  for (const f of files) {
    const rel = path.relative(root, f) || f;
    const { pack, errors: e } = parsePack(readFileSync(f, "utf8"), rel, limits.bounds);
    errors.push(...e);
    if (pack) entries.push({ file: rel, pack, dir: path.dirname(f) });
  }
  const processed = new Map();
  for (const e of entries) {
    const r = await loadPackMedia(e.dir, e.pack, e.file, limits.media);
    errors.push(...r.errors);
    for (const [k, v] of r.processed) processed.set(k, v);
  }
  if (processed.size > MEDIA.maxTotalFiles) errors.push(`圖片檔數 ${processed.size} 超過上限 ${MEDIA.maxTotalFiles}(靜態資產每個版本最多 20,000 個檔案)`);
  if (errors.length === 0) errors.push(...crossCheck(entries));
  return { entries, processed, errors };
}

/** 給 import_content 的內容:圖片補上 CI 產生的隨機儲存與發佈路徑(各 128 位元、互相獨立);已存在的檔案由資料庫重用舊路徑。 */
export function toPayload(pack) {
  return {
    theme: pack.theme,
    puzzles: pack.puzzles.map((p) => {
      const { media, ...rest } = p;
      if (!media) return rest;
      return {
        ...rest,
        media: media.map((m) => ({
          kind: m.kind, source_sha256: m.source_sha256, sha256: m.sha256, mime: m.mime, bytes: m.bytes, width: m.width, height: m.height, alt: m.alt,
          storage_path: `images/${randomPath()}.${m.ext}`, publish_path: `/media/${randomPath()}.${m.ext}`,
        })),
      };
    }),
  };
}
