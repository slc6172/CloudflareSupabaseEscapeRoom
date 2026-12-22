#!/usr/bin/env node
// 用法:REST_URL=... CI_IMPORT_KEY=... node scripts/content/import.mjs [--packs content/packs]
// 加上 --check 只做離線驗證。
// 流程:讀取所有 <packs>/*/pack.yaml → 離線驗證(任一失敗即中止,不連資料庫)→ 一次呼叫 import_content(全部成功或全部不變)。
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPacks, toPayload } from "./pipeline.mjs";
import { callRpc } from "./rest.mjs";
import { storageConfig, uploadObject } from "./storage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "../..");
const argIdx = process.argv.indexOf("--packs");
const packsDir = path.resolve(argIdx > -1 ? process.argv[argIdx + 1] : path.join(root, "content/packs"));
const fail = (m) => { console.error(m); process.exit(1); };

const checkOnly = process.argv.includes("--check"); // 只做離線驗證:不需要資料庫與金鑰(CI 的 verify 工作用)
const restUrl = process.env.REST_URL?.replace(/\/+$/, "");
const key = process.env.CI_IMPORT_KEY;
if (!checkOnly && !restUrl) fail("缺少環境變數 REST_URL");
if (!checkOnly && !key) fail("缺少環境變數 CI_IMPORT_KEY");
if (!existsSync(packsDir)) fail(`找不到匯入包資料夾 ${packsDir}`);

// 讀取、驗證(含圖片的真實內容檢查與重新編碼);任何一項失敗,整份匯入包失敗、不連資料庫。
const { entries, processed, errors } = await loadPacks(packsDir, root);
if (errors.length > 0) {
  for (const e of errors) console.error(e);
  fail(`離線驗證未通過(${errors.length} 個問題),未連線資料庫`);
}
if (checkOnly) {
  console.log(`匯入包驗證通過(${entries.length} 份、共 ${entries.reduce((n, e) => n + e.pack.puzzles.length, 0)} 題、${processed.size} 張圖)`);
  process.exit(0);
}

let res;
try {
  res = await fetch(`${restUrl}/rpc/import_content`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
    body: JSON.stringify({ p_packs: entries.map((e) => toPayload(e.pack)) }),
    signal: AbortSignal.timeout(60000),
  });
} catch (e) { fail(`無法連線資料庫:${e.cause?.code ?? e.message}`); }
const text = await res.text();
let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
if (!res.ok) fail(`匯入失敗(HTTP ${res.status}):${json?.message ?? text.slice(0, 300)}`);

const r = json;
const nothingChanged = r.puzzles_created === 0 && r.themes_changed === 0 && !r.versions_created && !r.puzzles_reverted && !r.puzzles_archived && !r.puzzles_unarchived && !r.media_created;
if (nothingChanged) console.log(`沒有變動:${r.themes} 個題庫、${r.puzzles_unchanged} 題都已是最新`);
else {
  const parts = [`${r.themes} 個題庫(更新 ${r.themes_changed})`, `新增 ${r.puzzles_created} 題`, `${r.versions_created ?? 0} 個新版本`];
  if (r.puzzles_reverted) parts.push(`${r.puzzles_reverted} 題改回舊版本`);
  if (r.puzzles_archived) parts.push(`封存 ${r.puzzles_archived} 題`);
  if (r.puzzles_unarchived) parts.push(`解除封存 ${r.puzzles_unarchived} 題`);
  if (r.media_created) parts.push(`${r.media_created} 筆圖片紀錄`);
  parts.push(`沒有變動 ${r.puzzles_unchanged} 題`);
  console.log(`匯入完成:${parts.join("、")}`);
}

// ---- 圖片上傳(正本放 Supabase Storage)----
// 以資料庫的「待上傳」清單為準(不是以「這次新增了什麼」):上一次中途失敗的也會在這次補上,重跑是安全的。
let pending;
try { pending = await callRpc(restUrl, key, "list_pending_media"); } catch (e) { fail(e.message); }
if (pending.length > 0) {
  let cfg;
  try { cfg = storageConfig(); } catch (e) { fail(`有 ${pending.length} 張圖需要上傳:${e.message}`); }
  const done = [];
  let failure = null;
  for (const p of pending) {
    const local = processed.get(p.sha256);
    if (!local) {
      console.warn(`警告:本機匯入包已經沒有這張圖(sha256 ${p.sha256.slice(0, 12)}…),無法上傳 ${p.storage_path};它屬於已被取代的舊版本,略過`);
      continue;
    }
    try { await uploadObject(cfg, p.storage_path, local.data, local.mime); done.push(p.storage_path); }
    catch (e) { failure = e; break; }
  }
  // 成功的先標記:下一次只補失敗的那幾張。
  if (done.length > 0) {
    try { await callRpc(restUrl, key, "mark_media_uploaded", { p_storage_paths: done }); } catch (e) { fail(e.message); }
    console.log(`已上傳 ${done.length} 張圖到 Storage`);
  }
  if (failure) fail(failure.message);
}
