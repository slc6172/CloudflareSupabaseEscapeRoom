#!/usr/bin/env node
// prod 手動部署的輸入檢查(第 27 張,SPEC §16;AC-NEW-07)。在任何部署動作之前執行。
// 輸入只從環境變數讀(工作流程把 ${{ inputs.* }} 放進 env,不插入 shell 命令,避免輸入被當成命令執行):
//   INPUT_CONFIRM  必須剛好是 prod(防止誤觸)
//   INPUT_MODE     deploy 或 rollback
//   INPUT_REF      deploy:空白或等於觸發的 commit;rollback:必填,40 碼小寫十六進位,存在,是 main 的祖先、而且不是 main 最新的那個
//   GITHUB_REF     必須是 refs/heads/main(只能從 main 觸發,避免把沒審核的分支部署到 prod)
//   GITHUB_SHA     觸發的 commit
//   GUARD_MAIN_REF 判斷「在 main 上」用的參照,預設 origin/main
import { execFileSync } from "node:child_process";

const e = (n) => process.env[n] ?? "";
const fail = (m) => { console.error(`prod 部署中止:${m}`); process.exit(1); };
const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const gitOk = (...a) => { try { execFileSync("git", a, { stdio: "ignore" }); return true; } catch { return false; } };

if (e("INPUT_CONFIRM") !== "prod") fail("確認欄位必須剛好輸入 prod(小寫、沒有空白)。");
const mode = e("INPUT_MODE");
if (mode !== "deploy" && mode !== "rollback") fail("mode 必須是 deploy 或 rollback。");
if (e("GITHUB_REF") !== "refs/heads/main") fail("只能從 main 分支觸發 prod 部署(請在「Use workflow from」選 main)。");

const main = e("GUARD_MAIN_REF") || "origin/main";
const sha = e("GITHUB_SHA");
const ref = e("INPUT_REF");
if (!/^[0-9a-f]{40}$/.test(sha)) fail("無法取得觸發的 commit。");
if (!gitOk("merge-base", "--is-ancestor", sha, main)) fail("觸發的 commit 不在 main 上。");

if (mode === "deploy") {
  if (ref !== "" && ref !== sha) fail("deploy 部署的是觸發的最新 commit,不能指定別的 ref;要回到舊的 commit 請用 rollback。");
  console.log(`模式:deploy,commit ${sha.slice(0, 7)}`);
} else {
  if (!/^[0-9a-f]{40}$/.test(ref)) fail("rollback 必須在 ref 填入要回到的 commit 完整 SHA(40 碼小寫十六進位)。");
  if (!gitOk("cat-file", "-e", `${ref}^{commit}`)) fail("找不到這個 commit。");
  if (!gitOk("merge-base", "--is-ancestor", ref, main)) fail("這個 commit 不在 main 上。");
  if (git("rev-parse", main) === ref) fail("這是 main 最新的 commit;rollback 要指定較舊的 commit。");
  console.log(`模式:rollback,回到 commit ${ref.slice(0, 7)}(不碰資料庫:資料庫保持向前相容,不回滾)`);
}
