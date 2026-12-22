# 參與貢獻

謝謝你願意幫忙!這份文件說明怎麼回報問題、提出建議與送出修改。

## 先確認你要做的事

- **部署卡住了**:先看 [`docs/deployment-manual.md`](docs/deployment-manual.md) 第 13 節「常見問題排除」,再開 Issue(選「部署問題」範本)。**請把失敗步驟的日誌貼上來,並把密鑰與密碼遮掉。**
- **發現錯誤**:開 Issue(選「錯誤回報」範本)。
- **想要新功能**:先開 Issue(選「功能建議」範本)討論,再動手寫;這能避免你白做工。
- **發現安全問題**:**不要開公開 Issue**,見 [`SECURITY.md`](SECURITY.md)。
- **想貢獻題庫**:題庫格式見 [`docs/content-packs.md`](docs/content-packs.md)。

Issue 與 Pull Request 用繁體中文或英文都可以。

## 開發環境

見 [`docs/development.md`](docs/development.md)。簡述:需要 Node.js 22、PostgreSQL 16、PostgREST,完整測試請在 Linux 或 WSL2 上執行。**部署本身不需要這些**。

## 送出 Pull Request 之前

1. 從 `main` 開分支,**一個 Pull Request 只做一件事**。
2. 行為有改變就先寫會失敗的測試,再寫實作(測試放在 `test/s1/`、`test/s2/`、`test/s3/` 或 `test/ci/`)。
3. 至少跑你改動到的測試檔與型別檢查:

   ```bash
   npx vitest run test/s1/某個測試.test.ts
   npm run typecheck
   ```

   完整測試(`npm test`)很久;Pull Request 送出後 `ci` 工作流程會自動跑完整驗證(型別、測試、密鑰掃描,不部署),不必在本機跑完才能送。**請等它變綠再合併。**
4. 動到下列地方時,要一起更新:

   | 你改了什麼 | 還要做什麼 |
   |---|---|
   | `config/limits.json` | 執行 `npm run config:gen`,並提交 `shared/limits.generated.ts` |
   | 資料庫遷移 `supabase/migrations/` | **只能新增檔案**,不可修改已經存在的遷移;新增的內容要能讓舊版程式繼續運作(只加不改壞,見 `docs/prod-runbook.md` 第 4 節) |
   | 新增一個執行期密鑰 | 同步更新 `deploy/required-secrets.json`、`docs/runtime-secrets.md`、`docs/deployment-manual.md` |
   | 新增或修改 GitHub Actions 工作流程 | 同步更新 `test/ci/workflow-policy.test.ts` 的明列清單;新動作要用完整的 commit SHA 固定版本 |
   | 題庫 | 執行 `node scripts/content/import.mjs --check` |
   | 前端文字 | 所有文字都放在 `web/src/messages.ts` |
   | 保存期限或收集的資料 | 同步更新 `web/privacy.html`(測試會提醒) |

5. **不要**把金鑰、`.env`、`.dev.vars`、題庫的真實答案或任何個人資料放進 commit。
6. 文件用繁體中文撰寫,步驟寫成「做什麼、預期看到什麼」,讓不是工程師的人也能照著做。

## 授權

你送出的程式碼與文件會以本專案的 [MIT 授權](LICENSE)釋出。送出 Pull Request 即表示你同意這一點,並且你有權利這樣做。

## 行為準則

參與本專案即表示你同意遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。
