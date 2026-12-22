#!/usr/bin/env node
// 用法:REST_URL=... CI_IMPORT_KEY=... [STORAGE_URL=...] node scripts/content/purge-media.mjs --before <本次部署開始的 ISO 時間>
// CI 部署成功之後,刪除資料庫清除作業排進 media_delete_queue 的 Storage 物件(第 22 張,D44、D47、D48、D49):
//   - 只處理「入佇列時間早於 --before」的項目(D48);被清除的版本沒有房間在用,部署後新靜態資產也已不含這些圖。
//   - 資料庫的 list_media_delete_queue 已排除「目前仍有媒體列引用」的路徑(D49:刪除前再確認);ack_media_delete 順便移出這些過時項目。
//   - 失敗只警告、不擋部署(D47):退出碼仍是 0,項目留在佇列,下次部署重試;摘要印出「未刪除 N 個」。
//   - 只有用法錯誤(缺環境變數、--before 不是時間)退出碼 1:那是設定錯誤,不是暫時性失敗。
// Storage 端點:DELETE {storage}/object/{bucket},本文 {"prefixes":[...]}(單次上限 1000;這裡每次 100)。只送 apikey 標頭。
import { callRpc } from "./rest.mjs";
import { BUCKET, storageConfig } from "./storage.mjs";

const CHUNK = 100;       // 每次 Storage 刪除請求的路徑數
const LIST_LIMIT = 1000; // 每輪從佇列取的數量
const MAX_ROUNDS = 20;

const usage = (m) => { console.error(m); process.exit(1); };
const warn = (m) => console.log(`::warning::${m}`);

const i = process.argv.indexOf("--before");
const beforeRaw = i > -1 ? process.argv[i + 1] : undefined;
if (!beforeRaw || Number.isNaN(Date.parse(beforeRaw))) usage("缺少 --before <ISO 時間>(本次部署開始的時間),或格式不是時間");
const before = new Date(beforeRaw).toISOString();
const restUrl = process.env.REST_URL?.replace(/\/+$/, "");
if (!restUrl) usage("缺少環境變數 REST_URL");
let cfg;
try { cfg = storageConfig(); } catch (e) { usage(e.message); }

let deleted = 0, failed = 0;

async function removeChunk(paths) {
  let res;
  try {
    res = await fetch(`${cfg.url}/object/${BUCKET}`, {
      method: "DELETE",
      headers: { apikey: cfg.key, "content-type": "application/json" },
      body: JSON.stringify({ prefixes: paths }),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) { throw new Error(`無法連線 Storage(${e.cause?.code ?? e.message})`); }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

for (let round = 0; round < MAX_ROUNDS; round++) {
  let queue;
  try { queue = await callRpc(restUrl, cfg.key, "list_media_delete_queue", { p_before: before, p_limit: LIST_LIMIT }); }
  catch (e) { warn(`無法讀取待刪除佇列:${e.message}。項目留在佇列,下次部署重試`); console.log("已刪除 0 個,未刪除 ? 個(無法讀取佇列)"); process.exit(0); }

  const done = [];
  let roundFailed = 0;
  for (let k = 0; k < queue.length; k += CHUNK) {
    const chunk = queue.slice(k, k + CHUNK);
    try { await removeChunk(chunk); done.push(...chunk); }
    catch (e) { roundFailed += chunk.length; warn(`刪除 ${chunk.length} 個 Storage 物件失敗:${e.message}。項目留在佇列,下次部署重試`); }
  }
  deleted += done.length; failed += roundFailed;

  // 成功的移出佇列(空陣列也要呼叫:順便移出已被重新引用的過時項目)。
  try { await callRpc(restUrl, cfg.key, "ack_media_delete", { p_storage_paths: done }); }
  catch (e) { warn(`物件已刪除,但無法更新佇列:${e.message}。下次部署會重複刪除(Storage 會略過不存在的路徑)`); }

  if (queue.length < LIST_LIMIT || roundFailed > 0) break;
}

if (deleted === 0 && failed === 0) console.log("沒有待刪除的 Storage 物件");
console.log(`已刪除 ${deleted} 個,未刪除 ${failed} 個`);
if (failed > 0) warn(`Storage 物件未刪除 ${failed} 個(不影響部署;下次部署重試)`);
process.exit(0);
