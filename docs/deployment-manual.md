# 逃脫房間 v3 安裝與部署手冊

給**第一次部署的人**。全程只用瀏覽器,**不需要在自己的電腦安裝任何工具**(不需要 Node.js、Git、終端機)。

> 架構:Cloudflare Workers(Worker + 前端靜態資產)＋ Supabase(PostgreSQL / Edge Function / 即時推送)。由 GitHub Actions 自動驗證並部署。
>
> **最重要的一件事:你的 GitHub Repository 必須設為 Private(私人)。** 題庫的 `pack.yaml` 含有正確答案,公開的 Repository 等於公開答案。本專案附的兩個示範題庫沒有關係,但你自己的題庫一定要放在私人 Repository。

---

## 1. 先看這裡

### 1.1 做完以後你會得到什麼

一個你自己的多人文字解謎網站(網址像 `https://escape-room-staging.你的名稱.workers.dev`),有房間代碼加入、聊天、答題、破關與回顧,附兩個示範題庫。資料庫、帳號與金鑰都在你自己的雲端帳號裡。

### 1.2 費用與時間

- **費用**:Cloudflare、Supabase、GitHub 目前都有可用的免費方案,本專案以免費方案能運作為設計目標(設計目標:同時約 100 位玩家、20 個房間)。各服務的方案內容會改變,請以它們的官方網站為準。免費額度用完時服務會停止回應,**不會自動升級付費,也不會超額計費**。
- **時間**:第一次約 1.5 到 2 小時,其中大約 30 分鐘是等 GitHub Actions 自動跑完驗證與部署(你不用盯著)。

### 1.3 兩個容易踩到的限制(請先知道)

1. **GitHub Actions 分鐘數**:私人 Repository 的免費方案每月有 2000 分鐘。每次部署的驗證約 15 到 35 分鐘,所以**每月大約 25 到 40 次部署**就會用完。把多個小修改合併成一次 push,可以省分鐘數。
2. **Supabase 免費專案閒置約 7 天會被暫停**。本專案每天會自動「保活」一次(第一次成功部署之後才開始),所以正常使用不會被暫停;但**如果你建好專案後超過一週才完成部署**,專案可能已被暫停,見第 13.3 節的處理方式。

### 1.4 名詞說明:staging 與 prod

文件、工作流程與變數名稱裡的 **staging** 指的就是**你的第一套網站**。**你只需要這一套**,它就是你對外使用的網站。

**prod**(正式環境)是進階選項:另外再建一整套獨立的專案,而且只能手動部署,見第 12 節。不確定就不要做。

### 1.5 整體流程

```text
 2 準備帳號
 3 建立你自己的私人 GitHub Repository(用範本複製)
 4 建立 Supabase 專案、金鑰與設定
 5 建立 Cloudflare Worker 與人機驗證(Turnstile)
 6 產生即時推送金鑰(Supabase 與 Cloudflare 各放一份)
 7 設定 Worker 的執行期密鑰
 8 把部署用的憑證放進 GitHub
 9 第一次部署(等約 30 分鐘)
10 部署後確認,並補上隱私說明頁的營運者資訊
```

**請依照順序做。** 第 9 步之前,每一個設定都要完成;缺任何一項,部署會在檢查階段停下並告訴你缺哪一項(不會弄壞任何東西),但你會白等一次驗證的時間。

### 1.6 所有名稱一覽

部署時會碰到下列名稱。不同用途的金鑰**不可以混用**。

| 名稱 | 存放位置 | 用途 | 是否放進 GitHub |
|---|---|---|---|
| `SECRET_KEY` | Cloudflare Worker Secret | Worker 呼叫 Supabase 的 `sb_secret_...` 金鑰(名為 `worker` 的那把) | 否 |
| `IP_HASH_SECRET` | Cloudflare Worker Secret | 安全事件中 IP 雜湊的主密鑰(隨機值) | 否 |
| `TURNSTILE_SECRET_KEY` | Cloudflare Worker Secret | 向 Cloudflare 驗證人機驗證 token 的伺服端密鑰 | 否 |
| `REALTIME_JWT_PRIVATE_JWK` | Cloudflare Worker Secret | 即時推送的簽章私鑰(單行 JSON) | 否 |
| `PIN_PEPPER` | Supabase Edge Function Secret | PIN 雜湊用的隨機值(至少 32 字元) | 否 |
| `CI_IMPORT_KEY` | GitHub Actions Secret | CI 同步設定與匯入題庫用的 `sb_secret_...` 金鑰(名為 `ci-import` 的那把) | 是 |
| `CLOUDFLARE_API_TOKEN` | GitHub Actions Secret | 讓 GitHub Actions 部署 Worker | 是 |
| `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions Secret | Cloudflare 帳號識別碼 | 是 |
| `SUPABASE_ACCESS_TOKEN` | GitHub Actions Secret | Supabase CLI 執行資料庫遷移與部署 Edge Function | 是 |
| `SUPABASE_DB_PASSWORD` | GitHub Actions Secret | Supabase 專案的資料庫密碼 | 是 |
| `SUPABASE_PROJECT_REF` | GitHub Actions Variable | Supabase 專案識別碼(不是密鑰) | 是 |
| `STAGING_URL` | GitHub Actions Variable | 你的 Worker 完整網址,供部署後冒煙測試 | 是 |
| `SUPABASE_CLI_VERSION` | GitHub Actions Variable | 固定的 Supabase CLI 版本(X.Y.Z) | 是 |
| `SUPABASE_PUBLISHABLE_KEY` | GitHub Actions Variable | 專案的 publishable key(`sb_publishable_…`,公開值) | 是 |
| `TURNSTILE_SITE_KEY` | GitHub Actions Variable | Turnstile 的公開網站金鑰(不是密鑰) | 是 |

**GitHub 不需要你另外建立 Personal Access Token**。工作流程使用 GitHub Actions 內建的權限。

**請不要把任何金鑰貼到程式碼、README、Issue 或聊天室裡。**

---

## 2. 準備帳號

你需要三個帳號(都先完成註冊與電子郵件驗證):

1. [GitHub](https://github.com/):存放你自己的 Repository、執行自動部署。
2. [Cloudflare](https://dash.cloudflare.com/):執行 Worker、提供人機驗證。
3. [Supabase](https://supabase.com/dashboard):資料庫與即時推送。

另外請準備一個**密碼管理器**(或一個只有你看得到的筆記),後面會產生並保存好幾個密碼與金鑰。**金鑰建立後通常只會顯示一次**,請當場貼進去保存。

> **GitHub 帳號請用「個人帳號」**,不要放在 GitHub 組織(Organization)底下。密鑰掃描工具 gitleaks 的官方 action 對組織的 Repository 需要另外申請授權碼,個人帳號的 Repository 則免授權碼(見第 13.8 節)。

---

## 3. 建立你自己的私人 GitHub Repository

### 方法 A(建議):用範本複製

1. 開啟本專案的 GitHub 頁面。
2. 點右上角綠色的 **Use this template → Create a new repository**。
   - 如果沒有看到這個按鈕,表示作者尚未把本專案設成範本,請改用「方法 B」。
3. **Owner**:選你的個人帳號。
4. **Repository name**:取你喜歡的名稱,例如 `escape-room`。
5. **Visibility**:選 **Private**。
6. 按 **Create repository**。預期:跳到你自己的新 Repository,根目錄看得到 `package.json`、`wrangler.jsonc`、`src/`、`web/`、`supabase/`、`.github/` 等。

### 方法 B:匯入

1. 開啟 [https://github.com/new/import](https://github.com/new/import)。
2. **Your old repository's clone URL** 填本專案的網址(瀏覽器網址列的網址)。
3. 選你的個人帳號、取名、**Private**,按 **Begin import**,等它完成。

### 3.1 建好之後立刻做的兩件事

1. **取消自動啟動的部署**:新 Repository 建好時,GitHub 可能會自動啟動一次 `deploy`。這時你還沒設定任何金鑰,它一定會失敗,而且會先跑完 15 到 35 分鐘的驗證才發現。請點 **Actions** → 點進那次執行 → 右上角 **Cancel workflow**,省下分鐘數。若失敗時已經產生了「部署失敗」的 Issue,把它關掉即可。
2. **確認 Issues 功能是開著的**(每日告警要用):Repository → **Settings → General → Features** → 勾選 **Issues**。

### 3.2 確認根目錄

回到 Repository 首頁,確認 `package.json`、`package-lock.json`、`README.md`、`wrangler.jsonc`、`src/`、`web/`、`supabase/`、`config/`、`content/`、`.github/workflows/deploy.yml` 都**直接**在根目錄,而不是再多包一層資料夾。

**你不需要編輯 `wrangler.jsonc`**(它不含任何專案專屬的設定;資料庫的位址由部署流程依 `SUPABASE_PROJECT_REF` 自動帶入)。**不要在這個檔案放任何密鑰或網址。**

---

## 4. 建立 Supabase 專案、金鑰與設定

### 4.1 建立專案

1. 登入 [Supabase Dashboard](https://supabase.com/dashboard)。若還沒有 Organization,先建立一個。
2. **New project**。
3. **Name**:例如 `escape-room`。
4. **Database Password**:用密碼管理器產生一個強密碼,**存起來**(第 8 步要用)。
5. **Region**:選離你的玩家近的區域。
6. 按 **Create new project**,等待約 1 到 3 分鐘,直到專案畫面可以操作。

### 4.2 找到 Project Reference

專案的 **Project Reference**(也叫 Reference ID,20 個小寫英文字母與數字)在 **Project Settings → General**,也在瀏覽器網址裡:`https://supabase.com/dashboard/project/<這 20 碼>`。記下它,第 8 步會放進 GitHub 的 `SUPABASE_PROJECT_REF`。

### 4.3 啟用 pg_cron(必做,否則第一次部署會失敗)

資料庫每小時要自動清除過期的房間,這靠 `pg_cron` 擴充功能。

1. Supabase 專案 → **Database → Extensions**。
2. 在搜尋框輸入 `pg_cron`。
3. 把它的開關打開(Enabled)。預期:列表中 `pg_cron` 顯示為已啟用。

**在第一次部署之前先做這一步。**

### 4.4 建立 API 金鑰

到專案的 **Project Settings → API Keys**(介面名稱可能略有不同):

1. 複製 **Publishable key**(`sb_publishable_…` 開頭)。這是公開值,不是密鑰。第 8 步放進 GitHub 的 `SUPABASE_PUBLISHABLE_KEY`。
2. 建立第一把 **Secret API key**,名稱填 `worker`。複製完整金鑰(`sb_secret_…`),存起來。第 7 步會放進 Cloudflare 的 `SECRET_KEY`。
3. 建立第二把 **Secret API key**,名稱填 `ci-import`。複製完整金鑰(`sb_secret_…`),存起來。第 8 步會放進 GitHub 的 `CI_IMPORT_KEY`。

**兩把必須是不同的金鑰**(這樣可以各自撤銷),名稱要照上面寫的。不要使用 `anon` 或舊版(legacy)金鑰。

> **如果你的專案裡只有名為 `default` 的 Secret key、不想新建 `worker`:** Worker 的 `SECRET_KEY` 可以填那把金鑰,但你必須另外在 Supabase **Edge Functions → Secrets** 新增一筆 `CREDENTIAL_KEY_NAMES`,值填那把金鑰的**名稱**(例如 `default`,不是 `sb_secret_...` 的值)。沒有這個設定時,建房與加入都會失敗,畫面顯示「系統忙碌,請稍後再試」。詳見 `docs/runtime-secrets.md`。

### 4.5 建立 Supabase Access Token

GitHub Actions 用它執行資料庫遷移與部署 Edge Function。

1. 開啟 [https://supabase.com/dashboard/account/tokens](https://supabase.com/dashboard/account/tokens)。
2. 建立一個新的 Access Token,名稱例如 `escape-room-deploy`。
3. 若建立畫面讓你選擇權限,請勾選下面這組(已有人在真實部署中逐項驗證過,缺少任何一項部署都會失敗):
   `database_migrations_write`、`edge_functions_write`、`edge_functions_read`、`edge_functions_secrets_read`、`projects_read`、`api_keys_read`、`api_keys_secrets_read`、Connection pooling(Read only)。
4. 複製 Token,存起來。第 8 步放進 GitHub 的 `SUPABASE_ACCESS_TOKEN`。

> **請知道這個風險**:這組權限包含 `api_keys_secrets_read`,名稱看起來就是「能讀取 Secret API key」。所以這個 Token 一旦外洩,可能被用來讀出你的 Secret key。**這是已知並接受的風險**,緩解方式:Token 只放在 GitHub Secret、不進日誌與程式碼;懷疑外洩時立即撤銷並重建;定期輪替(見第 14 節)。
>
> 權限名稱可能隨 Supabase 介面調整,請以建立畫面實際提供的選項為準,並且不要為了讓部署通過而直接授予全部權限。

### 4.6 設定 Edge Function 密鑰 `PIN_PEPPER`

建立房間時,玩家的 PIN 由 Supabase Edge Function(`credential`)雜湊,雜湊會加入一個只存在這裡的隨機值 `PIN_PEPPER`。它**絕不**放進資料庫、GitHub 或程式碼。

1. 用密碼管理器的隨機產生器產生一個**至少 32 字元**的隨機值(建議 64 個英數字元)。
2. Supabase 專案 → **Edge Functions → Secrets**(介面名稱可能略有不同)。
3. 新增一筆 Secret,名稱 `PIN_PEPPER`,值貼上剛產生的隨機值,儲存,並另外存進密碼管理器。

**已經有玩家使用之後,不要更換 `PIN_PEPPER`**:更換後所有既有的 PIN 都會驗證失敗,玩家要重新建房。

---

## 5. 建立 Cloudflare Worker 與人機驗證

### 5.1 找到 Account ID

登入 [Cloudflare Dashboard](https://dash.cloudflare.com/),選擇你的帳號,在 **Workers & Pages** 的概覽頁右側(或帳號首頁帳號名稱旁的選單)找到 **Account ID**,複製存起來。第 8 步放進 GitHub 的 `CLOUDFLARE_ACCOUNT_ID`。它是帳號識別碼,不是密鑰。

### 5.2 建立 Worker

本專案是 **Worker + 靜態資產**,**不是 Cloudflare Pages**。

1. **Workers & Pages → Create application**(介面名稱可能略有不同),建立 **Worker**。
2. 選 **Hello World** 範本。**不要選 Pages,也不要選純靜態網站。**
3. **Worker 名稱必須是:`escape-room-staging`**(照這樣打,不要改)。
4. 按 **Deploy**。預期:出現一個「Hello World」的預設頁面。它稍後會被 GitHub Actions 部署的正式程式取代。

第一次使用 Workers 時,Cloudflare 可能會要你先註冊一個 **workers.dev 子網域**,請取一個你喜歡的名稱。

### 5.3 記下你的網址

Worker 頁面 → **Settings → Domains & Routes**(或頁面上的 **Visit** 連結),你會看到:

```text
https://escape-room-staging.<你的子網域>.workers.dev
```

複製這個完整網址(要有 `https://`,結尾有沒有 `/` 都可以)。第 8 步放進 GitHub 的 `STAGING_URL`,Turnstile 小工具的主機名稱也要用到它。

### 5.4 Turnstile(人機驗證)

建立房間需要通過 Cloudflare Turnstile。你有兩個選擇:

**(a) 第一次先用官方測試金鑰(最快,先確認全部運作)**

| 放在哪裡 | 名稱 | 值 |
|---|---|---|
| Cloudflare Worker Secret(第 7 步) | `TURNSTILE_SECRET_KEY` | `1x0000000000000000000000000000000AA` |
| GitHub Variable(第 8 步) | `TURNSTILE_SITE_KEY` | `1x00000000000000000000AA` |

兩把必須成對使用。**它們只能用於測試**:測試用的伺服端密鑰會接受任何測試 token,等於沒有人機驗證。

**(b) 直接建立真的 Turnstile 小工具(建議在對外開放前一定要做)**

1. Cloudflare Dashboard → **Turnstile → Add widget**。
2. **Widget name**:例如 `escape-room`。
3. **Hostname**:加入第 5.3 節的 `escape-room-staging.<你的子網域>.workers.dev`(只填主機名稱,不含 `https://`)。**填錯的話,網頁上的人機驗證會失敗,建房會被擋住。**
4. **Widget Mode**:選 **Managed**。
5. 建立後,複製 **Site Key**(公開,放 `TURNSTILE_SITE_KEY`)與 **Secret Key**(放 `TURNSTILE_SECRET_KEY`)。

先用 (a) 的話,日後要換成真的:建立小工具,把真的 Secret Key 覆寫到 Worker 的 `TURNSTILE_SECRET_KEY`,把真的 Site Key 改到 GitHub 的 `TURNSTILE_SITE_KEY`,再重新部署一次(網站金鑰是建置時帶入前端的)。

---

## 6. 產生即時推送金鑰

即時推送讓聊天與換關立刻出現在所有人的畫面上,不用每隔幾秒詢問伺服器。沒有它網站仍然能用(自動退回每 30 秒輪詢),但部署前檢查會要求 `REALTIME_JWT_PRIVATE_JWK` 這個密鑰存在。

這個金鑰要**同一把**同時放進 Supabase 與 Cloudflare。

1. **取得產生金鑰的網頁**:在你的 GitHub Repository 開啟 `scripts/probes/p1-realtime-check.html`,按右上角的下載圖示(**Download raw file**),存到你的電腦,雙擊用瀏覽器開啟。它完全在你的瀏覽器裡執行,不需要安裝任何東西。
2. 按步驟 1 的 **「產生 ES256 金鑰」**。私鑰會顯示在文字框裡(只存在這個分頁的記憶體,不會傳到任何地方)。**請務必產生新的,不要使用別人給你的金鑰。**
3. 把整段私鑰(單行 JSON)複製下來。
4. **放進 Supabase**:專案 → **Project Settings → JWT Keys → Create a new Standby Key**,勾選 **Import an existing private key**,貼上私鑰,建立。**保持 Standby,不要切成 In use。**(切成 In use 會讓 Supabase Auth 之後用這把金鑰簽發它自己的 JWT。)
5. **放進 Cloudflare**:這一步在第 7.4 節做,貼上**同一把**私鑰。
6. 這時**先不要關掉那個分頁**。等第 7.4 節貼完之後再關(私鑰就從記憶體消失)。私鑰最後只存在 Cloudflare Secret 與 Supabase 的金鑰設定這兩個地方;不要存成檔案、不要貼到別處。

> **第一次部署後**,在全新的 Supabase 專案上,第一次有人訂閱即時推送時可能先出現「找不到分割區」的錯誤,幾分鐘內會自己恢復。這段期間網站會自動用輪詢,玩家不會察覺。

---

## 7. 設定 Worker 的執行期密鑰

這些密鑰只放在 Cloudflare,**GitHub 讀不到、也不需要**。

進入 Cloudflare → **Workers & Pages → `escape-room-staging` → Settings → Variables and Secrets**(部分介面放在 Settings 的 Variables 區段)。對下面四個名稱,各按 **Add**,**類型選 Secret**:

### 7.1 `SECRET_KEY`

值:第 4.4 節的 **`worker`** 金鑰(`sb_secret_…`)。

### 7.2 `IP_HASH_SECRET`

值:至少 32 位元組的隨機資料,用密碼管理器產生 64 個英數字元即可。不要用姓名、生日、一般密碼或可猜測的字串。

這是 IP 雜湊的主密鑰,系統會依年月自動派生每月的子密鑰,**不需要每月手動更換**。遺失或外洩時才需要更換(更換只會讓既有 IP 雜湊失效,節流計數歸零)。

### 7.3 `TURNSTILE_SECRET_KEY`

值:第 5.4 節的 Turnstile 伺服端密鑰(測試用或真的)。

### 7.4 `REALTIME_JWT_PRIVATE_JWK`

值:第 6 節產生的**同一把**私鑰(整段單行 JSON)。貼完後可以關閉產生金鑰的那個分頁。

### 7.5 檢查

在 Variables and Secrets 清單確認有這四個名稱,**類型都是 Secret**:`SECRET_KEY`、`IP_HASH_SECRET`、`TURNSTILE_SECRET_KEY`、`REALTIME_JWT_PRIVATE_JWK`。

Cloudflare 不會再次顯示已保存的 Secret 明文,這是正常的。第 9 步的部署會先檢查這些名稱是否存在,缺少就在任何部署動作之前停止。

**不要**把這些值放進 GitHub、`wrangler.jsonc` 或程式碼。

---

## 8. 把部署用的憑證放進 GitHub

GitHub Repository → **Settings → Secrets and variables → Actions**。

### 8.1 建立 Cloudflare API Token

1. Cloudflare Dashboard → **My Profile → API Tokens → Create Token → Create Custom Token**(自訂 Token,**不要用範本**,範本的權限太多)。
2. 權限只勾這三項(**Account** 範圍):
   - **Workers Scripts → Edit**(部署 Worker)
   - **Account Settings → Read**
   - **Account Analytics → Read**(每日彙總查 Worker 的真實請求數;名稱以儀表板顯示為準)
   - 只有你要用自己的網域路由時,才再加 **Zone → Workers Routes → Edit**;只用 `workers.dev` 網址不需要。
3. **Account Resources** 限定到你這個 Cloudflare 帳號。
4. 建立後複製 Token(只會顯示一次),存起來。

**不要使用 Global API Key。** 同一個 Token 同時負責部署與每日彙總的分析讀取,不需要管理兩個。若部署或彙總提示缺少權限,只補缺的那一項,不要擴大成整個帳號的管理權限。

### 8.2 新增 5 個 Repository Secrets

**Secrets** 分頁 → **New repository secret**,逐一建立:

| Secret 名稱 | 填入內容 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 第 8.1 節的 Cloudflare API Token |
| `CLOUDFLARE_ACCOUNT_ID` | 第 5.1 節的 Account ID |
| `SUPABASE_ACCESS_TOKEN` | 第 4.5 節的 Supabase Access Token(**不是** `sb_secret_…`) |
| `SUPABASE_DB_PASSWORD` | 第 4.1 節的資料庫密碼(**不是** API 金鑰) |
| `CI_IMPORT_KEY` | 第 4.4 節名為 `ci-import` 的 `sb_secret_…` 金鑰 |

不要把 `SECRET_KEY` 或 `IP_HASH_SECRET` 放進 GitHub;它們是 Cloudflare Worker 的執行期密鑰。

### 8.3 新增 Repository Variables

**Variables** 分頁 → **New repository variable**:

| Variable 名稱 | 值 |
|---|---|
| `SUPABASE_PROJECT_REF` | 第 4.2 節的 20 碼 Project Reference |
| `STAGING_URL` | 第 5.3 節你的 Worker 完整網址(`https://…workers.dev`;不能只填網域名稱) |
| `SUPABASE_CLI_VERSION` | `3.0.0`(說明如下) |
| `SUPABASE_PUBLISHABLE_KEY` | 第 4.4 節的 publishable key(`sb_publishable_…`)。**不要填 `sb_secret_…`** |
| `TURNSTILE_SITE_KEY` | 第 5.4 節的 Turnstile 網站金鑰(測試用或真的) |

**關於 `SUPABASE_CLI_VERSION`**:必須是 **X.Y.Z** 格式(例如 `3.0.0`),**不可以填 `latest`,也不要加 `v`**。為什麼要固定版本:新版 Supabase CLI 的行為會改變(例如 `db push` 在 CI 需要 `--yes`),不固定版本會讓部署在沒有任何程式變動時突然失敗。`3.0.0` 是已經在真實部署中驗證過可用的版本,**不確定就填它**。想換成較新的版本,可以用下面任一種方式查:

1. 到 GitHub → Actions → 最近一次成功的部署 → `deploy-staging` → 展開 **Print Supabase CLI version** 步驟,日誌會印出版本。
2. 展開 **Run supabase/setup-cli@…** 步驟,日誌中的下載網址含有 `/download/vX.Y.Z/`。
3. 在自己的電腦安裝 Supabase CLI 後執行 `supabase --version`。

換版本之前請先確認部署能正常完成,不要同時改好幾樣東西。

**`SUPABASE_PUBLISHABLE_KEY`**:沒設定時部署仍會成功,但即時推送連不上,前端會自動改用每 30 秒的備援輪詢,功能正常只是比較慢。
**`TURNSTILE_SITE_KEY`**:沒設定時部署仍會成功,但前端不會送出人機驗證 token,**建立房間會得到「需要人機驗證」的錯誤**。所以實際上也需要設定。

### 8.4 檢查清單

| 類型 | 名稱 | 必要 |
|---|---|---|
| Secret | `CLOUDFLARE_API_TOKEN` | 是 |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | 是 |
| Secret | `SUPABASE_ACCESS_TOKEN` | 是 |
| Secret | `SUPABASE_DB_PASSWORD` | 是 |
| Secret | `CI_IMPORT_KEY` | 是 |
| Variable | `SUPABASE_PROJECT_REF` | 是 |
| Variable | `STAGING_URL` | 是 |
| Variable | `SUPABASE_CLI_VERSION` | 是 |
| Variable | `SUPABASE_PUBLISHABLE_KEY` | 建議 |
| Variable | `TURNSTILE_SITE_KEY` | 建議(沒有它就無法建立房間) |

**確認以下三件事**(部署最常因此失敗):

1. 名稱的大小寫與底線完全一致,Secret 與 Variable 沒有放錯分頁。
2. 這個 Repository 就是你剛建立的那個,不是別的 Repository 或組織。
3. `SECRET_KEY`(Cloudflare)、`CI_IMPORT_KEY`、`SUPABASE_PROJECT_REF`、`SUPABASE_DB_PASSWORD` 全部屬於**同一個** Supabase 專案。

部署前會檢查這些名稱是否存在,缺少任何一項就會停止。檢查不會把值輸出到日誌。

另外,部署前也會檢查兩個**公開值**的格式,錯了就停止並指出名稱:`SUPABASE_PUBLISHABLE_KEY` 必須是 `sb_publishable_` 開頭(誤填成 `sb_secret_` 開頭的 Secret 金鑰會被擋下,因為這個值會被送到每位玩家的瀏覽器);`TURNSTILE_SITE_KEY` 必須是 `0x` 開頭的網站金鑰(或 Cloudflare 官方的 `1x`、`2x`、`3x` 測試金鑰)。**如果你用的是測試金鑰,部署仍會成功,但 Actions 的執行頁面會出現黃色警告**,提醒你對外開放前換成真的(第 5.4 節)。

---

## 9. 第一次部署

**開始前確認**:第 4 到 8 節全部完成(特別是 4.3 的 `pg_cron`、7.5 的四個 Worker Secret、8.4 的清單)。

### 第 1 步:啟動部署

1. GitHub Repository → **Actions** → 左側選 **deploy**。
2. 右上角 **Run workflow**,分支選 `main`,按綠色的 **Run workflow**。
3. 預期:列表上出現一筆新的執行,狀態是黃色圓圈(執行中)。

之後每次 push 到 `main` 都會自動執行同樣的流程。

### 第 2 步:等待(約 20 到 40 分鐘)

點進那次執行,你會看到兩個工作:

| 工作 | 做什麼 | 約 |
|---|---|---|
| `verify` | 型別檢查、設定與題庫檢查、遷移檢查、完整測試(近 1700 個)、密鑰掃描 | 15 到 35 分鐘 |
| `deploy-staging` | 檢查憑證與密鑰是否存在 → 資料庫遷移 → 同步設定 → 匯入題庫 → 部署 Edge Function → 建置前端 → 部署 Worker → 冒煙測試 | 5 到 10 分鐘 |

你不需要一直盯著,等它變成綠色勾勾就好。`verify` 沒通過時,`deploy-staging` 不會執行。

### 第 3 步:看結果

- **兩個工作都是綠色勾勾**:部署成功,進入第 10 節。
- **有紅色叉叉**:點開第一個紅色叉叉的步驟,看最後幾行錯誤訊息,對照第 13 節。**不要直接重複部署,也不要為了讓它通過而放大 Token 權限**;先依錯誤類型檢查對應設定。修好設定後,在同一次執行頁面按 **Re-run failed jobs** 即可(已通過的 `verify` 不會重跑,省分鐘數)。

### 部署流程的細節(想知道才看)

```text
push main / 手動執行
   │
   ▼  verify
   │   checkout → Node.js 22 → npm ci → 安裝固定版本 PostgREST
   │   → 型別檢查 → 設定檔檢查 → 遷移檢查 → 題庫離線檢查 → 完整測試 → gitleaks 密鑰掃描
   ▼  deploy-staging(verify 成功才執行)
       檢查 GitHub Secrets / Variables → 檢查 Worker 密鑰名稱 → 檢查 Edge Function 密鑰名稱
       → supabase db push → 同步 config/limits.json → 匯入 content/packs 題庫(含圖片)
       → 產生圖片靜態資產 → 產生公開的 themes.json → 部署 Edge Functions
       → 建置前端 → wrangler deploy → 冒煙測試 → 刪除已回收的圖片
```

冒煙測試會檢查:`/api/health` 回傳 HTTP 200 且內容是 `{ "ok": true }`;首頁回傳 HTML 且帶有 Content-Security-Policy 與 `nosniff` 標頭;不存在的路徑回傳 404。它最多重試 12 次、每次間隔 5 秒,以容忍資料庫遷移後結構快取短暫更新。

---

## 10. 部署後確認

### 10.1 必做的確認(約 15 分鐘)

- [ ] **網站打得開**:開啟你的 `STAGING_URL`,看得到首頁與兩個示範題庫。
- [ ] **健康檢查**:開 `你的網址/api/health`,預期看到 `{"ok":true}`。
- [ ] **玩一場**:在電腦建立一個房間(記下房間代碼、暱稱與 PIN);用另一個瀏覽器或手機加入同一個房間;互傳訊息、答一題。預期:訊息即時出現(不是等 30 秒),答對後換關。
  - 停在「需要人機驗證」或一直失敗:Turnstile 設定有誤,見第 13.13 節。
  - 顯示「系統忙碌,請稍後再試」:見第 13.7 節。
- [ ] **隱私說明頁**:開 `你的網址/privacy`,預期看得到隱私說明。**然後補上你的營運者資訊,見 10.2。**
- [ ] **清除排程**:Supabase → SQL Editor,執行 `select jobname, schedule from cron.job;`,預期看到 `escape-room-cleanup`、`0 * * * *`。整點之後再執行 `select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;`,預期 `status` 是 `succeeded`。
- [ ] **權限檢查**:Supabase → SQL Editor,貼上 `docs/hardening.md` 第 1 節那一整段 SQL 執行。**預期結果是 0 列**(整張表是空的)。任何一列都代表匿名或已登入角色對我們的資料表、函式或序列還有權限,請把那幾列貼在 Issue 中(不含任何密鑰)回報。
- [ ] **每日彙總**:Actions → 左側 `daily-summary` → **Run workflow** → 分支選 `main`、**勾選 `test_issue`** → 執行。預期:約 30 秒內成功;Repository 的 **Issues** 出現 `[逃脫房間 staging] 測試告警 <日期>`;執行頁面的 Summary 有數字。把測試 Issue 關掉。若 Summary 寫「Cloudflare 真實請求數取得失敗」,Issue 內文會寫原因,多半是 Cloudflare Token 缺 **Account Analytics → Read** 權限。
- [ ] **保活排程**:Cloudflare → Workers & Pages → `escape-room-staging` → **Settings → Triggers**,預期看到 Cron Trigger,顯示為每天 03:23(UTC)。隔天可以在 **Observability** 看到排程執行成功(選看)。

### 10.2 補上隱私說明頁的營運者資訊(對外開放前必做)

隱私說明頁(`web/privacy.html`)說明網站收集什麼資料、保存多久、與誰共用,內容與程式的行為一致。但它**沒有寫是誰在營運這個網站、怎麼聯絡**——這是**你**的資訊,我們無法替你填。

1. 在你的 Repository 開啟 `web/privacy.html`,按右上角的鉛筆(Edit this file)。
2. 找到 `<p>這個網站是多人文字解謎遊戲。…</p>` 那一段,在它的**下一行**貼上:

   ```html
       <h2>營運者</h2>
       <p>本站由〈你的名稱或單位〉營運。聯絡方式:〈你的電子郵件或其他聯絡管道〉。</p>
   ```

   並把〈 〉裡的文字換成你的真實資訊。
3. 按 **Commit changes…**,選 **Commit directly to the main branch**。這會觸發一次新的部署(同樣約 20 到 40 分鐘)。
4. 部署完成後開 `/privacy` 確認看得到。

**重要**:這份隱私說明是對**程式實際行為**的技術性描述,**不是法律意見**。如果你在有個資或隱私法規的地區對外提供服務,例如服務對象包含歐盟或未成年人,請自行評估法規要求,必要時諮詢專業人士。若你改動了資料保存期限(`config/limits.json`),要一起更新這個頁面(測試會提醒)。

### 10.3 選做的確認

- 鍵盤操作(Tab、Enter、Esc)走完一場遊戲:步驟見 `docs/degraded-privacy-a11y.md` 第 3 節。
- 玩完一場真實的遊戲後,在 Cloudflare 儀表板看 Worker 的 CPU time(免費方案每個請求 10 ms 上限),在 Supabase 的 Realtime 報表看同時連線與訊息數。對照見 `docs/capacity-and-limits.md`「在你的網站上驗證真實用量」。

完成以上項目,你的網站就可以使用了。

---

## 11. 日常更新與維護

你不需要任何本機工具:在 GitHub 網頁直接編輯單一文字檔,按 **Commit changes…** → **Commit directly to the main branch** 即可。每次 push 到 `main`,都會自動執行第 9 節的流程。

需要一次改多個檔案、或需要執行指令時,使用 **GitHub Codespaces**:Repository → **Code → Codespaces → Create codespace on main**。這是在瀏覽器裡執行的雲端環境,**不是在你的電腦安裝工具**,需要你的帳號有可用的 Codespaces 配額。修改完用左側 **Source Control** 面板輸入說明、**Commit** 並 **Sync/Push**。

### 11.1 新增或修改題庫

題庫放在 `content/packs/<題庫資料夾>/pack.yaml`,格式與規則見 `docs/content-packs.md`(含附圖的規則)。部署時會自動把題庫匯入資料庫並產生公開題庫清單。

**題庫含正確答案,所以 Repository 必須維持 Private。**

### 11.2 調整系統上限

所有可調整的上限集中在 `config/limits.json`。改完後要在 **Codespaces 的終端機**執行:

```bash
npm install
npm run config:gen
npm run config:check
```

並把產生出來的 `shared/limits.generated.ts` 一起提交(忘了會讓 `verify` 失敗)。

**PIN 最短長度預設是 6 位數字**(100 萬種組合)。系統另有登入節流與人機驗證擋住暴力猜測。如果你的玩家都是熟人、想要比較好記,可以在 `config/limits.json` 把 `pin_min` 調低(最低 4,上限 8);對外公開的網站建議維持 6 以上。**已經有玩家用舊長度註冊之後再調高 `pin_min`,他們重新登入時會因為 PIN 太短而失敗,所以請在開放給玩家之前決定好。**

### 11.3 清除、保活、告警

- 資料庫每小時自動清除過期的房間、安全事件與舊題目版本;Worker 每天保活一次(避免免費專案閒置被暫停)。說明見 `docs/cleanup-and-keepalive.md`。
- GitHub Actions 的 `daily-summary` 每天跑一次,用量超過門檻、額滿、健康檢查失敗、部署失敗都會自動開一張 GitHub Issue(你會收到 email)。說明見 `docs/daily-summary.md`。處理完請手動關掉 Issue。
- 如果你想知道容量上限與免費額度的對照:`docs/capacity-and-limits.md`。

### 11.4 取得作者之後的新版本

用範本複製出來的 Repository **不會自動同步**原作者的更新。想要新版本時(較進階,需要 Codespaces):

1. 在你的 Codespaces 終端機執行(把網址換成原作者 Repository 的網址):

   ```bash
   git remote add upstream https://github.com/<原作者>/<原 Repository>.git
   git fetch upstream
   git merge upstream/main --allow-unrelated-histories
   ```

2. 如果出現衝突(你改過的檔案),依 Codespaces 的衝突畫面逐一選擇保留哪一邊,處理完 Commit 並 Push。
3. 本專案的資料庫遷移**只會新增、不會修改既有檔案**,所以合併新版是安全的;合併前請先看原作者的更新說明。

若不熟悉這些操作,也可以只挑你需要的修正,手動在網頁上複製貼上。

### 11.5 省 Actions 分鐘數

- 把多個小修改合併成一次 push。
- **Pull Request 也會跑一次完整驗證**(`ci.yml`,只驗證、不部署、不用任何憑證),所以每個 PR 都會用掉約 15 到 35 分鐘。Dependabot 每週開的更新 PR 已經分組並限制同時開啟的數量(`.github/dependabot.yml`);如果你的分鐘數很吃緊,可以把 `schedule.interval` 改成 `monthly`,或只在需要時才合併 PR。同一個 PR 又收到新的推送時,舊的驗證會自動取消。
- 驗證失敗時,用 **Re-run failed jobs**,不要重新 Run workflow。
- 用量超過免費額度時,GitHub 會停止執行 Actions;你的網站不受影響(只是無法部署新版)。

---

## 12. 上線 prod(進階,選用)

**一般使用者不需要這一節。** 第 1 到 10 節完成的那一套就是你的網站。

prod 是**另外一整套完全獨立的專案**(Supabase 專案、Worker、密鑰、Turnstile 小工具都不同),**只能手動部署**。適合已經有玩家、想把「測試新版」與「對外服務」分開的情況。完整的一次性設定、第一次部署、回滾、災難復原與密鑰輪替見 **`docs/prod-runbook.md`**。

GitHub 上要為 prod 另外建立的名稱(`PROD_` 開頭;其餘與第一套共用):

| 種類 | 名稱 | 說明 |
|---|---|---|
| Secret | `PROD_SUPABASE_DB_PASSWORD` | prod 專案的資料庫密碼 |
| Secret | `PROD_CI_IMPORT_KEY` | prod 專案名為 `ci-import` 的 secret key |
| Variable | `PROD_SUPABASE_PROJECT_REF` | prod 專案的 20 碼 Reference ID |
| Variable | `PROD_URL` | prod Worker 的 https 網址 |
| Variable | `PROD_SUPABASE_PUBLISHABLE_KEY` | prod 專案的 publishable key(`sb_publishable_…`);prod 必要 |
| Variable | `PROD_TURNSTILE_SITE_KEY` | prod 的 Turnstile 網站金鑰;prod 必要 |

任何一項缺少、格式不對,或和第一套的值相同,`deploy-prod` 都會在部署動作之前中止並指出名稱。

(交叉檢查用的內部變數 `STAGING_SUPABASE_PROJECT_REF` 與 `STAGING_URL` 由工作流程自動帶入第一套的值,**不需要手動建立**。)

---

## 13. 常見問題排除

先看**第一個失敗步驟**的錯誤訊息(Actions → 失敗的執行 → 第一個紅色叉叉的步驟),再對照下面。

### 13.1 顯示缺少部署設定,或「部署設定的格式有問題」

如果訊息是 `SUPABASE_PUBLISHABLE_KEY 填成了 secret key`:你把 Secret 金鑰貼到了公開金鑰的位置。**請立刻把那把 Secret 金鑰視為外洩**:到 Supabase 撤銷它並建立新的(第 14 節),再把正確的 `sb_publishable_…` 填進去。

檢查 **Settings → Secrets and variables → Actions**:

- 5 個 Secret 的名稱大小寫與底線是否完全一致。
- `SUPABASE_PROJECT_REF`、`STAGING_URL`、`SUPABASE_CLI_VERSION` 是否放在 **Variables**,而不是只建立在 Secrets;`SUPABASE_CLI_VERSION` 必須是 X.Y.Z 格式。
- 是否建立在正確的 Repository,而不是其他 Repository 或組織。

### 13.2 顯示缺少 Worker 執行期密鑰,或缺少 Edge Function 密鑰

Cloudflare → Workers & Pages → `escape-room-staging` → Settings → Variables and Secrets,確認四筆類型為 **Secret** 的項目:`SECRET_KEY`、`IP_HASH_SECRET`、`TURNSTILE_SECRET_KEY`、`REALTIME_JWT_PRIVATE_JWK`。缺少就依第 7 節新增;確認 Worker 名稱是 `escape-room-staging`。若訊息是缺少 Edge Function 密鑰 `PIN_PEPPER`,依第 4.6 節新增。

### 13.3 `supabase link` 或 `supabase db push` 失敗

- **訊息是 `project is paused`(專案已暫停)**:Supabase 免費專案閒置約 7 天會被暫停。到訊息裡的網址(`https://supabase.com/dashboard/project/<你的專案>`)按 **Restore project**,等狀態變成 Active(約 1 到 3 分鐘),再回 GitHub 按 **Re-run failed jobs**。**不需要改任何程式、也不用重新 push。** 第一次成功部署之後,每天的保活排程就會避免再次被暫停。
- **訊息跟 `pg_cron` 或 `extension` 有關**:第 4.3 節沒做。到 **Database → Extensions** 啟用 `pg_cron`,再 **Re-run failed jobs**。
- **密碼錯誤**:`SUPABASE_DB_PASSWORD` 要是該專案的資料庫密碼(在 Supabase 的 **Database → Reset password** 可以重設,重設後記得更新 GitHub Secret)。
- **權限不足**:`SUPABASE_ACCESS_TOKEN` 要具備第 4.5 節的權限;不要誤把 `sb_secret_…` 填到這裡。
- **SQL 錯誤**:看日誌中的 SQL 訊息。單一遷移是全有或全無(在交易裡);修正後重跑是安全的,已套用的遷移不會重跑。

遷移檔位於 `supabase/migrations/`,一般情況下不需要手動執行任何 SQL。

### 13.4 設定同步或題庫匯入失敗

- `CI_IMPORT_KEY` 是否為名為 `ci-import` 的 `sb_secret_…`。
- `SUPABASE_PROJECT_REF` 與 `CI_IMPORT_KEY` 是否屬於同一個專案。
- 你修改的 `config/limits.json` 是否通過 `npm run config:check`(見第 11.2 節);題庫是否通過離線檢查(`node scripts/content/import.mjs --check`)。

### 13.5 Worker 回應資料庫錯誤

資料庫位址由 `SUPABASE_PROJECT_REF` 自動帶入,所以不需要檢查任何檔案。請確認:

1. GitHub Variable `SUPABASE_PROJECT_REF` 是正確專案的 Ref(沒有多餘空白)。
2. Cloudflare Worker 的 `SECRET_KEY` 是**同一個** Supabase 專案的 `worker` Secret API key。
3. 沒有誤用 `CI_IMPORT_KEY` 取代 `SECRET_KEY`。

修正後重新部署(Actions → deploy → **Run workflow**)。

### 13.6 部署一開始就停止,訊息說明 `SUPABASE_CLI_VERSION`

代表這個 Variable 缺少、填了 `latest`,或格式不是 X.Y.Z。依第 8.3 節填入(例如 `3.0.0`)。

### 13.7 建房或加入一律顯示「系統忙碌,請稍後再試」,但首頁與 `/api/health` 正常

最常見的原因是 Edge Function `credential` 拒絕了 Worker 的呼叫:Worker 的 `SECRET_KEY` 所屬的金鑰名稱不是 `worker`(例如是 `default`)。處理:在 Supabase **Edge Functions → Secrets** 新增 `CREDENTIAL_KEY_NAMES`,值填該金鑰的**名稱**(例如 `default`);或新建名為 `worker` 的 secret key 並更新 Worker 的 `SECRET_KEY`。其他可能:`PIN_PEPPER` 未設定或少於 32 字元。到 Supabase **Edge Functions → credential → Logs** 看有沒有 401 或 `credential_failed`。

### 13.8 `verify` 的密鑰掃描(gitleaks)失敗

- **日誌寫需要授權碼(license)**:你的 Repository 放在 GitHub **組織**底下。gitleaks 的官方 action 對組織的 Repository 需要另外申請授權碼,個人帳號則免授權碼。最簡單的做法是把 Repository 放在個人帳號下(第 2 節)。
- **日誌指出某個檔案某一行有疑似金鑰**:先確認它是不是真的金鑰。**如果是真的金鑰,不要只刪掉文字,要立刻撤銷並重建那把金鑰**(Git 歷史裡還找得到它)。如果是誤判(例如測試用的假字串),在該行行尾加上註解 `// gitleaks:allow` 放行(本專案的測試檔就是這樣處理的)。
- 掃描步驟需要 `GITHUB_TOKEN`(已在 `deploy.yml` 設定),否則 action 會因 API 限流而誤判成需要授權碼。你不需要做任何事。

### 13.9 匯入題庫時圖片失敗

- **驗證階段失敗(`verify` 或 `import.mjs --check`)**:訊息會指出題目 ID 與檔名,例如格式不符、副檔名與內容不一致、尺寸或大小超過上限、缺少 `alt`、`media/` 內有沒被引用的檔案。依訊息修正後重新 push;規則見 `docs/content-packs.md` 的「附圖」。
- **上傳失敗(訊息含「上傳 images/… 失敗:HTTP …」)**:資料庫已經寫入、圖片標為「待上傳」,**重跑 workflow 就會只補上傳失敗的那幾張**(不會產生新版本)。
  - `HTTP 401` 或 `403`:`CI_IMPORT_KEY` 不是這個專案的 Secret API key,或該金鑰已被撤銷。
  - `HTTP 404`(bucket 找不到):遷移沒有建立 `puzzle-media`。到 Supabase **Storage** 看是否有私有的 `puzzle-media`;沒有就代表遷移沒套用(看 `supabase db push` 步驟)。
  - `HTTP 413`:單張圖超過上限(2 MiB)。
  - `HTTP 5xx` 或無法連線:Supabase 暫時故障,稍後重跑。
- **`gen-media` 失敗,訊息含「雜湊不符」**:Storage 裡某個舊圖的內容與資料庫記錄不同,**部署會中止、不發佈**(防止被竄改的檔案上線)。請不要手動修改 Storage 裡的檔案,並在 Issue 回報。
- **`gen-media` 警告「略過」**:某張舊圖從未上傳成功、本機匯入包也沒有它。這不會擋住部署,只有「那個舊版本的房間」看不到那張圖(會顯示替代文字)。

### 13.10 冒煙測試失敗

用瀏覽器開啟 `你的網址/api/health`,預期為 HTTP 200,內容 `{ "ok": true }`。若首頁正常但 API 失敗,優先檢查 Worker 與 Supabase 設定(第 13.5 節);若 API 正常但首頁失敗,檢查前端建置與靜態資產部署。

### 13.11 GitHub 找不到專案檔案,或 workflow 沒有啟動

- `package.json`、`wrangler.jsonc`、`src/`、`web/`、`supabase/`、`.github/` 是否都直接在 Repository 根目錄。
- Workflow 路徑是否為 `.github/workflows/deploy.yml`。
- 修改是否已經 Commit 到 `main`(只存在 Codespaces 尚未推送的變更不會觸發)。
- Repository → **Actions** 頁面是否被停用(有的帳號預設需要手動啟用)。

### 13.12 `verify` 逾時,或提示分鐘數用完

- `verify` 的逾時是 45 分鐘,一般 15 到 35 分鐘能完成。偶爾較慢時重跑一次;若穩定逾時,請在 Issue 回報(附上哪一步花最久)。
- 私人 Repository 的免費 Actions 分鐘數每月 2000 分鐘(見第 1.3 節)。用完後下個月重置,或在 GitHub 的 Billing 設定中調整。

### 13.13 建立房間時停在「需要人機驗證」,或一直失敗

- Turnstile 小工具的 **Hostname** 是否填了你的 Worker 主機名稱(`escape-room-staging.<子網域>.workers.dev`,不含 `https://`)。
- 測試金鑰必須成對:`TURNSTILE_SITE_KEY` 是 `1x00000000000000000000AA`,Worker 的 `TURNSTILE_SECRET_KEY` 是 `1x0000000000000000000000000000000AA`。真的金鑰也要成對(同一個小工具的 Site Key 與 Secret Key)。
- 修改 `TURNSTILE_SITE_KEY` 之後要**重新部署**(它是建置時帶入前端的)。
- GitHub Variable `TURNSTILE_SITE_KEY` 沒設定時,前端不會送出 token,建房一定失敗。

### 13.14 即時推送沒有作用(訊息要等 30 秒才出現)

網站仍然可用(自動退回輪詢)。依序檢查:`SUPABASE_PUBLISHABLE_KEY` 是否填了 `sb_publishable_…`(不是 `sb_secret_…`);第 6 節的金鑰是否已匯入 Supabase 的 JWT Keys(Standby)且 Worker 的 `REALTIME_JWT_PRIVATE_JWK` 是**同一把**;新專案第一次訂閱時的「找不到分割區」錯誤幾分鐘內會自己恢復。

### 13.15 Codespaces 無法建立

確認你的 GitHub 帳號允許 Codespaces、且仍有可用的免費配額(Settings → Billing and plans → Codespaces)。第 1 到 10 節的首次部署**不需要** Codespaces;只有第 11.2、11.4 節與少數進階操作才需要。

---

## 14. 金鑰輪替

輪替的原則:**先建立並驗證新的,再撤銷舊的。** 懷疑金鑰外洩時相反:**先撤銷外洩的那一把**,再建立新的。

| 金鑰 | 什麼時候換 | 怎麼換 | 影響 |
|---|---|---|---|
| `CI_IMPORT_KEY`(`ci-import` 金鑰) | 建議每季 | Supabase → API Keys 新建一把 secret key → 更新 GitHub Secret `CI_IMPORT_KEY` → 手動執行一次 `daily-summary` 確認可用 → 刪掉舊的那把 | 無 |
| `SECRET_KEY`(`worker` 金鑰) | 疑似外洩時 | Supabase 新建一把 secret key(例如 `worker2`)→ 到 Cloudflare Worker 的 Variables and Secrets 編輯 `SECRET_KEY` 貼上新值 → 在 Supabase **Edge Functions → Secrets** 新增 `CREDENTIAL_KEY_NAMES`,值填新金鑰的**名稱**(`worker2`;因為 Edge Function 預設只認名為 `worker` 的金鑰)→ 確認建房、加入正常 → 刪掉舊的 | 換的當下請求可能失敗數秒 |
| `CLOUDFLARE_API_TOKEN` | 建議每年 | 新建 Token(同樣三項權限)→ 更新 GitHub Secret → 確認部署成功 → 刪掉舊的 | 無 |
| `SUPABASE_ACCESS_TOKEN` | 建議每年 | 新建 Token → 更新 GitHub Secret → 確認部署成功 → 撤銷舊的 | 無 |
| `SUPABASE_DB_PASSWORD` | 疑似外洩時 | Supabase → Database → Reset password → 更新 GitHub Secret | `supabase db push` 需要新密碼 |
| `TURNSTILE_SECRET_KEY` | 疑似外洩時 | Turnstile 小工具 Rotate secret → 更新 Worker Secret | 換的當下建房短暫失敗 |
| `REALTIME_JWT_PRIVATE_JWK` | 疑似外洩時或每年 | 依第 6 節產生新金鑰 → 匯入 Supabase JWT Keys 為 Standby → 更新 Worker Secret → 約 15 分鐘後(舊 token 都過期)刪掉舊金鑰 | 無(過渡期新舊都有效) |
| `IP_HASH_SECRET` | 遺失或疑似外洩時 | 更新 Worker Secret | 既有 IP 雜湊失效,節流計數歸零 |
| `PIN_PEPPER` | **只在疑似外洩時,否則不要換** | Supabase Edge Functions → Secrets 設新值 | **所有既有 PIN 失效**,玩家要重新建房(房間最長存活 30 天) |

---

## 15. 安全注意事項

1. **Repository 維持 Private**:題庫含答案。
2. **絕不提交金鑰**:包括 `sb_secret_...`、Cloudflare API Token、Supabase Access Token、資料庫密碼、`IP_HASH_SECRET`、私鑰 JWK。**懷疑外洩就撤銷並重建**,不要只刪除 Git 裡的文字。
3. **Worker 與 CI 的金鑰分開**:`SECRET_KEY` 與 `CI_IMPORT_KEY` 不共用,才能獨立撤銷。
4. **不使用 Cloudflare Global API Key**:使用範圍受限的 API Token。
5. **只允許可信任的人推送到 `main`**:每次 push 到 `main` 都會直接部署。私人免費 Repository 沒有分支保護,所以請不要隨意邀請協作者。
6. **對外開放前,把 Turnstile 換成真的**(第 5.4 節 b),並補上隱私說明頁的營運者資訊(第 10.2 節)。
7. 想了解這個專案做了哪些防護與已知限制:`docs/hardening.md`。

---

## 16. 部署完成檢查表

### Supabase
- [ ] 專案已建立,已記錄 Project Ref 與資料庫密碼。
- [ ] 已啟用 `pg_cron`。
- [ ] 已建立 `worker` 與 `ci-import` 兩把 Secret API key,並記下 publishable key。
- [ ] 已建立 Access Token。
- [ ] Edge Functions → Secrets 有 `PIN_PEPPER`。
- [ ] JWT Keys 有匯入的 Standby 金鑰。

### Cloudflare
- [ ] 已建立一般 Worker `escape-room-staging`(不是 Pages)。
- [ ] Worker 有四個 Secret:`SECRET_KEY`、`IP_HASH_SECRET`、`TURNSTILE_SECRET_KEY`、`REALTIME_JWT_PRIVATE_JWK`。
- [ ] 已建立 API Token(三項權限)。

### GitHub
- [ ] Repository 是 **Private**,放在個人帳號下,檔案在根目錄。
- [ ] Issues 功能已開啟。
- [ ] 5 個 Secrets 與 5 個 Variables 都已建立(`SUPABASE_CLI_VERSION` 是 X.Y.Z)。
- [ ] `verify` 與 `deploy-staging` 都成功。

### 上線檢查
- [ ] `/api/health` 回傳 HTTP 200 與 `{ "ok": true }`,首頁可開啟,不存在的網址回傳 404。
- [ ] 兩個瀏覽器可以建房、加入、聊天、答題、破關。
- [ ] `/privacy` 看得到,已補上營運者資訊。
- [ ] `hardening.md` 第 1 節的 SQL 結果是 0 列。
- [ ] `cron.job` 有 `escape-room-cleanup`;`daily-summary` 手動執行成功。
- [ ] 對外開放前,Turnstile 已換成真的小工具。

### 有附圖的題庫才需要
- [ ] Supabase **Storage** 有私有的 `puzzle-media`(遷移自動建立;**Public bucket 必須是關閉的**)。
- [ ] 部署日誌顯示「已上傳 N 張圖到 Storage」與「媒體資產:N 個檔案」。
- [ ] 玩家畫面圖片顯示正常且有替代文字。

完成以上項目,你的網站就部署好了。往後更新只要在 GitHub 修改檔案並 Commit 到 `main`,其餘由 GitHub Actions 自動完成。
