# 每日彙總與告警

每天一次,GitHub Actions 的 `daily-summary` 工作流程(`.github/workflows/daily-summary.yml`)呼叫資料庫的 `daily_summary()`,印出**前一個 UTC 日曆日**的統計;有問題就自動開一張 GitHub Issue(你會收到 email)。**這不是即時告警**,最長有一天的延遲(已知限制)。

## 1. 什麼時候跑

- 每天 01:17 UTC(台灣時間 09:17);也可以在 Actions → `daily-summary` → Run workflow 手動觸發。
- 彙總的是「前一個 UTC 日曆日」(UTC 午夜是台灣 08:00),所以 01:17 跑時前一日已完整。

## 2. 彙總裡有什麼

- 前一日七種安全事件的次數(`LOGIN_FAILED`、`LOGIN_THROTTLED`、`INVALID_TOKEN`、`RATE_LIMITED`、`CAPACITY`、`CAPTCHA_FAILED`、`ROOM_FULL`;沒有發生是 0)。
- 建房數、目前房間總數、加入玩家數、聊天則數。
- 用量:Worker 請求(有 Cloudflare 的真實數字時以它為準)、Realtime 訊息(估計)、資料庫容量、Storage 容量。
- **只有計數與位元組數**:沒有 PIN、session、房間代碼、暱稱、IP 雜湊、聊天內容(資料庫函式本來就不回傳這些,測試會塞入這些字串確認整份輸出找不到)。
- 輸出在 Actions 的執行日誌,也寫進該次執行頁面上的 Summary。

## 3. 什麼會開 Issue

所有 Issue 都帶標籤 `escape-room-alert`,標題固定格式;**同標題只要還有一張開啟中的 Issue 就不會重複開**(同一天重跑不會洗版)。處理完請手動關掉 Issue,下次同標題才會再開。

| 標題 | 條件 |
|---|---|
| `[逃脫房間 staging] 用量告警 <日期>` | 下表任一項超過門檻 |
| `[逃脫房間 staging] 保活失敗(健康檢查)<日期>` | `/api/health` 不是 200 與 `{ok:true}`,或連不上 |
| `[逃脫房間 staging] 每日彙總失敗 <日期>` | 資料庫呼叫失敗(同時工作流程以紅燈結束) |
| `[逃脫房間 staging] 無法取得 Cloudflare 真實請求數` | 設了 Cloudflare 的 token 卻查不到(缺 Analytics 讀取權限、帳號 ID 填錯、API 失敗);彙總退回資料庫估計,**沒有日期**,所以同一個問題只會有一張開啟中的 Issue,修好後請關閉 |
| `[逃脫房間 staging] 測試告警 <日期>` | 手動觸發時勾選 `test_issue`(只為確認通道正常) |
| `[逃脫房間 staging] 部署失敗 <提交前 7 碼>` | `deploy.yml` 的驗證或部署失敗(`notify-failure` 工作) |

### 用量門檻

門檻是設定 `usage_alert_percent`(預設 70,可設 50 到 95;修改方式見 `docs/deployment-manual.md` 第 11.2 節)。**估計值嚴格超過「免費上限 × 門檻」才告警**。

| 代碼 | 估計值 | 免費上限 |
|---|---|---|
| `capacity_rejections` | 前一日 `CAPACITY` 事件數(建房被額滿拒絕) | **只要有 1 次就告警**(不看百分比:代表玩家被擋在門外) |
| `worker_requests_actual` | **Cloudflare 回報的前一日實際請求數**(有設定且查得到時) | 100,000 / 日 |
| `worker_requests` | 資料庫估計(下限):前一日加入玩家數 + 聊天則數 + 答對換關數 + 被拒請求數(安全事件);**只在查不到實際數字時使用** | 100,000 / 日 |
| `realtime_messages` | 當月累計:每則房間事件 × (1 + 房內玩家數) | 2,000,000 / 月 |
| `db_size` | 資料庫實際大小 | 500 MB |
| `storage_size` | 所有媒體列的位元組(同一個儲存路徑只算一次) | 1 GB |

**估計值的限制(請讀)**:

- 資料庫估計的 Worker 請求是**下限**:資料庫看不到輪詢、token 換新、答錯等請求,所以真實值會更高。有 Cloudflare 的實際數字時就不受這個限制。
- Realtime 訊息用「目前的」房內玩家數估計過去的事件;玩家離開或房間被清除後會有偏差。
- 沒有 Realtime 同時連線峰值。

## 4. 真實的 Worker 請求數(Cloudflare Analytics)

每日彙總用部署同一個 `CLOUDFLARE_API_TOKEN` 與 `CLOUDFLARE_ACCOUNT_ID` 查 Cloudflare 的 GraphQL Analytics API(`workersInvocationsAdaptive`,篩選這個 Worker 的名稱與前一個 UTC 日),取得前一日的實際請求數。查詢形狀依官方文件撰寫;名稱取自 `wrangler.jsonc`。

**需要的權限**:Token 要有 **Account → Account Analytics → Read**(見 `docs/deployment-manual.md` 第 8.1 節)。一個 Token 同時負責部署與分析讀取,不需要管理兩個。

**行為**:
- 沒有設定(Secret 沒建立或是空的):完全不查,維持資料庫估計,不開 Issue。
- 查得到:彙總顯示「Cloudflare 實際 N 次/日」並與資料庫估計並列;用量告警改用實際數字(`worker_requests_actual`),資料庫估計的告警讓位。
- 查不到(權限不足、帳號 ID 錯、API 失敗、回應異常):**彙總照常完成**,退回資料庫估計,並開一張固定標題的 Issue 說明原因(只有短的安全訊息,不含 token、不轉貼伺服端內容)。HTTP 非 200 或帶有錯誤訊息的回應一律視為失敗,不使用其中的數字。

**限制**:
- Cloudflare 的分析資料可能有延遲,01:17 UTC 查前一日,極少數情況下最後幾分鐘的請求還沒計入。
- 這個查詢只對照官方文件撰寫,**沒有用真實帳號驗證**:請在 staging 手動執行一次 `daily-summary`(見第 7 節)確認。
- 沒有 Realtime 同時連線峰值(沒有查到不需額外憑證的來源,未驗證)。

## 5. 保活失敗怎麼偵測

保活是 Cloudflare 的 Cron Trigger,它失敗只會在 Cloudflare 儀表板看到。每日彙總會順便請求 `<STAGING_URL>/api/health`(這個端點真的會碰資料庫):

- 正常 → 什麼都不做。
- 失敗 → 開「保活失敗」Issue。

這偵測的是**結果**(Worker 或資料庫現在不可用),不是 Cron Trigger 本身有沒有觸發;但每日一次的健康檢查本身也會碰資料庫,所以即使 Cron Trigger 壞了,資料庫也不會因為閒置被暫停。

## 6. 權限與安全

- `daily_summary()` 只授權 secret key(`CI_IMPORT_KEY` 用的具名 secret key);匿名與 authenticated 呼叫得 401/403。
- 唯一的寫入權限是 `issues: write`,只給兩個工作:`daily-summary.yml` 的 `summarize`、`deploy.yml` 的 `notify-failure`。這兩個工作**不安裝任何相依套件**(只執行 repo 內的腳本);`notify-failure` 只用 `GITHUB_TOKEN`,不碰任何部署密鑰。
- `summarize` 能碰到 `CLOUDFLARE_API_TOKEN`(能改寫 Worker 的部署 Token)。這是為了只用一個 Token 的取捨:它只執行 repo 內的腳本、Actions 都釘在固定的 commit、排程只在 `main` 跑;能改動 `main` 上腳本的人本來就能改部署流程。政策測試明列 `summarize` 只能用 `CI_IMPORT_KEY`、`GITHUB_TOKEN` 與這兩個 Cloudflare 密鑰,其他工作不行。
- Issue 內容只有計數、位元組數、該次執行的連結。

## 7. 部署後怎麼確認

1. Repository 的 **Issues** 功能要開著(Settings → General → Features → Issues 打勾)。
2. Actions → 左側 `daily-summary` → 右上 **Run workflow**,分支選 `main`,**勾選 `test_issue`**,按綠色的 Run workflow。預期:約 30 秒內執行成功(綠勾)。
3. 點進該次執行:頁面上的 **Summary** 有「每日彙總 <昨天的日期>(staging)」;到 Repository 的 **Issues** 看到 `[逃脫房間 staging] 測試告警 <今天的日期>`,標籤 `escape-room-alert`,你的信箱也會收到通知。
4. 在同一次執行的 Summary 找「Worker 請求:Cloudflare 實際 …」。有數字,代表 Analytics 查詢成功;若寫「Cloudflare 真實請求數取得失敗」,Issues 會有「無法取得 Cloudflare 真實請求數」,內文寫原因(多半是 Token 缺 Account Analytics 讀取權限);補上該權限後重新執行,仍失敗時把原因貼在 Issue(不含任何密鑰)。
5. 看到後把測試 Issue 關閉(同一天同標題的 Issue 還開著時,再勾一次不會重開)。

## 8. 不在本機驗證的部分

- 真實 GitHub API 的行為(開 Issue、以標籤篩選、標籤不存在時自動建立、`GITHUB_TOKEN` 的 `issues: write`):只用假的 GitHub 伺服器驗證請求形狀。
- 排程(`schedule`)是否準時觸發、是否在長期無活動後被停用(GitHub 對公開 repo 有 60 天無活動停用規則;你的是私人 repo,是否適用未驗證)。
- 你是否收到 Issue 的 email 通知(取決於你的 GitHub 通知設定)。
- Cloudflare GraphQL 查詢是否在你的帳號上回傳正確的請求數(只用假的 API 伺服器驗證了請求形狀與各種失敗處理)。
