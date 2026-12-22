#!/usr/bin/env node
// 用法:<列出密鑰的 JSON> | node check-required-secrets.mjs <worker|functions>
// 只比對「名稱」;輸入裡的任何值(例如雜湊)都不會被輸出。缺少任何必要名稱 → 退出碼 1。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const target = process.argv[2];
const here = path.dirname(fileURLToPath(import.meta.url));
const required = JSON.parse(readFileSync(path.join(here, "../../deploy/required-secrets.json"), "utf8"));

if (!target || !Array.isArray(required[target])) {
  console.error(`未知的目標「${target ?? ""}」。可用目標:worker、functions`);
  process.exit(2);
}

let existing;
try {
  const parsed = JSON.parse(readFileSync(0, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("輸入必須是陣列");
  existing = new Set(parsed.map((x) => (typeof x === "string" ? x : x?.name)).filter(Boolean));
} catch (e) {
  console.error(`無法解析密鑰清單:${e.message}`);
  process.exit(1);
}

const missing = required[target].filter((n) => !existing.has(n));
if (missing.length > 0) {
  console.error(`缺少 ${target} 的執行期密鑰:${missing.join(", ")}`);
  console.error("請依 docs/runtime-secrets.md 設定一次後再部署(密鑰值不經過 CI)。");
  process.exit(1);
}
console.log(`${target}:必要的執行期密鑰都存在(${required[target].length} 個)`);
