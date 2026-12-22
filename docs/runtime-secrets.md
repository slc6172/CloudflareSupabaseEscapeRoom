# 執行期密鑰與部署設定(一次性,不經 CI)

名稱清單的唯一來源是 `deploy/required-secrets.json`;部署前 CI 只檢查這些名稱「是否存在」,缺少就在任何部署動作之前中止。密鑰的值永遠不放進 git、不放進 CI 日誌。

## A. 執行期密鑰(只設定一次,CI 無法讀取)

| 位置 | 名稱 | 內容 | 設定方式 |
|---|---|---|---|
| Worker | `SECRET_KEY` | Supabase 的 `sb_secret_…`(建議在儀表板另建一把名為 `worker` 的 secret key,不要共用 `default`) | 儀表板,或 `npx wrangler secret put SECRET_KEY` |
| Worker | `IP_HASH_SECRET` | 安全事件(與之後的登入節流)用來雜湊 IP 的主密鑰:至少 32 位元組的隨機值,例如 `openssl rand -hex 32` | 儀表板,或 `npx wrangler secret put IP_HASH_SECRET` |
| Worker | `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile 的伺服端密鑰(Worker 呼叫 Siteverify 驗證建房的人機驗證 token) | 儀表板,或 `npx wrangler secret put TURNSTILE_SECRET_KEY` |
| Worker | `REALTIME_JWT_PRIVATE_JWK` | 即時推送(Realtime)的 JWT 簽章私鑰:一把 ES256(P-256)私鑰的 JWK,**單行 JSON**,必須含 `kid`(UUID)、`d`、`key_ops`(正好 `["sign","verify"]`)。同一把金鑰要匯入 Supabase 儀表板 JWT Keys 的 Standby Key(**保持 Standby,不要切成 In use**)。產生方式見 `docs/deployment-manual.md` 第 6 節 | 儀表板,或 `npx wrangler secret put REALTIME_JWT_PRIVATE_JWK` |
| Edge Function | `PIN_PEPPER` | PIN 雜湊的 HMAC pepper:至少 32 字元的隨機值。**只存在 Edge Function 密鑰**,絕不進資料庫、CI、日誌;已有玩家後更換會使所有既有 PIN 失效(**設計決定:不提供平滑的輪替路徑**;僅在疑似外洩時更換,玩家需重新建房,房間本來就最長存活 30 天) | 儀表板 Edge Functions → Secrets,或 `supabase secrets set PIN_PEPPER=…` |

新增密鑰時,同步更新 `deploy/required-secrets.json`、本文件與 `docs/deployment-manual.md`。

**如果你不想用指令列**:上面每個 Worker 密鑰都可以在 Cloudflare 儀表板的 Workers & Pages → 你的 Worker → Settings → Variables and Secrets 新增,不需要 Wrangler。

**Edge Function 的呼叫者驗證**:`credential` 只接受帶著 `SUPABASE_SECRET_KEYS`(平台自動提供)中名為 `worker` 的金鑰的呼叫;所以 Worker 的 `SECRET_KEY` 預設必須是名為 `worker` 的那把 secret key。

**金鑰名稱不是 `worker` 時(選用的 Edge Function Secret `CREDENTIAL_KEY_NAMES`)**:若 Worker 的 `SECRET_KEY` 用的是別名的金鑰(例如 Supabase 預設建立的 `default`),`credential` 會拒絕呼叫,建房與加入都會失敗(畫面顯示「系統忙碌,請稍後再試」)。解法二擇一:(1) 在 Supabase 新建名為 `worker` 的 secret key 並更新 Worker 的 `SECRET_KEY`(建議,可獨立撤銷);(2) 在 Edge Functions → Secrets 新增 `CREDENTIAL_KEY_NAMES`,值為那把金鑰的**名稱**(不是金鑰值;多把用逗號分隔,例如 `default` 或 `worker,default`),Edge Function 會改為接受這些名稱的金鑰。此變數**不放進** `deploy/required-secrets.json`(它是選用的)。**真實環境驗證過:** 金鑰名稱為 `default` 時建房失敗,新增 `CREDENTIAL_KEY_NAMES=default` 後恢復正常。

**Turnstile 官方測試金鑰**(第一次部署可用;已對照 Cloudflare 官方文件):網站金鑰 `1x00000000000000000000AA`(永遠通過)、伺服端密鑰 `1x0000000000000000000000000000000AA`(永遠通過)。必須成對使用:測試密鑰只接受測試 token、正式密鑰會拒絕測試 token。**只能用於測試**,正式使用前要換成自己的小工具金鑰(官方另有 `1x00000000000000000000BB`:不可見模式、永遠通過;本專案用 `interaction-only` 外觀,哪一把更合適尚未在瀏覽器驗證)。

**完整的逐步操作請看 `docs/deployment-manual.md`**(全程使用瀏覽器)。

**第一次部署的雞生蛋問題**:Worker 還不存在時沒有地方存密鑰。已驗證的做法:先在 Cloudflare 儀表板建立名為 `escape-room-staging` 的 Hello World Worker,再於 Settings → Variables and Secrets 新增 Secret(步驟見 `docs/deployment-manual.md` 第 5、7 節)。指令列的等價做法:`npx wrangler secret put SECRET_KEY`,Wrangler 會詢問是否建立同名的 Worker(名稱取自 `wrangler.jsonc`),回答「是」即可;這個指令列流程沒有在真實帳號實跑過。

**IP 雜湊密鑰的輪換**:每月的子密鑰由「主密鑰加年月」自動派生(`HMAC(IP_HASH_SECRET, "ip-hash-month:YYYY-MM")`),所以同一個 IP 每個月的雜湊都不同,不需要每月手動換密鑰。更換主密鑰會讓所有既有雜湊失效(節流計數歸零,無其他影響)。主密鑰遺失或外洩時才需要更換。沒有設定這個密鑰時,Worker 仍會記錄事件,但 IP 雜湊為空(部署前檢查會因為缺少它而中止)。

## B. 部署憑證(放 GitHub repo 的 Actions secrets 與 variables)

Secrets:

| 名稱 | 說明 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 自訂 Token,只勾三項帳號層級權限:Workers Scripts → Edit、Account Settings → Read、Account Analytics → Read(已在真實部署驗證)。不要用範本、不要用 Global API Key。步驟見 `docs/deployment-manual.md` 第 8.1 節 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 帳號 ID |
| `SUPABASE_ACCESS_TOKEN` | **有範圍的 token**。已驗證可用的權限組合與它的風險說明見 `docs/deployment-manual.md` 第 4.5 節(注意:這組權限包含 `api_keys_secrets_read`,token 外洩時可能被用來讀出 Secret key,所以只放在 GitHub Secret 並定期輪替) |
| `SUPABASE_DB_PASSWORD` | 專案資料庫密碼(`supabase db push` 需要) |
| `CI_IMPORT_KEY` | 在 Supabase 儀表板另建一把名為 `ci-import` 的 secret key(`sb_secret_…`),CI 用它同步設定與匯入題庫。與 Worker 的 `SECRET_KEY` 是不同的金鑰,可獨立撤銷;建議每季輪替 |

Variables(不是密鑰):

| 名稱 | 說明 |
|---|---|
| `SUPABASE_PROJECT_REF` | 你的 Supabase 專案的 20 碼 Reference ID |
| `SUPABASE_CLI_VERSION` | 固定的 Supabase CLI 版本,X.Y.Z 格式(不可填 `latest`);已驗證可用的版本是 `3.0.0`;查法見 `docs/deployment-manual.md` 第 8.3 節 |
| `STAGING_URL` | staging Worker 的網址,例如 `https://escape-room-staging.<你的帳號子網域>.workers.dev` |
| `SUPABASE_PUBLISHABLE_KEY` | 專案的 publishable key(`sb_publishable_…`,儀表板 Project Settings → API Keys)。**公開值,不是密鑰**。瀏覽器用它連線 Realtime;部署時以 `--var` 帶入 Worker。沒設定時部署仍成功,但即時推送連不上,前端自動改用備援輪詢(每 30 秒),功能正常只是比較慢。**不要**填 `sb_secret_…` |
| `TURNSTILE_SITE_KEY` | (選用)Turnstile 的公開網站金鑰,建置前端時以 `VITE_TURNSTILE_SITE_KEY` 帶入。不是密鑰;沒設定時前端不送 token,建房會回「需要人機驗證」 |

資料庫的 REST 位址(`https://<SUPABASE_PROJECT_REF>.supabase.co/rest/v1`)與憑證服務位址(`…/functions/v1/credential`)由部署流程自動帶入,**不需要編輯 `wrangler.jsonc`**。

`workers.dev` 的子網域是帳號層級,staging 與 prod 兩個 Worker 共用;命名為 `escape-room-staging` 與 `escape-room-prod`。prod 的所有一次性設定、`PROD_` 開頭的憑證名稱與輪替程序見 `docs/prod-runbook.md`;prod 的 Worker 密鑰指令都要加 `--env production`。

## C. 其他一次性設定

- repo 必須是**私有**(題庫含答案),並且放在**個人帳號**下(gitleaks 的官方 action 對組織的 repo 需要授權碼)。GitHub 免費方案的私有 repo 沒有分支保護與 secret scanning,所以:CI 內跑 gitleaks、只有你自己(或你信任的人)推送 main、prod 只能手動部署。
- 部署後的第一次冒煙測試若在遷移剛完成時遇到 PostgREST 結構快取過期(新函式 404 `PGRST202`),冒煙腳本會重試最多 12 次、間隔 5 秒。

## D. 調整上限(設定管道)

所有可調整的上限都在 `config/limits.json`(單一來源)。改完 push main:CI 先離線驗證,再輸出「git 與資料庫的差異」,然後同步到資料庫;Worker 與 RPC 在 60 秒內採用新值,不需要改程式碼或重新部署 Worker。

- 資料庫另有「信封」(`config_envelope`,只能由遷移修改):git 只能在信封之內收緊,不能放寬,所以 PIN 最小位數、節流不可關閉等安全下限無法被設成不安全的值。
- 緊急時可以在儀表板 SQL Editor 直接改 `app_config` 的值(同樣受信封與界線約束);下一次部署會輸出差異並以 git 版本覆蓋。
- 前端的 `maxlength` 與間隔是**建置時**帶入的值,改設定後要重新部署前端才會一致;若緊急改了資料庫而前端還沒重新部署,Worker 以資料庫為準。
- 改了 `config/limits.json` 的值後,要執行 `npm run config:gen` 更新 `shared/limits.generated.ts`(CI 會檢查,忘了會失敗)。
