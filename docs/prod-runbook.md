# prod 首次佈署與營運手冊(進階)

這份手冊管 **prod**:一次性的設定、第一次部署、之後的部署、回滾、災難復原、密鑰輪替,以及已知限制。

> **你需要 prod 嗎?** 一般使用者**不需要**:照 `docs/deployment-manual.md` 完成的那一套(文件裡稱為 staging)就是你的網站。prod 是另外一整套獨立的專案,適合已經有玩家、想把「測試新版」與「對外服務」分開的人。**請先完成 `docs/deployment-manual.md` 並確認第一套運作正常,再來做這份。**

第一套的逐步操作在 `docs/deployment-manual.md`(prod 的操作方式相同,只是名稱不同,見第 10 節的對照表)。密鑰的完整說明在 `docs/runtime-secrets.md`。

**原則**
- prod **只能手動部署**:Actions → `deploy-prod` → Run workflow。沒有 push 觸發、沒有排程。
- 輸入 `prod` 才會執行;只能從 `main` 分支觸發;任何設定不全或指到 staging 都會在部署動作之前中止。
- prod 與 staging 是**兩個完全獨立的專案**:不同的 Supabase 專案、不同的 Worker、不同的密鑰、不同的 Turnstile 小工具、不同的限流命名空間。

---

## 1. 一次性設定(第一次部署之前,順序很重要)

### 1.1 建立 prod 的 Supabase 專案

1. Supabase 儀表板 → New project。名稱建議 `escape-room-prod`,**與 staging 相同的區域**(目前是東京),設定資料庫密碼(存進密碼管理員)。
2. 建好後記下 **Project Reference ID**(20 碼小寫英數,在 Project Settings → General)。
3. Project Settings → API Keys:
   - 複製 **publishable key**(`sb_publishable_…`,公開值)。
   - 建立兩把 secret key:名為 `worker`(給 Worker 的 `SECRET_KEY`)與名為 `ci-import`(給 CI)。**兩把是不同的金鑰**,可以各自撤銷。**不要**沿用 staging 的金鑰。
4. **啟用 `pg_cron`**(必做,要在第一次部署之前):Database → Extensions → 搜尋 `pg_cron` → 打開。沒有它,第一次部署的資料庫遷移會失敗。
5. 建好專案之後**不要放著超過一週才部署**:Supabase 免費專案閒置約 7 天會被暫停(部署時會看到 `project is paused`;到儀表板按 Restore project,再重跑失敗的工作)。

### 1.2 Realtime 簽章金鑰(prod 專用,不可以和 staging 共用)

照 `docs/deployment-manual.md` 第 6 節的步驟**重新產生一把**ES256 金鑰:
- 私鑰 JWK(單行 JSON)→ 之後存成 Worker 的 `REALTIME_JWT_PRIVATE_JWK`。
- 同一把金鑰匯入 **prod 專案**的 Project Settings → JWT Keys,狀態保持 **Standby**(不要切成 In use)。

### 1.3 Edge Function 密鑰

Supabase 儀表板(prod 專案)→ Edge Functions → Secrets,新增 `PIN_PEPPER`:至少 32 字元的隨機值(例如在本機執行 `openssl rand -hex 32`)。**每個環境用自己的值**。

### 1.4 Turnstile 小工具

Cloudflare 儀表板 → Turnstile → Add widget:
- 名稱 `escape-room-prod`;主機名稱(Hostnames)填 prod 的網址主機名稱(例如 `escape-room-prod.<你的子網域>.workers.dev`);Widget mode 選 Managed。
- 記下 **Site Key**(公開,0x 開頭)與 **Secret Key**。
- **主機名稱要正確**:填錯的話,網頁上的人機驗證會失敗,建房被擋住。第 3 節有實測步驟。

### 1.5 Cloudflare:建立 prod Worker 並設定執行期密鑰

Worker 還不存在時沒有地方存密鑰。有兩種做法,選一種:

**做法 A(建議,純瀏覽器,與第一套相同的已驗證做法)**

1. Cloudflare 儀表板 → Workers & Pages → Create application → 建立 **Worker**,選 **Hello World**,名稱**必須是 `escape-room-prod`**,按 Deploy。
2. 進入 `escape-room-prod` → Settings → Variables and Secrets,新增四個**類型為 Secret** 的項目:
   - `SECRET_KEY`:1.1 的 `worker` secret key。
   - `IP_HASH_SECRET`:隨機值(密碼管理器產生 64 個英數字元)。
   - `TURNSTILE_SECRET_KEY`:1.4 的 Secret Key。
   - `REALTIME_JWT_PRIVATE_JWK`:1.2 的私鑰 JWK(單行 JSON)。

**做法 B(指令列,需要 Codespaces,沒有在真實帳號實跑過)**:在 Codespaces 的終端機,於專案資料夾**第一次**執行:

```bash
npx wrangler secret put SECRET_KEY --env production
```

Wrangler 會問是否建立名為 `escape-room-prod` 的 Worker,回答是,貼上 `worker` 那把 secret key。然後再設定另外三個:

```bash
npx wrangler secret put IP_HASH_SECRET --env production           # openssl rand -hex 32 產生的隨機值
npx wrangler secret put TURNSTILE_SECRET_KEY --env production     # 1.4 的 Secret Key
npx wrangler secret put REALTIME_JWT_PRIVATE_JWK --env production # 1.2 的私鑰 JWK(單行 JSON)
```

**注意是 `escape-room-prod`,不是 staging 的 `escape-room-staging`。**

### 1.6 GitHub:Secrets 與 Variables

Settings → Secrets and variables → Actions。

Secrets:

| 名稱 | 值 |
|---|---|
| `PROD_SUPABASE_DB_PASSWORD` | 1.1 的 prod 資料庫密碼 |
| `PROD_CI_IMPORT_KEY` | 1.1 的 `ci-import` secret key(`sb_secret_…`) |

Variables:

| 名稱 | 值 |
|---|---|
| `PROD_SUPABASE_PROJECT_REF` | 1.1 的 20 碼 Reference ID |
| `PROD_URL` | prod Worker 的網址,`https://escape-room-prod.<你的子網域>.workers.dev`(第一次部署之後可以在 Cloudflare 儀表板看到) |
| `PROD_SUPABASE_PUBLISHABLE_KEY` | 1.1 的 publishable key(`sb_publishable_…`)。**不要填 `sb_secret_…`**,部署檢查會擋下 |
| `PROD_TURNSTILE_SITE_KEY` | 1.4 的 Site Key |

**與 staging 共用的(不用重建)**:`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`SUPABASE_ACCESS_TOKEN`、`SUPABASE_CLI_VERSION`。
(Cloudflare 的 token 需要的權限見 `docs/deployment-manual.md` 第 8.1 節:Workers Scripts Edit、Account Settings Read、Account Analytics Read。)

**為什麼用 `PROD_` 開頭的名稱,而不是 GitHub Environments**:私人免費 repo 沒有環境審核功能,而且不是每個方案都支援環境密鑰。用名稱區分在任何方案都能用,也讓「prod 的工作流程碰不到 staging 的密鑰、staging 的碰不到 prod 的」可以被測試檢查(`test/ci/prod-deploy.test.ts`)。

### 1.7 限流命名空間

`wrangler.jsonc` 的 `env.production` 用 `namespace_id` 22001、22002、22003(staging 是 21001 到 21003)。它們是帳號層級的識別碼,**必須與 staging 不同**(否則兩個環境共用計數,測試會檢查)。你的帳號若已有別的 Worker 用了這幾個編號,請改成未使用的數字。

---

## 2. 第一次部署

**部署前確認**:`main` 最新的 push 是綠燈(`deploy.yml` 的 `verify` 與 `deploy-staging` 成功),staging 運作正常。

1. GitHub → Actions → **deploy-prod** → Run workflow。
2. **Use workflow from:main**。
3. `mode`:`deploy`。`ref`:**留空**。`confirm`:輸入 `prod`。
4. Run workflow。

流程與預期時間(估計,第一次請守在旁邊):

| 工作 | 做什麼 | 約 |
|---|---|---|
| `guard` | 檢查輸入(確認字樣、只能從 main)與所有憑證、變數(格式、prod 沒有指到 staging) | 1 分鐘 |
| `verify` | 全部測試(近 1700 個)、型別檢查、遷移檢查、gitleaks | 20 到 35 分鐘 |
| `deploy-prod` | 檢查執行期密鑰是否存在 → 推送遷移 → 同步設定 → 匯入題庫 → 產生靜態資產 → 部署 Edge Functions → 建置並部署 Worker → 冒煙測試 | 5 到 10 分鐘 |

**常見的失敗與處理**

| 現象 | 原因與處理 |
|---|---|
| `guard` 失敗,訊息列出缺少的名稱 | 到 GitHub 建立那些 Secrets 或 Variables(訊息裡的名稱就是要建立的名稱)。部署動作完全沒有開始,安全 |
| `guard` 說 prod 指到 staging | `PROD_SUPABASE_PROJECT_REF` 或 `PROD_URL` 填成了 staging 的值。改正後重跑 |
| 「檢查 Worker 執行期密鑰」失敗 | 1.5 的四個密鑰沒設定完整,或設在 staging 的 Worker 上。用 `--env production` 重設 |
| 「檢查 Edge Function 執行期密鑰」失敗 | 1.3 的 `PIN_PEPPER` 沒設,或設在 staging 的專案 |
| `supabase db push` 失敗 | 看日誌的 SQL 錯誤。資料庫在失敗的那個遷移是全部或全不(單一遷移在交易裡);修正後重跑 `deploy` 是安全的(已套用的遷移不會重跑) |
| 冒煙測試失敗 | 看哪一項失敗。常見:Worker 的密鑰設定不對(5xx)、`PROD_URL` 填錯。部署流程已經完成,Worker 已經在線上但有問題 → 依第 6 節判斷要不要回滾(第一次部署沒有舊版可回滾,直接修正後重跑) |

`deploy` 重跑永遠安全:遷移已套用的跳過、設定與題庫是冪等的、Worker 重新部署同一個 commit。

---

## 3. 部署後確認(第一次部署必做)

- [ ] 打開 `PROD_URL`:首頁載入,看得到題庫清單。
- [ ] 打開 `PROD_URL/privacy`:隱私說明可以看到。
- [ ] **Turnstile 實測**(自動化測試做不到真實的人機驗證):在瀏覽器建立一個房間。若停在「需要人機驗證」或一直失敗 → 主機名稱(1.4)填錯,到 Turnstile 小工具修正。
- [ ] 用另一個瀏覽器加入那個房間,互傳訊息、答一題。
- [ ] Supabase(prod 專案)SQL Editor 執行 `docs/hardening.md` 第 1 節的檢查 SQL,**預期 0 列**。
- [ ] SQL Editor 執行 `select jobname, schedule from cron.job;`,看到 `escape-room-cleanup`、`0 * * * *`(若沒有,代表 1.1 的 `pg_cron` 沒有啟用:Database → Extensions 啟用後重跑部署)。
- [ ] Actions → `daily-summary` → Run workflow,勾選 `test_issue`:`summarize-prod` 工作成功,Issues 出現 `[逃脫房間 prod] 測試告警`,Summary 有「Cloudflare 實際」請求數(查詢 `escape-room-prod`)。關閉那張 Issue。
- [ ] Realtime:兩個瀏覽器互傳訊息,即時出現(不是等 30 秒)。若很慢 → publishable key 或 Realtime 金鑰(1.2)有問題,畫面仍然可用(備援輪詢),但容量下修,見 `docs/capacity-and-limits.md`「備援輪詢啟用時的容量下修」。

---

## 4. 第一次部署之後:凍結遷移基準

**回滾要能成立,資料庫就不能被改壞。** 第一次部署成功之後,在 Codespaces 的終端機(Repository → Code → Codespaces → Create codespace on main)執行:

```bash
git pull
npm install
npm run migrations:baseline
git add deploy/migrations-baseline.json
git commit -m "凍結 prod 第一次發佈的遷移基準"
git push
```

之後:
- 已發佈的遷移**不可以再修改**(`supabase db push` 不會重跑它,prod 會和 git 悄悄脫節)。CI 的 `verify` 會擋。
- 新的遷移**只能加**:加欄位(可為空或有預設值)、加資料表、加索引、加函式(新名稱)、補資料。不能刪、不能改名、不能改型別、不能把既有欄位設成不可為空。CI 會擋。
- 之後**每次** prod 部署成功,部署摘要都會提醒你再執行一次 `npm run migrations:baseline` 並提交,把新的遷移也凍結。

要真的刪除舊東西(收縮)時,必須等舊版程式已經不需要(至少**兩個發佈週期**之後,也就是你不會再回滾到那麼舊的版本),並在遷移檔寫 `-- allow-contract: 原因(至少 10 個字)`。檢查會通過,但會輸出警告。

---

## 5. 日常部署

1. 在 `main` 上完成變更,push。`deploy.yml` 自動跑驗證並部署到 **staging**。
2. 在 staging 確認(至少:首頁、建房、互傳訊息、答題)。
3. Actions → `deploy-prod` → Run workflow:`mode = deploy`、`ref` 留空、`confirm = prod`、**Use workflow from = main**。它會部署 `main` 目前最新的 commit(也就是你在 staging 確認過的那個,前提是你沒有在中間又 push)。
4. 部署完成後做第 3 節的簡易版確認(首頁、建房、冒煙測試已自動通過)。
5. 提交新的遷移基準(第 4 節)。

**GitHub Actions 分鐘數**:私人免費 repo 每月 2000 分鐘。每次 push `main` 的 staging 部署約 25 到 40 分鐘(驗證佔大部分);每次 prod 的 `deploy` 再約 25 到 40 分鐘(它會再驗證一次);每日彙總每次不到 1 分鐘。所以**每月大約 25 到 40 次部署**就會用完。要省分鐘數:把多個小變更合併成一次 push;回滾不跑驗證所以很便宜。

---

## 6. 回滾

### 6.1 什麼時候回滾

| 現象 | 做法 |
|---|---|
| 剛部署的 prod 版本有 bug(Worker 或 Edge Function 的邏輯) | **回滾**(下面 6.2),再在 `main` 修正並重新部署 |
| 資料庫遷移造成問題 | **不能回滾資料庫**。用新的遷移修正(向前修正),必要時先回滾 Worker 讓玩家能用 |
| 題庫內容(題目、答案)錯了 | 修改題庫、push、再 `deploy`(匯入題庫是冪等的,新版本取代舊版本)。回滾 Worker 不會回滾題庫 |
| 設定值(`config/limits.json`)不對 | 改回去、push、再 `deploy`;緊急時可在 SQL Editor 直接改 `app_config` |

### 6.2 回滾步驟(約 3 到 5 分鐘)

1. 找到**上一個正常的 commit**:Actions → `deploy-prod` → 找最近一次**成功**的執行 → 執行摘要的 `commit:` 就是那次部署的 commit 完整 SHA(也可以用 `git log` 找)。回滾要回到**不是現在這個**、比較舊的那一個。
2. Actions → `deploy-prod` → Run workflow:
   - **Use workflow from:main**
   - `mode`:**rollback**
   - `ref`:貼上那個 **40 碼**的完整 commit SHA
   - `confirm`:`prod`
3. 它會:檢查輸入(`ref` 要存在、是 `main` 的祖先、不是最新的那個)→ 檢查憑證 → **跳過驗證** → 部署該 commit 的 Edge Functions 與 Worker → 冒煙測試。**不碰資料庫**(不推遷移、不同步設定、不匯入題庫)。
4. 確認:首頁、建房、冒煙測試通過。

回滾本身不需要驗證(被回滾的 commit 當初部署時已經通過驗證),所以很快、很便宜。

### 6.3 為什麼舊版 Worker 可以跑在新版資料庫上

回滾只換 Worker 與 Edge Functions,**資料庫保持在新版**。所以資料庫必須「向前相容」:舊版程式要能跑在比它新的資料庫上。做法是「擴張而不收縮」:
- 第 4 節的規則由 `scripts/ci/check-migrations.mjs` 在每次 `verify` 檢查(靜態)。
- `test/s1/rollback-compat.test.ts` 實際對資料庫做一批只加不改壞的變更(加欄位、加資料表、加索引、加函式、加觸發器),再跑完整遊戲流程,現有的 Worker 必須照常運作。
- 同一個測試也示範了為什麼不能新增「同名但簽章不同」的函式:PostgREST 會因為多載而無法選擇,舊版的呼叫會失敗。

### 6.4 回滾沒有涵蓋的

- 回滾到**基準之前**的 commit(也就是第一次發佈之前的版本)不保證相容(那時的遷移可以改)。
- 已執行過 `allow-contract` 收縮遷移之後,回滾到收縮之前的 commit 不保證相容。這就是為什麼收縮要等兩個發佈週期。
- Cloudflare Workers 本身也有「回到上一個版本」的功能(儀表板 → Workers → `escape-room-prod` → Deployments → Rollback,幾秒內生效)。**這個專案沒有實測過**,而且它只換 Worker,不換 Edge Functions。把它當作最緊急、來不及跑流程時的備用手段。

### 6.5 回滾演練(上線後第二次部署時做一次,必做)

回滾是你在最糟的時候才會用的功能,**不要第一次用就是在出事的時候**。第二次部署 prod 成功之後(這時 prod 有兩個版本),立刻演練一次:

1. 記下現在的 commit(新版)與上一次部署的 commit(舊版,見第 6.2 節第 1 步)。
2. 依 6.2 回滾到舊版。
3. 確認:`rollback` 的執行成功、冒煙測試通過、首頁、建房與互傳訊息正常、**Cloudflare 儀表板的 Deployments 顯示最新一次部署的是舊 commit 的程式**。
4. 再用 `deploy` 模式部署回新版(`ref` 留空,`mode = deploy`),確認一切恢復。
5. 把結果記在下表。

| 日期 | 誰 | 從哪個 commit 回到哪個 commit | 回滾耗時 | 冒煙測試 | 問題 |
|---|---|---|---|---|---|
| (第二次部署後填寫) | | | | | |

**回滾演練只換 Worker 與 Edge Functions,不碰資料庫**,所以演練本身不會改變資料。

---

## 7. 災難復原

### 7.1 情境與前提

雲端專案整個沒了(被刪、帳號問題、區域故障)。**玩家資料是暫時性的**(房間最長存活 30 天,隱私說明明寫沒有備份),所以重建**不還原資料**:題庫與設定都在 git,玩家重新建房即可。

這是有意識的取捨:沒有備份,換來的是簡單與隱私。重建完成之前,遊戲不能玩。

### 7.2 重建步驟(從 git)

與第 1、2 節相同,只是所有東西都是新的:

1. 建新的 Supabase 專案(1.1),取得新的 Reference ID、publishable key、`worker` 與 `ci-import` secret key。
2. 重新產生並匯入 Realtime 金鑰(1.2)、設定 `PIN_PEPPER`(1.3)。
3. 更新 GitHub 的 `PROD_SUPABASE_PROJECT_REF`、`PROD_SUPABASE_DB_PASSWORD`、`PROD_CI_IMPORT_KEY`、`PROD_SUPABASE_PUBLISHABLE_KEY`。
4. 更新 Worker 的執行期密鑰(1.5):`SECRET_KEY`(新專案的 `worker` 金鑰)、`REALTIME_JWT_PRIVATE_JWK`(新金鑰);`IP_HASH_SECRET`、`TURNSTILE_SECRET_KEY` 可以沿用,也可以更新。
5. 跑 `deploy-prod`(`deploy` 模式)。它會推送所有遷移、同步設定、匯入題庫、部署 Edge Functions 與 Worker、跑冒煙測試。
6. 第 3 節的確認。
7. **遷移基準**(第 4 節):新專案的資料庫是用全部遷移從零建立的,基準檔仍然有效(已發佈的遷移沒有變)。

**只有 Cloudflare 的 Worker 沒了**(Supabase 正常):1.5 重新設定四個密鑰,跑 `deploy-prod`。

**只有 Supabase 專案沒了**:上面的 1、2、3、5。Worker 的 `SECRET_KEY` 與 `REALTIME_JWT_PRIVATE_JWK` 必須換成新專案的。

重建之後:所有舊的 session、Realtime token、PIN 雜湊、service key 都無效(新專案換了所有密鑰),玩家重新建房。舊的房間代碼不存在。

### 7.3 演練紀錄

**自動化演練**(`test/s1/dr-drill.test.ts`,每次部署前的測試都會跑):在同一個 Postgres 上另外建一個「全新的專案」(新資料庫、新 PostgREST、全新的 JWT 密鑰、PIN pepper、IP 雜湊密鑰、Realtime 金鑰、service key),用與正式部署**相同的腳本**,依上面的順序重建,再證明新舊專案完全獨立。每一步的耗時(本機,2026-12-13):

| 步驟 | 耗時 |
|---|---|
| 1 建立資料庫並套用所有遷移 | 0.8 秒 |
| 2 同步設定 | 0.1 秒 |
| 3 匯入題庫 | 0.4 秒 |
| 4a 啟動 Edge Function(Credential Service) | 0.6 秒 |
| 4b 啟動 Worker | 4.3 秒 |
| 5 冒煙測試 | 0.3 秒 |
| 6 完整遊戲流程(含等待答題間隔 6.6 秒) | 7.3 秒 |
| **合計** | **13.9 秒** |

它證明:
- 全部遷移能從零套用,新舊資料庫的結構指紋(資料表、欄位、函式、政策、索引、RLS)**完全相同**。
- 設定同步、題庫匯入、冒煙測試(與正式部署相同的腳本)成功;重跑設定同步沒有差異。
- 新專案的 Worker 像正式環境:沒有測試路由。
- 完整的遊戲流程(建房、加入、聊天、答題到破關、回顧、Realtime token)在新專案運作;新的 Realtime token 用新的公鑰驗證通過。
- 舊專案的房間、session、Realtime token、service key、PIN 雜湊在新專案**全部無效**(PIN pepper 已更換:把舊雜湊原封不動複製過去也驗證失敗);舊專案完全沒有被影響。

**這個演練沒有涵蓋**(需要在真實的雲端演練一次):在 Supabase 建專案、設定 Edge Function 密鑰與 Realtime 金鑰匯入、Cloudflare 的 Worker 與 Turnstile、GitHub 的 Secrets 與 Variables、真實網路。

**真實演練**:正式上線前做一次,之後每年一次。做法:依第 7.2 節,但目標是一個**暫時的第三個專案**(不是 staging、不是 prod):建專案 → 設定 → 部署 → 冒煙測試,記錄實際花了多久、哪裡卡住,然後刪掉那個專案與 Worker。把結果填在下表。

| 日期 | 誰 | 總耗時 | 卡住或不順的地方 | 後續 |
|---|---|---|---|---|
| (上線前填寫) | | | | |

---

## 8. 密鑰輪替

| 密鑰 | 多久換 | 怎麼換 | 影響 |
|---|---|---|---|
| `PROD_CI_IMPORT_KEY`(`ci-import` secret key) | **每季** | Supabase(prod)→ API Keys 新建一把 secret key → 更新 GitHub 的 `PROD_CI_IMPORT_KEY` → 手動跑一次 `daily-summary`(會用它)→ 刪掉舊的那把 | 無 |
| Worker 的 `SECRET_KEY`(`worker` secret key) | 疑似外洩時 | Supabase 新建 `worker2` → `npx wrangler secret put SECRET_KEY --env production` 貼新值 → 設定 Edge Function Secret `CREDENTIAL_KEY_NAMES=worker2`(因為 Edge Function 只認名為 `worker` 的金鑰,見 `docs/runtime-secrets.md`)→ 確認建房、加入正常 → 刪掉舊的 | 換的當下請求可能失敗數秒 |
| `PIN_PEPPER` | **只在疑似外洩時** | `supabase secrets set`(或儀表板)設新值 | **所有既有 PIN 失效**;玩家要重新建房(房間本來就最長存活 30 天)。不提供平滑輪替(決定:MVP 不做) |
| `IP_HASH_SECRET` | 疑似外洩時(每月子密鑰自動派生,不需要定期換) | `npx wrangler secret put IP_HASH_SECRET --env production` | 既有的 IP 雜湊失效,節流計數歸零 |
| `REALTIME_JWT_PRIVATE_JWK` | 疑似外洩時,或每年 | 產生新金鑰(手冊第 6 節)→ 匯入 Supabase JWT Keys 為 Standby → `wrangler secret put … --env production` 貼新的私鑰 → 15 分鐘後(舊 token 都過期)刪掉舊金鑰 | 無(新舊 token 在過渡期都有效) |
| `TURNSTILE_SECRET_KEY` | 疑似外洩時 | Turnstile 小工具 Rotate secret → `wrangler secret put … --env production` | 換的當下建房短暫失敗 |
| `CLOUDFLARE_API_TOKEN` | 每年 | 新建 token(同權限)→ 更新 GitHub Secret → 確認部署成功 → 刪舊的 | 無 |
| `SUPABASE_ACCESS_TOKEN` | 每年 | 新建有範圍的 token(不含 `api_gateway_keys_secret_read`)→ 更新 GitHub Secret → 刪舊的 | 無 |
| `PROD_SUPABASE_DB_PASSWORD` | 疑似外洩時 | Supabase → Database → Reset password → 更新 GitHub Secret | `supabase db push` 需要新密碼 |

**換完之後**:跑一次 `deploy-prod`(`deploy` 模式)或至少讓 `guard` 通過(它檢查 Worker 與 Edge Function 的密鑰名稱都在),並確認建房、加入正常。

**外洩時的處理順序**:先撤銷(刪掉外洩的那把)再建新的,不要先建新的再慢慢處理;PIN pepper 與 IP 雜湊密鑰的影響見上表。

---

## 9. 已知限制與還沒在真實環境驗證的

**設計上的限制**
- **額度是硬天花板**:免費方案的額度(Worker 每日 10 萬請求、Realtime 每月 200 萬則訊息、資料庫 500 MB 等)用完時,Cloudflare 與 Supabase 會直接拒絕服務,前端顯示「系統暫時忙碌」畫面並自動重試。**不會自動升級付費,也不會超額計費**;要不要升級是你的決定。
- 沒有備份(隱私說明明寫);重建不還原玩家資料。
- 告警是**每日**一次,不是即時(最長一天的延遲);沒有即時監控。
- 備援輪詢啟用(Realtime 掉線)時,容量大幅縮小:每日場次上限約 100(見 `docs/capacity-and-limits.md`)。
- 共用網路(同一個 Wi-Fi)的玩家共用同一個 IP 雜湊,節流可能互相影響。
- 回滾不回滾資料庫與題庫(第 6 節)。
- GitHub Actions 分鐘數:每月約 25 到 40 次部署(第 5 節)。

**尚未在真實環境驗證**(依各票的結果彙整)
- 真實 Cloudflare 的 CPU 時間(免費方案每個請求 10 ms)、Worker 請求數(每日彙總已接入 Cloudflare Analytics,第一次實跑才知道查詢是否正確)。
- Supabase Realtime 同時連線(約 100,上限 200)與訊息的實際計費。
- Turnstile 在真實瀏覽器的完整流程(本專案用 `interaction-only` 外觀,哪個模式最合適沒有在瀏覽器驗證)。
- `wrangler rollback`(Cloudflare 的版本回復)。
- 排程(`daily-summary`)是否準時、你是否收到 email;`notify-failure` 在真實部署失敗時的行為。
- 瀏覽器 `inert` 是否真的擋住「暫時忙碌」畫面下的鍵盤焦點;螢幕閱讀器實聽。
- 第一次建立 prod Worker 時 `wrangler secret put --env production` 的互動流程(與 staging 的 Hello World 做法等價,但沒有實跑)。
- 真實的災難復原演練(第 7.3 節的表是空的)。

---

## 10. staging 與 prod 的名稱對照

| 項目 | staging | prod |
|---|---|---|
| 工作流程 | `deploy.yml`(push `main` 自動) | `deploy-prod.yml`(只能手動) |
| Cloudflare Worker | `escape-room-staging` | `escape-room-prod`(`wrangler.jsonc` 的 `env.production`) |
| Worker 密鑰指令 | `npx wrangler secret put X` | `npx wrangler secret put X --env production` |
| 限流命名空間 | 21001 到 21003 | 22001 到 22003 |
| Supabase 專案 | `SUPABASE_PROJECT_REF`(variable) | `PROD_SUPABASE_PROJECT_REF`(variable) |
| 資料庫密碼 | `SUPABASE_DB_PASSWORD`(secret) | `PROD_SUPABASE_DB_PASSWORD`(secret) |
| CI 匯入金鑰 | `CI_IMPORT_KEY`(secret) | `PROD_CI_IMPORT_KEY`(secret) |
| 網址 | `STAGING_URL`(variable) | `PROD_URL`(variable) |
| publishable key | `SUPABASE_PUBLISHABLE_KEY`(variable,選用) | `PROD_SUPABASE_PUBLISHABLE_KEY`(variable,**必要**) |
| Turnstile 網站金鑰 | `TURNSTILE_SITE_KEY`(variable,選用) | `PROD_TURNSTILE_SITE_KEY`(variable,**必要**) |
| 共用 | `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`SUPABASE_ACCESS_TOKEN`、`SUPABASE_CLI_VERSION` | 同左 |
| 每日彙總 | `summarize`(每天) | `summarize-prod`(每天;沒設 `PROD_SUPABASE_PROJECT_REF` 就略過) |
| Issue 標題 | `[逃脫房間 staging] …` | `[逃脫房間 prod] …` |
