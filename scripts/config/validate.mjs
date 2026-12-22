#!/usr/bin/env node
// 用法:node scripts/config/validate.mjs [設定檔路徑,預設 config/limits.json]
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ?? path.join(here, "../../config/limits.json");
let cfg;
try { cfg = JSON.parse(readFileSync(file, "utf8")); }
catch (e) { console.error(`無法讀取設定檔 ${file}:${e.message}`); process.exit(1); }

const errors = validateConfig(cfg);
if (errors.length > 0) {
  for (const e of errors) console.error(e);
  process.exit(1);
}
console.log(`設定驗證通過(${Object.keys(cfg.limits).length} 個變數)`);
