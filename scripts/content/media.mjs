// 匯入包附檔(圖片)的驗證與重新編碼(第 19 張,SPEC §5、§6)。只在 CI 執行。
// 原則:
//  - 先看檔頭(魔術位元組)再交給解碼器:SVG、GIF、PDF 等根本不會進入 sharp(也就不會被解析)。
//  - 內容與副檔名必須一致;尺寸、動畫、解碼錯誤、大小一律「整份匯入包失敗」,不悄悄略過。
//  - 一律重新編碼:去除 EXIF、GPS、色彩設定檔與檔案尾端多餘的位元組(多語言檔案),方向轉正。
import sharp from "sharp";
import { readFileSync, readdirSync, existsSync, lstatSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

export const MEDIA = {
  perPuzzle: 4,
  altMax: 200,
  fileRe: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  maxInputBytes: 20 * 1024 * 1024, // 原始檔上限(防止解壓縮炸彈與過大的輸入);重新編碼後另有 media_max_bytes_image
  maxInputPixels: 50_000_000,
  maxTotalFiles: 10000, // 靜態資產每版本 20,000 檔的平台上限;留一半給前端與其他檔案
};
const FORMATS = {
  png: { label: "PNG", mime: "image/png", ext: "png", exts: [".png"] },
  jpeg: { label: "JPEG", mime: "image/jpeg", ext: "jpg", exts: [".jpg", ".jpeg"] },
  webp: { label: "WebP", mime: "image/webp", ext: "webp", exts: [".webp"] },
};
const ALLOWED_EXTS = Object.values(FORMATS).flatMap((f) => f.exts);

export const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
export const randomPath = () => randomBytes(16).toString("hex"); // 128 位元

/** 以檔頭判斷格式(只認 PNG、JPEG、WebP);其餘回傳 null。 */
export function sniff(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

/**
 * 驗證並重新編碼一張圖。回傳 { error } 或 { data, mime, ext, bytes, sha256, sourceSha256, width, height }。
 * limits:{ maxBytes, maxDimension }(來自 config/limits.json 的 media_max_bytes_image、media_max_dimension_image)。
 */
export async function processImage(buf, fileName, limits) {
  const ext = path.extname(fileName).toLowerCase();
  if (!ALLOWED_EXTS.includes(ext)) return { error: `副檔名 ${ext || "(沒有)"} 不允許;只接受 .png、.jpg、.jpeg、.webp(SVG、GIF 等一律不接受)` };
  if (buf.length === 0) return { error: "檔案是空的" };
  if (buf.length > MEDIA.maxInputBytes) return { error: `原始檔 ${(buf.length / 1048576).toFixed(1)} MB 太大(上限 ${MEDIA.maxInputBytes / 1048576} MB)` };
  const kind = sniff(buf);
  if (!kind) return { error: "格式不符:內容不是 PNG、JPEG 或 WebP(SVG、GIF、PDF 等一律不接受;不能只改副檔名)" };
  const fmt = FORMATS[kind];
  if (!fmt.exts.includes(ext)) return { error: `副檔名是 ${ext},但內容其實是 ${fmt.label};請改成正確的副檔名(內容為準)` };

  let meta;
  try {
    meta = await sharp(buf, { limitInputPixels: MEDIA.maxInputPixels, animated: true }).metadata();
  } catch (e) {
    return { error: `無法解碼(檔案損毀或不是有效的 ${fmt.label}):${String(e.message).split("\n")[0]}` };
  }
  if (meta.format !== kind) return { error: `內容檢查不符:檔頭是 ${fmt.label},解碼器判定為 ${meta.format}` };
  if ((meta.pages ?? 1) > 1) return { error: "動畫圖片不支援(請提供單張靜態圖)" };
  const swap = meta.orientation && meta.orientation >= 5; // EXIF 方向 5 到 8 會把寬高對調
  const w0 = swap ? meta.height : meta.width, h0 = swap ? meta.width : meta.height;
  if (!w0 || !h0) return { error: "讀不到圖片尺寸" };
  if (Math.max(w0, h0) > limits.maxDimension) return { error: `尺寸 ${w0}×${h0} 超過上限:長邊最多 ${limits.maxDimension} 像素(px)` };

  let out, info;
  try {
    let pipeline = sharp(buf, { limitInputPixels: MEDIA.maxInputPixels }).rotate(); // 依 EXIF 方向轉正;輸出不帶任何中繼資料
    if (meta.space === "cmyk") pipeline = pipeline.toColourspace("srgb");
    if (kind === "png") pipeline = pipeline.png({ compressionLevel: 9, adaptiveFiltering: true });
    else if (kind === "jpeg") pipeline = pipeline.jpeg({ quality: 88, mozjpeg: true });
    else pipeline = pipeline.webp({ quality: 88 });
    ({ data: out, info } = await pipeline.toBuffer({ resolveWithObject: true }));
  } catch (e) {
    return { error: `無法解碼(檔案損毀或不完整):${String(e.message).split("\n")[0]}` };
  }
  if (out.length > limits.maxBytes) return { error: `重新編碼後大小 ${(out.length / 1024).toFixed(0)} KB 超過上限 ${(limits.maxBytes / 1024).toFixed(0)} KB(請縮小尺寸或降低品質後再放進匯入包)` };
  return { data: out, mime: fmt.mime, ext: fmt.ext, bytes: out.length, sha256: sha256Hex(out), sourceSha256: sha256Hex(buf), width: info.width, height: info.height };
}

/**
 * 載入一份匯入包的所有圖片:逐張驗證與重新編碼,並檢查孤兒檔。
 * 回傳 { errors, processed },processed 是 Map<sha256, { data, mime, ext }>(供上傳與產生靜態資產)。
 * 副作用:成功時把每題的 media 補上處理結果(不含 data)。
 */
export async function loadPackMedia(packDir, pack, relLabel, limits) {
  const errors = [], processed = new Map();
  const mediaDir = path.join(packDir, "media");
  const referenced = new Set();
  const cache = new Map(); // file → 處理結果(多題共用同一個檔案只處理一次)
  for (const puz of pack.puzzles) {
    if (!puz.media) continue;
    const label = `題目 ${puz.id}`;
    const items = [];
    for (const m of puz.media) {
      referenced.add(m.file);
      const full = path.join(mediaDir, m.file);
      if (!existsSync(full)) { errors.push(`${relLabel}: ${label}:找不到圖片檔 media/${m.file}`); continue; }
      const st = lstatSync(full);
      if (!st.isFile()) { errors.push(`${relLabel}: ${label}:media/${m.file} 必須是一般檔案(不可是資料夾或符號連結)`); continue; }
      let r = cache.get(m.file);
      if (!r) { r = await processImage(readFileSync(full), m.file, limits); cache.set(m.file, r); }
      if (r.error) { errors.push(`${relLabel}: ${label}:圖片 ${m.file}:${r.error}`); continue; }
      processed.set(r.sha256, { data: r.data, mime: r.mime, ext: r.ext });
      items.push({ kind: m.kind, file: m.file, alt: m.alt, mime: r.mime, ext: r.ext, bytes: r.bytes, sha256: r.sha256, source_sha256: r.sourceSha256, width: r.width, height: r.height });
    }
    puz.media = items;
  }
  // 孤兒檔:media/ 內沒有被任何題目引用的東西(包含子資料夾與隱藏檔)一律拒絕。
  if (existsSync(mediaDir)) {
    const orphans = readdirSync(mediaDir).filter((n) => !referenced.has(n)).sort();
    if (orphans.length > 0) errors.push(`${relLabel}: media/ 內有 ${orphans.length} 個沒有被任何題目引用的檔案(未被引用的檔案一律拒絕):${orphans.join("、")}`);
  }
  return { errors, processed };
}
