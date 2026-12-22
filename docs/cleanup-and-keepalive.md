# 清除與保活

兩件事,各管各的,**互不依賴**:

| 工作 | 誰執行 | 多久 | 做什麼 |
|---|---|---|---|
| 清除 | Supabase `pg_cron` → 資料庫函式 `cleanup_expired()` | 每小時整點 | 刪過期房間、過期安全事件、舊題目版本與媒體列;把要刪的 Storage 物件排進佇列 |
| Storage 實體刪除 | GitHub Actions(每次部署成功後) | 每次部署 | 刪佇列中的 Storage 物件 |
| 保活 | Cloudflare Cron Trigger → Worker 的排程處理常式 | 每天 03:23 UTC | 只呼叫一次資料庫(`health_ping`),避免免費專案閒置被暫停 |

保活**不呼叫清除、不依賴 `pg_cron`**(SPEC §17):`pg_cron` 壞了,保活仍然運作;保活壞了,清除也不受影響。

## 1. 清除什麼

`cleanup_expired()` 一次做四件事,順序固定:

1. **過期房間**(連同玩家、工作階段、聊天事件;子資料先刪、房間最後刪):
   - 無互動超過 `room_cleanup_days`(預設 30)天,不論狀態;
   - 或只有建房者一人、沒有任何**聊天**(系統公告不算)、無互動超過 `empty_room_cleanup_hours`(預設 72)小時。
   - 兩條都是「嚴格超過」:剛好等於門檻保留。活動時間無效(`infinity`、`-infinity`)的房間一律不清除。
   - 房間一刪,該房間的工作階段立刻失效(舊 session 得 `INVALID_TOKEN`)。
2. **舊題目版本與它們的媒體列**:同時符合才刪 ——
   - 沒有任何房間的 `puzzle_version_ids` 含它;
   - 不是任何題目的 `current_version_id`;
   - 建立時間**嚴格超過** `puzzle_version_retention_days`(預設 30,可設 7 到 180)。
   - 因為順序在房間之後,「剛被刪掉的房間」引用的版本,同一次清除就能回收。
3. **過期安全事件**:保留天數 `security_events_retention_days`(預設 30)。
4. **Storage 物件進佇列**:媒體列刪除後,只有「再沒有任何媒體列引用同一個儲存路徑」的物件才寫進 `media_delete_queue`。同一個來源圖片被多個版本共用同一路徑,所以最後一個引用消失才進佇列。

單次時間預算 20 秒、每批 200 筆(函式參數預設值,不是設定項)。預算耗盡就停下並回報 `complete: false`,**不動資料**,下一小時續跑;每一批在同一個交易內完成,不會留下一半。重複執行安全。

回傳的 JSON:`{complete, rooms_deleted, versions_deleted, media_deleted, media_queued, security_events_purged}`。

### 為什麼題目版本與媒體列刪得掉

這兩張表平常**不可變、不可刪**(觸發器擋下)。只有同時成立才放行 DELETE:

- 清除函式在**交易內**設了旗標 `app.cleanup = on`(交易結束即消失,不會殘留在連線上);
- 該版本沒有被任何房間或 `current_version_id` 引用。

不停用觸發器;其他欄位仍然不可更新。旗標被誤設時,被引用的版本仍然刪不掉。

## 2. Storage 實體刪除(CI)

資料庫不呼叫 Storage(不用 `pg_net`,也不把 secret key 放進資料庫)。每次部署的最後一步(整個部署與冒煙測試成功之後)執行 `scripts/content/purge-media.mjs`:

- 只處理「入佇列時間早於本次部署開始」的項目:被清除的版本沒有房間在用,而且新靜態資產已不含這些圖。
- 刪除前再確認沒有任何媒體列引用該路徑(資料庫的 `list_media_delete_queue` 已排除);被重新引用的過時項目會被移出佇列,不會刪。
- 端點:`DELETE <Storage>/object/puzzle-media`,本文 `{"prefixes":[...]}`,每次 100 個,只送 `apikey`。
- **失敗只警告、不擋部署**:步驟設了 `continue-on-error`,腳本也一律退出碼 0;項目留在佇列,下次部署重試。摘要會印「已刪除 N 個,未刪除 M 個」;有失敗時 Actions 頁面會出現黃色警告。

## 3. 保活

`wrangler.jsonc` 的 `triggers.crons` 有一個每日排程(`23 3 * * *`,UTC)。處理常式只呼叫一次 `health_ping`;資料庫連不上就拋出錯誤,讓 Cloudflare 把這次執行標為失敗(Workers → 你的 Worker → Settings → Triggers → Cron Triggers 與 Observability 看得到)。

staging 與 prod 各有自己的 Worker 與排程(prod 見 `docs/prod-runbook.md`)。

## 4. 部署後怎麼確認

1. **清除排程有在跑**:Supabase 儀表板 → SQL Editor,貼上
   `select jobname, schedule, command from cron.job;`
   預期看到 `escape-room-cleanup`、`0 * * * *`、`select public.cleanup_expired()`。整點之後再貼
   `select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;`
   預期 `status` 是 `succeeded`。
2. **手動試跑一次**(不需要等整點):`select public.cleanup_expired();` 預期回傳 `{"complete": true, ...}`。
3. **Storage 刪除步驟**:Actions 最後一步「刪除已回收的圖片」。沒有待刪除項目時顯示「沒有待刪除的 Storage 物件」。若出現黃色警告,把訊息貼回來(Storage 刪除端點還沒在真實環境驗證過)。
4. **保活**:Cloudflare 儀表板 → Workers & Pages → 你的 Worker → Settings → Triggers,看到 Cron `23 3 * * *`;隔天在 Observability 看到排程執行成功。

## 5. 不在本機驗證的部分

- `pg_cron` 在雲端是否真的每小時執行(本機 Postgres 沒有 pg_cron,只用替身驗證遷移的邏輯)。
- Storage 的刪除端點在真實環境的行為(只用假伺服器驗證請求形狀)。
- Cloudflare 的 Cron Trigger 是否每日觸發(本機只用 `--test-scheduled` 手動觸發處理常式)。
