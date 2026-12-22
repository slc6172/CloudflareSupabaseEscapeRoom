# 加固:攻擊者視角的公開面檢查

攻擊者能拿到的東西:網站公開的 publishable(anon)金鑰、自己合法取得的 Realtime JWT(role=authenticated、帶自己房間的 `room_id`)。這份文件說明我們怎麼檢查「拿著這些東西,不經過 Worker,能不能讀寫資料」,發現了什麼、修了什麼,以及你部署後要做的一次檢查。

## 1. 部署後要做的一次檢查(約 2 分鐘)

本機測試堆疊是**模擬**的 Supabase(資料庫權限、Realtime、Storage 都是替身或自行設定)。下面這段 SQL 直接問你的**真實資料庫**:匿名與已登入角色對我們的物件還有沒有任何權限。

到 Supabase 儀表板 → SQL Editor,貼上執行。**預期結果:0 列**(整張表是空的)。有任何一列,就把那幾列貼在 Issue 回報(不含任何密鑰)。

<!-- staging-check-sql -->
```sql
select problem from (
  select 'table ' || c.oid::regclass::text || ' → ' || r.rolname as problem
    from pg_class c join pg_namespace n on n.oid = c.relnamespace cross join (values ('anon'), ('authenticated')) as r(rolname)
   where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
     and (has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          or has_any_column_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
  union all
  select 'function ' || p.oid::regprocedure::text || ' → ' || r.rolname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace cross join (values ('anon'), ('authenticated')) as r(rolname)
   where n.nspname = 'public' and p.prokind in ('f','p')
     and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
     and has_function_privilege(r.rolname, p.oid, 'EXECUTE')
  union all
  select 'sequence ' || s.schemaname || '.' || s.sequencename || ' → ' || r.rolname
    from pg_sequences s cross join (values ('anon'), ('authenticated')) as r(rolname)
   where s.schemaname = 'public'
     and has_sequence_privilege(r.rolname, (quote_ident(s.schemaname) || '.' || quote_ident(s.sequencename))::regclass, 'USAGE,SELECT,UPDATE')
  union all
  select 'rls-off ' || c.oid::regclass::text
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity
  union all
  select 'policy ' || tablename || ' ' || policyname
    from pg_policies where schemaname = 'public' and roles::text ~ 'anon|authenticated|public'
  union all
  select 'realtime-policy ' || policyname || ' ' || cmd
    from pg_policies where schemaname = 'realtime' and tablename = 'messages'
     and not (policyname = 'room members can subscribe to their own room channel' and cmd = 'SELECT')
  union all
  select 'storage-bucket-public ' || id from storage.buckets where public
) found
order by problem;
```

這段 SQL 與測試共用:`test/s1/hardening-check-sql.test.ts` 會取出上面這個區塊,在本機資料庫上執行(乾淨時 0 列;故意授權或關掉 RLS 時一定會有列)。

## 2. 測試套件(可重複執行)

| 檔案 | 檢查什麼 |
|---|---|
| `test/s1/attack-data-plane.test.ts` | 從資料庫目錄列舉**所有**資料表、序列、函式,確認 anon 與 authenticated 沒有任何權限、public 資料表都啟用 RLS 且沒有給 anon 的政策;再以 anon 金鑰與偽造的 authenticated JWT(帶 room_id)真的打 PostgREST:每個資料表讀、寫、改、刪,每個 RPC(POST 與 GET),其他 schema,OpenAPI 描述,偽造或竄改的 JWT,Worker 簽發的 Realtime JWT。Realtime 訂閱政策:各種畸形的 `room_id` claims、topic 變形、向頻道發送、presence。Storage 桶設定。 |
| `test/s1/attack-endpoints.test.ts` | 每一個真實端點:未知欄位、原型污染、各種畸形本文、10 種錯誤的 Content-Type、缺少或型別錯誤的欄位、NUL 與落單代理字元、超長、極深巢狀、1 MB 垃圾;每個請求都必須是固定的 400,且沒有副作用(資料列數、Turnstile 呼叫、工作階段)。每個端點先有「基準請求本身會成功」的對照組。路徑與方法的變形。 |
| `test/s1/attack-leaks.test.ts` | 走完所有入口(含各種失敗入口),用獨一無二的標記掃描四個日誌檔、所有回應本文、資料庫資料傾印、`realtime.messages`:沒有 PIN、session、完整 IP、鹽與雜湊、聊天內容(日誌)、標準答案、錯誤答案、密鑰、技術細節;Cookie 屬性。 |
| `test/s1/attack-upstream.test.ts` | 把 Worker 的資料庫與 Credential Service 換成會亂回的假上游(非 JSON、錯誤形狀、null、詳細錯誤、斷線等 11 種,外加逐欄位破壞的工作階段列):9 個真實路由都必須是固定的錯誤信封、絕不成功、不洩漏上游內容。 |
| `test/s1/hardening-check-sql.test.ts` | 執行上面第 1 節的 SQL。 |
| `test/s1/degraded-api.test.ts` | 資料庫停止時所有路由都是固定的 503。 |
| 既有:`media-visibility`、`boundaries`、`request-hardening`、`error-contract`、`logging` | 未抵達關卡的圖片路徑不出現在任何入口(逐入口)、通用的請求驗證、錯誤信封、日誌政策。 |

### 驗收條件對照

| 驗收條件 | 由誰涵蓋 |
|---|---|
| 資料表、RPC、Storage、Realtime | `attack-data-plane` |
| 逐端點拒絕未知欄位、超大、錯誤 Content-Type、非 JSON | `attack-endpoints` |
| 日誌不含 PIN、session、鹽、雜湊、完整 IP、聊天內容 | `attack-leaks`(日誌) |
| 回應與事件不含標準答案 | `attack-leaks`(回應、`room_events`、`realtime.messages`) |
| 未抵達關卡沒有圖片路徑 | `media-visibility`(逐入口) |
| 資料庫沒有明文 PIN、pepper 不在資料庫 | `attack-leaks`(資料傾印) |
| 內部錯誤只呈現 INTERNAL | `attack-upstream`(真實路由)+ `error-contract`(通用) |

## 3. 發現的缺口與修正

這些都是用攻擊者視角的測試**真的找出來**的(每一項都先有一個失敗的測試):

1. **函式預設權限無效(已修)**。遷移 0 的 `alter default privileges in schema public revoke execute on functions from public` 沒有作用:PostgreSQL 的「限定 schema」預設權限只能撤銷 schema 層級的預設授權,撤不掉內建的全域預設(函式預設可被 PUBLIC 執行)。結果:觸發器函式 `puzzle_media_guard()` 對 PUBLIC 與 anon 可執行,之後任何忘了逐一撤銷的新函式也一樣。可利用性低(觸發器函式不能被當 RPC 呼叫),但是同一類疏漏。修正:新遷移 `20261101170000_function_privileges.sql` 撤銷全域預設與現有函式的權限。
2. **序列留著 anon 與 authenticated 的權限(已修)**。`security_events` 的識別欄位序列(資料表有撤銷、序列沒有)。PostgREST 無法直接呼叫序列,可利用性低。同一個遷移修正。
3. **預設授權讓未來的疏漏無聲(已修,縱深防禦)**。Supabase 預設把 public 的新資料表、序列、函式自動授權給 anon 與 authenticated。新遷移把這三種預設授權都關掉,所以「之後某個遷移忘了撤銷」不再等於「上線就開放」。本機測試堆疊也補上 Supabase 的預設授權(`scripts/test-stubs.sql`),所以測試重現真實條件。
4. **NUL 與落單代理字元造成 500(已修)**。聊天內容、答案裡的 `\u0000` 或落單的代理字元會走到資料庫才失敗,回 500 `INTERNAL`(固定訊息,沒有洩漏,但是是使用者可以隨意觸發的 500)。現在閘道集中擋下(固定的 400 `INVALID_INPUT`,涵蓋所有路由與欄位名稱),共用驗證函式也擋(前端顯示正確的欄位訊息)。
5. **工作階段解析在上游形狀異常時放行(已修,縱深防禦)**。`resolveSession` 只要上游回的 JSON 不是 `null` 就當成有效工作階段,欄位缺少或型別錯誤也照收(變成 `undefined`)。真實的 PostgREST 不會這樣回,但上游若有 bug 或設定錯誤,驗證會「失敗時放行」。現在嚴格檢查五個欄位的型別與長度,不合規格回 500 `INTERNAL`(上游的 bug 要被看見,不要悄悄把人登出)。

## 4. 觀察(沒有改變,需要你知道)

- **聊天內容允許控制字元**(換行、ESC、雙向文字覆寫字元等)。規格沒有禁止;前端用 `textContent` 顯示,不會注入。雙向文字覆寫字元可以讓訊息的顯示順序令人困惑(顯示層欺騙)。要不要禁止是產品決定,**需要你決定**;預設維持現狀。
- **需要工作階段的路由,房間代碼畸形或不屬於這個工作階段時回 401 `INVALID_TOKEN`**(與無效 session 相同的回應,並寫入清理過的安全事件;這是既定設計,不是漏洞)。
- **BOM 開頭的合法 JSON 會被接受**(Fetch 標準的解碼會去掉 BOM)。內容仍然要通過同樣的嚴格驗證,所以不是繞過方法。
- **`callRpc` 對 2xx 回應沒有逐個 RPC 的形狀檢查**。形狀異常通常會在處理器裡變成 `TypeError`,最終是固定的 `INTERNAL`;`resolveSession` 這個最關鍵的點已經加了嚴格檢查。若要全面做,需要為每個 RPC 寫 zod schema:屬於另一張票,風險低,**需要你決定要不要做**。

## 5. 沒有在本機驗證的部分

- 真實 Supabase 的預設授權、Realtime 授權(私有頻道、政策)、Storage API:本機是替身或自行設定的環境。第 1 節的 SQL 直接問真實資料庫,可以確認權限;Realtime 與 Storage 的實際行為需要在你部署的網站上驗證。
- 假設:遷移是以 `postgres` 角色執行(`supabase db push` 的預設)。預設授權的撤銷是針對這個角色。
- 日誌只掃描了本機的四個日誌檔;Cloudflare 與 Supabase 平台端的日誌(請求日誌等)不在掃描範圍。
