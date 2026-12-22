#!/usr/bin/env node
// 用法:REST_URL=... CI_IMPORT_KEY=... node scripts/config/sync.mjs [--config 路徑]
// 流程:離線驗證 → 與資料庫比對並輸出差異 → 同步(資料庫會再檢查一次,全部成功或全部不變)。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const argIdx = process.argv.indexOf("--config");
const file = argIdx > -1 ? process.argv[argIdx + 1] : path.join(here, "../../config/limits.json");

const fail = (msg) => { console.error(msg); process.exit(1); };

const restUrl = process.env.REST_URL?.replace(/\/+$/, "");
const key = process.env.CI_IMPORT_KEY;
if (!restUrl) fail("缺少環境變數 REST_URL");
if (!key) fail("缺少環境變數 CI_IMPORT_KEY");

let cfg;
try { cfg = JSON.parse(readFileSync(file, "utf8")); } catch (e) { fail(`無法讀取設定檔 ${file}:${e.message}`); }
const errors = validateConfig(cfg);
if (errors.length > 0) { for (const e of errors) console.error(e); fail("離線驗證未通過,未連線資料庫"); }

async function rpc(name, body) {
  let res;
  try {
    res = await fetch(`${restUrl}/rpc/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) { fail(`無法連線資料庫:${e.cause?.code ?? e.message}`); }
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) fail(`RPC ${name} 失敗(HTTP ${res.status}):${json?.message ?? text.slice(0, 300)}`);
  return json;
}

const pick = (item) => JSON.stringify({ value: item?.value, min: item?.min, max: item?.max });
const current = await rpc("get_config_full", {});
const lines = [];
for (const [name, item] of Object.entries(cfg.limits)) {
  const db = current?.[name];
  if (pick(db) !== pick(item)) {
    lines.push(db === undefined
      ? `+ ${name}: 資料庫尚無 → git ${JSON.stringify(item.value)}`
      : `~ ${name}: 資料庫 ${JSON.stringify(db.value)}(界線 ${db.min ?? "-"}~${db.max ?? "-"}) → git ${JSON.stringify(item.value)}(界線 ${item.min ?? "-"}~${item.max ?? "-"})`);
  }
}
if (lines.length === 0) console.log("git 與資料庫沒有差異");
else { console.log(`git 與資料庫有 ${lines.length} 項差異,將以 git 版本覆蓋:`); for (const l of lines) console.log(l); }

const result = await rpc("sync_config", { p_items: cfg.limits });
console.log(`已同步,變更 ${result?.changed ?? "?"} 項`);
