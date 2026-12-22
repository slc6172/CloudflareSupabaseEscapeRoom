#!/usr/bin/env node
// 遷移守門(第 27 張,SPEC §16;AC-NEW-07「回滾後舊版 Worker 仍與資料庫相容」的靜態部分)。
// 用法:node scripts/ci/check-migrations.mjs [--dir supabase/migrations] [--baseline deploy/migrations-baseline.json] [--update-baseline]
//
// 為什麼:回滾只換 Worker 與 Edge Functions,資料庫不回滾。所以舊版程式要能跑在新版資料庫上:
//   prod 第一次發佈「之後」的遷移只能「加」(加欄位、加資料表、加函式、補資料),不能改壞舊版會用到的東西;
//   已發佈的遷移不可以再修改(supabase db push 不會重跑它,prod 會和 git 悄悄脫節)。
//
// 基準檔(deploy/migrations-baseline.json)記錄「已發佈」的遷移版本與雜湊。第一次發佈到 prod 之後,執行 --update-baseline 並提交。
// 之後每次 prod 部署成功都再更新一次(冒煙測試通過之後)。沒有基準檔時只檢查檔名與順序(prod 還沒發佈,遷移還可以修改)。
//
// 擴張而不收縮:要真的刪除舊東西(收縮)時,必須等舊版程式不再需要(過了回滾視窗,見 docs/prod-runbook.md),
// 並在該遷移檔寫 `-- allow-contract: 原因(至少 10 個字)`;檢查會通過,但輸出警告。
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const dir = opt("--dir", "supabase/migrations");
const baselinePath = opt("--baseline", "deploy/migrations-baseline.json");
const update = args.includes("--update-baseline");
const errors = [];
const notices = [];
const fail = (m) => errors.push(m);

// ---- 讀檔與檔名 ----
let files = [];
try { files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort(); } catch { fail(`找不到遷移資料夾 ${dir}`); }
if (files.length === 0 && errors.length === 0) fail(`${dir} 裡沒有任何遷移檔`);
const NAME = /^(\d{14})_[a-z0-9_]+\.sql$/;
const versions = new Map();
for (const f of files) {
  const m = NAME.exec(f);
  if (!m) { fail(`檔名不合規:${f}(必須是 14 位時間戳 + 底線 + 小寫名稱,例如 20261101170000_function_privileges.sql)`); continue; }
  if (versions.has(m[1])) fail(`版本號重複:${f} 與 ${versions.get(m[1])}(supabase db push 會出錯)`);
  versions.set(m[1], f);
}
const read = (f) => readFileSync(path.join(dir, f));
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

// ---- SQL 掃描:去掉註解、字串、美元引號的本體,只留頂層結構 ----
function topLevel(sql) {
  let out = ""; let i = 0;
  while (i < sql.length) {
    const c = sql[i], n = sql[i + 1];
    if (c === "-" && n === "-") { while (i < sql.length && sql[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++; i += 2; continue; }
    if (c === "'") { i++; while (i < sql.length) { if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; } if (sql[i] === "'") break; i++; } i++; out += "''"; continue; }
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) { const end = sql.indexOf(m[0], i + m[0].length); i = end < 0 ? sql.length : end + m[0].length; out += "$$ $$"; continue; }
    }
    out += c; i++;
  }
  return out;
}
const statements = (sql) => topLevel(sql).split(";").map((s) => s.replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean);
const splitTop = (s) => { const parts = []; let depth = 0, cur = ""; for (const ch of s) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch; } parts.push(cur); return parts; };
function signature(argText) {
  return splitTop(argText).map((a) => a.trim()).filter(Boolean).map((a) => {
    a = a.replace(/\s+(default|=)\s+.*$/i, "").trim();
    const toks = a.split(" ").filter((t) => !/^(in|out|inout|variadic)$/.test(t));
    return (toks.length >= 2 ? toks.slice(1).join(" ") : toks[0]).replace(/\s+/g, " ");
  }).join(",");
}
const FN = /^create (?:or replace )?function (?:public\.)?"?(\w+)"?\s*\((.*)\)\s*(?:returns|as|language)/;
const DROP_FN = /^drop function (?:if exists )?(?:public\.)?"?(\w+)"?\s*\((.*?)\)/;

// 已出現過的函式簽章(依檔案順序累積,drop 會移除)
const sigs = new Map();
const addSig = (n, s) => { if (!sigs.has(n)) sigs.set(n, new Set()); sigs.get(n).add(s); };

/** 檢查一個「基準之後」的遷移是否只加不改壞。 */
function checkExpandOnly(file, sql) {
  const reason = /--\s*allow-contract:\s*(.*)/.exec(sql);
  const allowed = reason && reason[1].trim().length >= 10;
  if (reason && !allowed) { fail(`${file}:allow-contract 的原因太短(至少 10 個字,說明為什麼現在可以收縮)`); return; }
  const found = [];
  for (const s of statements(sql)) {
    if (/^drop (table|schema|view|materialized view|type|sequence|function|aggregate|domain)\b/.test(s) || /\bdrop column\b/.test(s)) found.push(["刪除資料庫物件或欄位", s]);
    if (/^alter (table|view|sequence|type|materialized view)\b.*\brename\b/.test(s)) found.push(["改名", s]);
    if (/\balter column\b.*\btype\b/.test(s)) found.push(["改欄位型別", s]);
    if (/\balter column\b.*\bset not null\b/.test(s)) found.push(["把既有欄位設成不可為空(舊版的寫入會失敗)", s]);
    if (/\balter column\b.*\bdrop default\b/.test(s)) found.push(["移除欄位預設值(舊版的寫入可能失敗)", s]);
    if (/^alter table\b.*\bdisable row level security\b/.test(s)) found.push(["關閉 RLS", s]);
    if (/^truncate\b/.test(s) || /^delete from\b/.test(s)) found.push(["清空或刪除資料", s]);
    if (/^alter table\b/.test(s)) {
      for (const clause of splitTop(s)) {
        const c = clause.trim();
        if (/\badd (constraint|primary key|unique|check|foreign key)\b/.test(c) && !/\bnot valid\b/.test(c)) found.push(["加上限制(舊版程式的寫入可能違反;可以用 not valid 先加)", s]);
        if (/\badd (column )?(if not exists )?\S+ /.test(c) && !/\badd (constraint|primary key|unique|check|foreign key)\b/.test(c) && /\bnot null\b/.test(c) && !/\b(default|generated|identity|serial|bigserial)\b/.test(c)) found.push(["加上沒有預設值的 not null 欄位(舊版的寫入會失敗)", s]);
      }
    }
    const fn = FN.exec(s);
    if (fn) {
      const sig = signature(fn[2]);
      const existing = sigs.get(fn[1]);
      if (existing && existing.size > 0 && !existing.has(sig)) found.push([`新增同名但簽章不同的函式 ${fn[1]}:會造成多載,PostgREST 無法選擇;請改用新名稱(例如 ${fn[1]}_v2)`, s]);
    }
  }
  if (found.length === 0) return;
  if (allowed) { notices.push(`${file}:有收縮動作,以 allow-contract 通過(原因:${reason[1].trim()})。請確認舊版 Worker 已不再需要這些東西(過了回滾視窗)。`); return; }
  for (const [what, stmt] of found) fail(`${file}:${what}\n    ${stmt.slice(0, 140)}\n    只有在舊版程式已不需要時才可以收縮,並在檔案加 \`-- allow-contract: 原因\`;否則請改成「加」的做法。`);
}

// ---- 基準 ----
let baseline = null;
if (existsSync(baselinePath)) {
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (!baseline || typeof baseline !== "object" || !baseline.released || typeof baseline.released !== "object" || Array.isArray(baseline.released)) throw new Error("格式不對");
  } catch { fail(`基準檔 ${baselinePath} 損壞或格式不對(應為 {"released": {版本: 雜湊}});不會把它當成沒有基準。請從 git 還原。`); baseline = null; }
}

if (errors.length === 0 && update) {
  const released = {};
  for (const [v, f] of [...versions].sort()) released[v] = sha(read(f));
  writeFileSync(baselinePath, JSON.stringify({ _說明: "已發佈到 prod 的遷移與其 SHA-256。已發佈的遷移不可以修改;之後新增的遷移只能加不能改壞(scripts/ci/check-migrations.mjs)。prod 每次部署成功後以 `npm run migrations:baseline` 更新並提交。", released }, null, 2) + "\n");
  console.log(`基準已更新:${Object.keys(released).length} 個遷移已凍結(${baselinePath})。請提交這個檔案。`);
  process.exit(0);
}

if (errors.length === 0) {
  const releasedVersions = baseline ? Object.keys(baseline.released).sort() : [];
  const maxReleased = releasedVersions.at(-1) ?? "";
  if (baseline) {
    for (const v of releasedVersions) {
      const f = versions.get(v);
      if (!f) { fail(`已發佈的遷移 ${v} 的檔案不見了(已發佈的遷移不可以刪除)`); continue; }
      if (sha(read(f)) !== baseline.released[v]) fail(`已發佈的遷移被修改了:${f}(已發佈的遷移不可以修改,因為 supabase db push 不會重跑它;要改請新增一個遷移)`);
    }
  }
  for (const [v, f] of [...versions].sort()) {
    const sql = read(f).toString("utf8");
    const isNew = baseline && !(v in baseline.released);
    if (isNew) {
      if (v < maxReleased) fail(`${f}:新遷移的版本比已發佈的 ${maxReleased} 舊(插在已發佈的遷移中間;supabase db push 會拒絕)`);
      else checkExpandOnly(f, sql);
    }
    // 累積函式簽章(新遷移先檢查、再累積;已發佈的直接累積)
    for (const s of statements(sql)) {
      const d = DROP_FN.exec(s);
      if (d) sigs.get(d[1])?.delete(signature(d[2]));
      const fn = FN.exec(s);
      if (fn) addSig(fn[1], signature(fn[2]));
    }
  }
}

for (const n of notices) console.log(`⚠ ${n}`);
if (errors.length > 0) { for (const e of errors) console.error(e); console.error(`\n遷移檢查失敗(${errors.length} 項)`); process.exit(1); }
console.log(baseline ? `遷移檢查通過:${Object.keys(baseline.released).length} 個已發佈(凍結),${files.length - Object.keys(baseline.released).length} 個新遷移只加不改壞。` : `遷移檢查通過:${files.length} 個遷移(尚未建立基準:prod 還沒發佈,遷移還可以修改;第一次發佈到 prod 之後請執行 npm run migrations:baseline)。`);
