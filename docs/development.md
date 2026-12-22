# 開發指南

給想在本機修改程式、跑測試或貢獻程式碼的人。**只想部署網站的人不需要看這份**,請看 [`deployment-manual.md`](deployment-manual.md)。

## 需要什麼

- Node.js 22、npm
- PostgreSQL 16(測試堆疊以 UTF-8 / `C.UTF-8` 建立,與 Supabase 一致;`postgres` 與 `initdb` 預設在 `/usr/lib/postgresql/*/bin`)
- PostgREST 執行檔(預設放在 `/opt/bin/postgrest`;安裝在別處時設定環境變數 `POSTGREST_BIN`)。固定版本與雜湊的安裝腳本:`bash scripts/ci/install-postgrest.sh`
- Deno(`npm install` 會一併安裝,用於 Credential Service 的測試與型別檢查)
- Linux 或 WSL2(完整測試依賴 Linux 的 `/proc` 與程序管理)

## 常用指令

```bash
npm install
npm test               # 啟動 Postgres + PostgREST + wrangler dev,跑全部測試
npm run typecheck      # 依序檢查 Worker、前端、測試三份 tsconfig 與 Deno 程式
npm run config:check   # 驗證 config/limits.json 並確認產生檔是最新的
npm run config:gen     # 改了 config/limits.json 之後重新產生 shared/limits.generated.ts
npm run migrations:check
node scripts/content/import.mjs --check   # 離線驗證題庫
npm run build:web
```

只跑某個測試檔:`npx vitest run test/s1/xxx.test.ts`。完整測試約 15 到 35 分鐘(依機器而定,其中一個測試要真的等 60 秒的快取)。**一般修改只需要跑受影響的測試檔與 `npm run typecheck`**;推送後 CI 的 `verify` 會跑完整套。

`npm test` 會自動:重建本機資料庫並套用 `supabase/migrations/*.sql` → 建置前端到 `dist/` → 啟動 `wrangler dev`、Deno 的 Credential Service 與假的 Turnstile 伺服器。

## 這個測試堆疊與真正的 Supabase 有什麼不同

本機堆疊是 **Postgres + PostgREST + workerd** 的組合,**不含** Realtime、Edge Functions、Storage、Auth。這些必須在有 Docker 的環境(`supabase start`)或雲端專案驗證。有 Docker 的機器上,可以把 `scripts/stack.sh` 換成 `supabase start`,測試只依賴兩個環境變數(PostgREST 網址與 service_role JWT)。

Worker 對資料庫的呼叫由 `REST_URL` 與 `SECRET_KEY` 兩個變數決定(建房另需 `CREDENTIAL_URL` 與 `TURNSTILE_SECRET_KEY`;PIN 雜湊在 Edge Function `credential`,需要 `PIN_PEPPER`):

- 正式環境:`REST_URL` 指向 `https://<ref>.supabase.co/rest/v1`(由部署流程依 `SUPABASE_PROJECT_REF` 自動帶入),`SECRET_KEY` 是 `sb_secret_...`。
- 本機:`REST_URL` 指向 PostgREST,`SECRET_KEY` 是以測試用密鑰簽的 `service_role` JWT。

手動操作本機堆疊:`bash scripts/stack.sh start|reset|stop|sql "<SQL>"|dump`。

## 專案結構

- `src/worker/`:Worker。`gateway.ts` 是所有 `/api/*` 的統一入口(CSRF、嚴格驗證、錯誤契約、日誌);`routes.ts` 登記端點。
- `src/worker/security-events.ts`:安全事件記錄(只取白名單欄位,IP 只存月輪換 HMAC 截斷值)。
- `web/src/`:前端(無框架)。`api.ts` 是唯一讀取伺服端回應的地方;所有文字在 `messages.ts`。
- `shared/`:前後端共用(錯誤碼契約、由設定產生的上限)。
- `supabase/migrations/`:資料庫遷移。**只能新增,不可修改已存在的檔案**。
- `supabase/functions/credential/`:Credential Service(PBKDF2 + pepper 的 PIN 雜湊;本機測試以真實 Deno 執行,見 `test/support/credential-server.ts`)。
- `config/limits.json`:所有可調整上限的單一來源;改完執行 `npm run config:gen`。
- `content/packs/`:題庫匯入包(出題者指南見 [`content-packs.md`](content-packs.md))。
- `deploy/`:必要密鑰名稱清單與遷移基準檔。
- `scripts/`:部署、設定、題庫匯入與開發輔助腳本。
- `test/`:`s1/`(Worker 公開介面與資料庫權限)、`s2/`(匯入管線與 GitHub 整合)、`s3/`(前端畫面行為,jsdom)、`ci/`(部署與工作流程政策)。

## 慣例

- 所有資料庫 RPC 預設不授權給 `public` / `anon` / `authenticated`,只明確授權給 `service_role`(見 `supabase/migrations/` 最早的遷移)。
- 資料表啟用 RLS,且不建立任何對 `anon` / `authenticated` 的政策。
- `/api/*` 的標頭由 Worker 自己加;靜態資產標頭放 `web/public/_headers`(不套用於 Worker 回應)。
- 測試專用路由 `/api/v1/_test/*` 只在測試以 `--var ENABLE_TEST_ROUTES:1` 開啟,**絕不可寫進部署設定**。
- 行為有改變時先寫失敗的測試再實作;新測試盡量做一次「變異檢查」(故意改壞程式,測試必須失敗)。

## 部署

部署步驟見 [`deployment-manual.md`](deployment-manual.md);prod 的設定、回滾與災難復原見 [`prod-runbook.md`](prod-runbook.md);密鑰與憑證的完整說明見 [`runtime-secrets.md`](runtime-secrets.md)。
