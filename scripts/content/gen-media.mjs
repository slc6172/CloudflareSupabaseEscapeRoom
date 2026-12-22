#!/usr/bin/env node
// 用法:REST_URL=... CI_IMPORT_KEY=... [STORAGE_URL=...] node scripts/content/gen-media.mjs [--packs content/packs] [--out web/public/media]
// 把所有題目的圖片寫成 Worker 靜態資產:檔名就是發佈路徑(/media/<隨機 128 位元>.<副檔名>)的最後一段。
// 來源:本機匯入包重新編碼後的位元組(雜湊相符時);否則(被新版本取代、但進行中的房間還在用的舊圖)從 Storage 下載正本並核對雜湊。
// 在 import.mjs 之後、建置前端之前執行(前端建置會把 web/public 複製到 dist)。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPacks } from "./pipeline.mjs";
import { callRpc } from "./rest.mjs";
import { sha256Hex } from "./media.mjs";
import { storageConfig, downloadObject } from "./storage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "../..");
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : dflt; };
const packsDir = path.resolve(arg("--packs", path.join(root, "content/packs")));
const outDir = path.resolve(arg("--out", path.join(root, "web/public/media")));
const fail = (m) => { console.error(m); process.exit(1); };
const restUrl = process.env.REST_URL?.replace(/\/+$/, "");
const key = process.env.CI_IMPORT_KEY;
if (!restUrl) fail("缺少環境變數 REST_URL");
if (!key) fail("缺少環境變數 CI_IMPORT_KEY");

// 平台上限:靜態資產單檔 25 MiB;每個 Worker 版本最多 20,000 個檔案(前端與其他檔案也算,所以圖片留 500 個的餘裕)。
// 旗標只供診斷與測試調低。
const FILE_MAX = Number(arg("--max-file-bytes", String(25 * 1024 * 1024)));
const COUNT_MAX = Number(arg("--max-files", String(19500)));

const { processed, errors } = await loadPacks(packsDir, root);
if (errors.length > 0) { for (const e of errors) console.error(e); fail(`匯入包驗證未通過(${errors.length} 個問題)`); }

let rows;
try { rows = await callRpc(restUrl, key, "list_media_assets"); } catch (e) { fail(e.message); }
if (rows.length > COUNT_MAX) fail(`圖片檔數 ${rows.length} 超過靜態資產檔數上限 ${COUNT_MAX}(平台每個版本最多 20,000 個檔案,前端與其他檔案也算)`);

rmSync(outDir, { recursive: true, force: true }); // 先清掉舊檔,資料夾內容完全由資料庫決定
mkdirSync(outDir, { recursive: true });

let cfg = null, local = 0, downloaded = 0, skipped = 0;
for (const row of rows) {
  const name = path.basename(row.publish_path);
  let data = processed.get(row.sha256)?.data;
  if (data) local++;
  else if (!row.uploaded) {
    console.warn(`警告:略過 ${row.publish_path}:這張圖從未上傳成功,本機匯入包也沒有它(屬於已被取代的舊版本)`);
    skipped++;
    continue;
  } else {
    try { cfg ??= storageConfig(); data = await downloadObject(cfg, row.storage_path); } catch (e) { fail(e.message); }
    if (sha256Hex(data) !== row.sha256 || data.length !== row.bytes) fail(`${row.storage_path} 的內容與資料庫記錄的雜湊或大小不符(雜湊不符):Storage 的檔案可能被改過,不發佈`);
    downloaded++;
  }
  if (data.length > FILE_MAX) fail(`${name} 單檔大小 ${data.length} 位元組超過靜態資產單檔上限 ${FILE_MAX}`);
  writeFileSync(path.join(outDir, name), data);
}
console.log(rows.length === 0 ? "沒有圖片,沒有要發佈的媒體資產" : `媒體資產:${rows.length - skipped} 個檔案(本機 ${local}、從 Storage 下載 ${downloaded}、略過 ${skipped})`);
