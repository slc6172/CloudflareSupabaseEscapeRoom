#!/usr/bin/env node
// 用法:GITHUB_TOKEN=... GITHUB_REPOSITORY=... GITHUB_SHA=... GITHUB_RUN_ID=... [ENV_NAME=staging] node scripts/ci/open-issue.mjs --kind deploy-failed
// 部署失敗時由 deploy.yml 的 notify-failure 工作呼叫(第 23 張);與每日彙總共用同一條開 Issue 的通道(github-issue.mjs)。
// 本文只有環境、提交前 7 碼與該次執行的連結。
import { githubConfig, openIssueOnce, runUrl } from "./github-issue.mjs";

const fail = (m) => { console.error(m); process.exit(1); };
const i = process.argv.indexOf("--kind");
const kind = i > -1 ? process.argv[i + 1] : undefined;
if (kind !== "deploy-failed") fail(`不認得的 --kind:${kind ?? "(未指定)"}(目前只有 deploy-failed)`);

let cfg;
try { cfg = githubConfig(); } catch (e) { fail(e.message); }
for (const name of ["GITHUB_SHA", "GITHUB_RUN_ID"]) if (!process.env[name]) fail(`缺少環境變數 ${name}`);

const sha7 = process.env.GITHUB_SHA.slice(0, 7);
const title = `[逃脫房間 ${cfg.envName}] 部署失敗 ${sha7}`;
const body = [
  `${cfg.envName} 的部署失敗了(提交 ${sha7})。`,
  "",
  `- 該次執行:${runUrl()}`,
  "- 失敗的步驟與日誌請在上面的連結查看。部署失敗時舊版本仍在線上運作。",
].join("\n");
try {
  const r = await openIssueOnce(cfg, { title, body });
  console.log(r.created ? `已開 Issue:${r.url}` : "已有同標題的開啟中 Issue,不重複開");
} catch (e) { fail(e.message); }
