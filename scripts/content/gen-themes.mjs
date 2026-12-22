#!/usr/bin/env node
// 用法:REST_URL=... CI_IMPORT_KEY=... node scripts/content/gen-themes.mjs [--out web/public/themes.json]
// 由資料庫的 list_themes 產生只含公開資訊的 themes.json(不含答案與題目內容),隨前端部署。
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf("--out");
const out = path.resolve(i > -1 ? process.argv[i + 1] : path.join(here, "../../web/public/themes.json"));
const fail = (m) => { console.error(m); process.exit(1); };

const restUrl = process.env.REST_URL?.replace(/\/+$/, "");
const key = process.env.CI_IMPORT_KEY;
if (!restUrl) fail("缺少環境變數 REST_URL");
if (!key) fail("缺少環境變數 CI_IMPORT_KEY");

let res;
try {
  res = await fetch(`${restUrl}/rpc/list_themes`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
    body: "{}", signal: AbortSignal.timeout(20000),
  });
} catch (e) { fail(`無法連線資料庫:${e.cause?.code ?? e.message}`); }
const text = await res.text();
if (!res.ok) fail(`list_themes 失敗(HTTP ${res.status}):${text.slice(0, 300)}`);
const list = JSON.parse(text);
if (!Array.isArray(list)) fail("list_themes 回傳格式不正確");

mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(list, null, 2) + "\n");
console.log(`已產生 ${path.relative(process.cwd(), out)}(${list.length} 個題庫)`);
