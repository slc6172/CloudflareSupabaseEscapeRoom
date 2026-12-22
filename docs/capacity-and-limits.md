# 容量與頻率上限

三層,各管各的。**需要精確的限制一律在資料庫;Worker 的 Rate Limiting 綁定只是擋洪水的粗略煞車。**

| 層 | 位置 | 管什麼 | 精確嗎 |
|---|---|---|---|
| 容量檢查 | 資料庫 `create_room` | 房間總數、活躍房間數、每小時建房數、每日建房數 | 精確(交易內、有鎖) |
| 每房聊天總量 | 資料庫 `post_chat` | 一個房間最多幾則聊天 | 精確(房間列鎖內) |
| IP 煞車 | Worker 的 Rate Limiting 綁定 | 同一個 IP 的請求洪水 | **不精確**(各機房獨立、最終一致;突發時多放行 1 次,持續流量約多 16% 到 30%) |

## 1. 容量檢查(建房)

任一項達上限,建房得 `CAPACITY`(HTTP 503)。整個交易回滾,所以被拒的建房**不寫入任何資料、不消耗任何額度**。上限都在 `config/limits.json`(修改後 push main,CI 同步;資料庫每次都讀最新值,所以同步完成就生效):

| 設定 | 預設 | 計算方式 |
|---|---|---|
| `max_total_rooms` | 300 | `rooms` 的總筆數 |
| `max_active_rooms` | 40 | `last_activity_at` 在過去 `active_window_minutes`(預設 10 分鐘)內的房間數(聊天、答題、換關都算互動;單純同步不算) |
| `max_room_creations_per_hour` | 60 | `created_at` 在**這個 UTC 整點之後**的房間數(固定的時鐘窗:下一個整點恢復,不是滾動 60 分鐘) |
| `max_room_creations_per_day` | 150 | `created_at` 在**今天(UTC 日曆日)**之後的房間數。UTC 午夜是台灣時間 08:00;選 UTC 是為了和 Cloudflare 與 Supabase 的額度重置時間一致 |

- 每小時與每日用 `rooms.created_at` 計算,沒有另外的計數表:被拒的建房沒有寫入,所以自然不消耗額度。清除排程只刪「無互動超過數日」的房間,不會影響一小時或一天的窗。
- **檢查的順序**:輸入驗證(`INVALID_INPUT`)與選題在前,容量檢查在後。輸入錯誤的請求不會排隊、也不會被容量蓋過。
- **每次被拒會記一筆安全事件 `CAPACITY`**:只有類型與 IP 雜湊,沒有房間代碼(房間不存在)、沒有暱稱。房間人數已滿的拒絕仍是 `ROOM_FULL`(帶房間代碼),兩者分開。

### 鎖(AC-CONC-04)

建房在檢查前取得 `pg_advisory_xact_lock(hashtextextended('escape-room:create-room', 0))`(**交易級**,交易結束自動釋放;在 Supabase 的連線池(transaction pooling)下也安全)。

- **只有建房互相序列化**:讓並行建房時,總數、活躍數、每小時、每日的上限都不會被超過(測試:上限 3、同時 8 個建房 → 恰好 3 個成功)。
- **聊天、答題、加入、同步、登入都不取這把鎖**,所以建房期間不會阻塞既有房間(測試:另一個連線持有這把鎖 4 秒,既有房間的聊天與答題在 1.5 秒內完成,而建房要等到鎖釋放)。
- 代價:建房是低頻操作(預設每日 150 間),鎖只在一個毫秒級的交易內持有。如果你不接受任何鎖,退路是拿掉那一行,並行時會多放進至多「同時建房數 − 1」間。

## 2. 每房聊天總量

`max_chat_events_per_room`(預設 2000,設定允許 200 到 20000)。`rooms.chat_event_count` 只算聊天(換關與系統公告不算),在 `post_chat` 的房間列鎖內維護。

- 達上限後新訊息得 `CAPACITY`(HTTP 503),**不寫入**。剛好第 max 則還能發。
- 檢查在頻率限制之前:額滿時結果固定是 `CAPACITY`,不會有時是 `RATE_LIMITED`。
- **聊天額滿不影響答題與換關。**
- 沒有新增錯誤碼(SPEC §11 固定 11 個)。前端在「發聊天」的情境對 `CAPACITY` 顯示房間專用訊息(通用的「請稍後再試」會誤導,因為等再久也不會恢復)。
- 聊天額滿**不記安全事件**(這是房間的正常上限,不是濫用訊號;若要記,告訴我)。

## 3. IP 煞車(Rate Limiting 綁定)

`wrangler.jsonc` 的 `ratelimits`,key 是 IP 雜湊(月輪換、截斷,不含原始 IP;取不到 IP 或沒有 `IP_HASH_SECRET` 時共用固定 key `no-ip`,不會因為沒有 IP 就繞過):

| 綁定 | 套用在 | 門檻 |
|---|---|---|
| `API_LIMITER` | 所有 `/api/*`(包含不存在的路徑與錯誤的方法) | 600 / 60 秒 |
| `CREATE_LIMITER` | `POST /api/v1/rooms` | 10 / 60 秒 |
| `JOIN_LIMITER` | `POST /api/v1/rooms/join` | 30 / 60 秒 |

- 一般門檻故意很寬:同一個教室或網咖的 NAT 後面可能有很多位玩家(每位最快每秒發 1 則聊天)。
- 超過 → 立即回 `RATE_LIMITED`(HTTP 429),在 CSRF 驗證、解析本文、資料庫存取**之前**。**被擋的請求不寫安全事件**(否則洪水會變成資料庫寫入),只留一行 Worker 日誌 `rate_limit_brake`。
- **失敗開放**:綁定不存在或呼叫時出錯 → 放行(煞車壞掉不該讓整個遊戲跟著壞);精確的上限在資料庫。
- 週期只能是 10 或 60 秒。**`namespace_id`(21001 到 21003)在同一個 Cloudflare 帳號內共用計數;prod 必須使用不同的值**(見 `docs/prod-runbook.md` 第 1.7 節),否則 staging 與 prod 互相影響。
- `DISABLE_RATE_LIMIT=1` 只供測試(主測試 Worker 用它關閉煞車,否則既有測試的大量建房會誤觸發);`wrangler.jsonc` 與工作流程不可出現(有政策測試)。

## 4. 維運

- **調整上限**:改 `config/limits.json` 的 `value`(必須在該項的 min 到 max 內)→ push main → CI 同步。不需要改程式、也不需要重新部署 Worker。
- **看是不是額滿**:Supabase `security_events` 裡 `CAPACITY` 事件的數量(依時間);`ROOM_FULL` 是單一房間人數已滿。
- **IP 煞車誤擋**:同一個出口 IP 後面人太多時,可調高 `wrangler.jsonc` 的 `limit` 再部署(綁定的門檻不在資料庫)。

## 清除與保活

房間、安全事件、舊題目版本的清除規則與保留期,以及每日保活,見 `docs/cleanup-and-keepalive.md`。

每日用量彙總與告警(超過免費上限的 70% 開 GitHub Issue)見 `docs/daily-summary.md`。

## 備援輪詢啟用時的容量下修

Realtime 掉線時,每位玩家改成每 30 秒輪詢一次(`fallback_poll_seconds`),請求量大增:每玩家小時約 139 個 Worker 請求(輪詢 120 加動作 19),一場(5 位玩家、1 小時)約 695 個請求。

| 目標 | 每日可承受場次 | 說明 |
|---|---|---|
| 100% 的 10 萬額度 | 143 場 | 沒有任何餘裕,不建議 |
| 70%(用量告警門檻,`usage_alert_percent` 預設值) | 100 場 | 建議的降級期間上限 |
| 50% | 71 場 | 保守 |
| 預設 150 場 + 全員備援輪詢 | 需要約 10.4 萬請求/日 | **超過**免費額度 |

**建議**:Realtime 長時間降級時,把 `config/limits.json` 的 `max_room_creations_per_day` 從 150 降到 100;把 `fallback_poll_seconds` 拉長到 60 秒可以把輪詢成本減半。每日彙總會在請求數超過額度 70% 時開 Issue,是第二道防線。這些數字來自本機模擬堆疊的量測(只有 1 個 CPU 核心),**不代表 Cloudflare 的實測**。

## 在你的網站上驗證真實用量

| 項目 | 怎麼確認 |
|---|---|
| Worker 的 CPU 時間(免費方案每個請求 10 ms) | Cloudflare 儀表板 → Workers → 你的 Worker → Metrics,看 CPU time 的 p50 與 p99;先進行一場真實遊戲(5 位玩家) |
| 實際請求數 | 每日彙總會顯示「Cloudflare 實際」請求數,與每玩家小時約 19 個動作請求對照 |
| Realtime 同時連線與訊息數 | Supabase 儀表板 → Reports → Realtime,用 5 位以上玩家進行一場後查看 |
| 資料庫連線池上限 | Supabase 儀表板 → Database → Connection pooling |
| Edge Function 冷啟動與 PIN 雜湊延遲 | 建房、加入的第一次請求時間 |
