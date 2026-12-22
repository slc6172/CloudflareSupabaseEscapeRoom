## 這個 Pull Request 做了什麼?

<!-- 一兩句話說明改了什麼、為什麼。 -->

## 相關的 Issue

<!-- 例如:Closes #123。沒有就寫「無」。 -->

## 我做了哪些驗證?

- [ ] 我跑了受影響的測試檔:`npx vitest run …`(請寫出是哪些)
- [ ] 我跑了 `npm run typecheck`
- [ ] 行為有改變的地方,我先寫了會失敗的測試
- [ ] 我沒有跑到的部分:<!-- 誠實寫出來,CI 會跑完整測試 -->

## 檢查清單

- [ ] 沒有把金鑰、密碼、`.env` 或個人資料放進 commit
- [ ] 沒有修改已經存在的資料庫遷移檔(只新增)
- [ ] 改了 `config/limits.json` 的話,已執行 `npm run config:gen` 並提交 `shared/limits.generated.ts`
- [ ] 新增執行期密鑰的話,已更新 `deploy/required-secrets.json` 與文件
- [ ] 影響部署步驟的話,已更新 `docs/deployment-manual.md`
- [ ] 我同意以 MIT 授權釋出這個修改
