#!/usr/bin/env node
// 由 config/limits.json 產生 shared/limits.generated.ts(前端建置時帶入的上限)。
// 用法:node scripts/config/gen-shared.mjs [--check]   --check 只檢查檔案是否過期,過期則退出碼 1。
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(path.join(here, "../../config/limits.json"), "utf8"));
const errors = validateConfig(cfg);
if (errors.length) { for (const e of errors) console.error(e); process.exit(1); }

const body = Object.entries(cfg.limits).map(([k, v]) => `  ${k}: ${JSON.stringify(v.value)},`).join("\n");
const out = `// 自動產生,請勿手改。來源:config/limits.json。重新產生:npm run config:gen
export const LIMITS = {
${body}
} as const;

export type LimitName = keyof typeof LIMITS;
`;
const target = path.join(here, "../../shared/limits.generated.ts");

if (process.argv.includes("--check")) {
  if (!existsSync(target) || readFileSync(target, "utf8") !== out) {
    console.error("shared/limits.generated.ts 已過期,請執行 npm run config:gen");
    process.exit(1);
  }
  console.log("產生檔是最新的");
} else {
  writeFileSync(target, out);
  console.log("已產生 shared/limits.generated.ts");
}
