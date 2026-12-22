# 安全政策

## 回報漏洞

如果你發現安全問題(例如:能繞過人機驗證或登入節流、能讀到別人的房間或答案、能讓資料庫或密鑰外洩),**請不要在公開的 Issue 裡貼出細節**。

請用 GitHub 的私下回報功能:本專案頁面 → **Security** 分頁 → **Report a vulnerability**。只有維護者看得到你的回報。

回報時請盡量附上:

1. 受影響的版本(commit 或日期)與你的部署方式。
2. 重現步驟(越少步驟越好)。
3. 你認為的影響範圍。
4. **不要附上真實的金鑰、密碼或別人的資料。**

這是個人維護的開源專案,沒有服務等級承諾。我會盡力在合理的時間內回覆、修正,並在修正發佈後依你的意願在更新說明中致謝。

## 支援的版本

只有 `main` 分支最新的程式會收到安全修正。請用你部署的 repo 同步到最新的 `main` 之後再重現。

## 範圍

在範圍內:本專案的 Worker(`src/worker/`)、前端(`web/`)、資料庫遷移(`supabase/migrations/`)、Edge Function(`supabase/functions/`)、GitHub Actions 工作流程(`.github/workflows/`)與部署腳本(`scripts/`)。

不在範圍內:Cloudflare、Supabase、GitHub 這些平台本身的問題(請回報給各平台);你自己的部署因為設定錯誤造成的問題(例如把 Repository 設成公開並放進含答案的題庫、把金鑰貼在 Issue 裡)。

## 如果你的金鑰外洩了

你自己部署的網站,金鑰是你的責任。懷疑外洩時,**先撤銷再重建**,不要只刪掉文字。步驟見 [`docs/deployment-manual.md`](docs/deployment-manual.md) 第 14 節「金鑰輪替」與 [`docs/prod-runbook.md`](docs/prod-runbook.md) 第 8 節。

## 這個專案已經做的防護

攻擊者視角的檢查、權限檢查 SQL 與限制說明見 [`docs/hardening.md`](docs/hardening.md)。
