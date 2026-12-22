-- 每日彙總(第 23 張,SPEC §15、§17、AC-NEW-08)。
-- GitHub Actions 排程以 secret key 呼叫 daily_summary(),輸出「前一個 UTC 日曆日」的統計與用量估計;
-- 超過門檻的項目放進 alerts,由 CI 腳本開 GitHub Issue。RPC 只授權 service_role。
-- 輸出只有計數與位元組數:絕不含 PIN、session、房間代碼、暱稱、IP 雜湊、聊天內容(表格內容永遠不原樣輸出)。
-- 估計值只用資料庫可得的資料(D63);Worker 請求數與 Realtime 峰值的真實數字需要額外的平台 token,尚未取得。

-- 新設定:用量告警的門檻百分比(估計值嚴格超過「免費上限 × 此百分比」才告警)。
insert into public.config_envelope (name, kind, min_value, max_value, allowed)
  values ('usage_alert_percent', 'int', 50, 95, null);

-- 免費上限是平台事實(SPEC §15),以參數預設值表示;只有 service_role 能呼叫,測試用較小的值驗證各項告警。
create function public.daily_summary(
  p_now timestamptz default null,
  p_worker_limit bigint default 100000,        -- Worker 請求/日
  p_realtime_limit bigint default 2000000,     -- Realtime 訊息/月
  p_db_limit_bytes bigint default 524288000,   -- 資料庫 500 MB
  p_storage_limit_bytes bigint default 1073741824  -- Storage 1 GB
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_end timestamptz := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';   -- 前一日的結束(不含)
  v_start timestamptz := v_end - interval '1 day';
  v_month timestamptz := date_trunc('month', (v_end - interval '1 day') at time zone 'UTC') at time zone 'UTC';
  v_pct int := public.cfg_int('usage_alert_percent')::int;
  v_events jsonb;
  v_sec_total bigint;
  v_capacity bigint;
  v_rooms_created bigint;
  v_rooms_total bigint;
  v_players bigint;
  v_chat bigint;
  v_stages bigint;
  v_worker bigint;
  v_realtime bigint;
  v_db bigint := pg_database_size(current_database());
  v_storage bigint;
  v_alerts jsonb := '[]'::jsonb;
begin
  select coalesce(jsonb_object_agg(t.type, coalesce(c.n, 0)), '{}'::jsonb), coalesce(sum(c.n), 0)
    into v_events, v_sec_total
  from unnest(array['LOGIN_FAILED','LOGIN_THROTTLED','INVALID_TOKEN','RATE_LIMITED','CAPACITY','CAPTCHA_FAILED','ROOM_FULL']) as t(type)
  left join (
    select event_type, count(*)::bigint n from public.security_events
    where created_at >= v_start and created_at < v_end group by event_type
  ) c on c.event_type = t.type;
  v_capacity := (v_events ->> 'CAPACITY')::bigint;

  select count(*) into v_rooms_created from public.rooms where created_at >= v_start and created_at < v_end;
  select count(*) into v_rooms_total from public.rooms;
  select count(*) into v_players from public.players where created_at >= v_start and created_at < v_end;
  select count(*) into v_chat from public.room_events where kind = 'chat' and created_at >= v_start and created_at < v_end;
  select count(*) into v_stages from public.room_stages where solved_at >= v_start and solved_at < v_end;

  -- Worker 請求估計(下限):加入/建房、聊天、答對換關、被拒的請求;不含輪詢、token 換新、答錯等資料庫沒有紀錄的請求。
  v_worker := v_players + v_chat + v_stages + v_sec_total;

  -- Realtime 訊息估計:當月累計,每則房間事件 = 1 則送出 + 房內每位玩家 1 則接收(以目前的玩家數估計)。
  select coalesce(sum(1 + coalesce(pc.n, 0)), 0) into v_realtime
  from public.room_events e
  left join (select room_code, count(*)::bigint n from public.players group by room_code) pc on pc.room_code = e.room_code
  where e.created_at >= v_month and e.created_at < v_end;

  -- Storage:每個儲存路徑只算一次(同一來源圖片被多個版本共用)。
  select coalesce(sum(b), 0) into v_storage
  from (select distinct on (storage_path) bytes::bigint b from public.puzzle_media order by storage_path) x;

  if v_capacity > 0 then
    v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('key', 'capacity_rejections', 'value', v_capacity, 'limit', null, 'percent', null));
  end if;
  if v_worker * 100 > p_worker_limit * v_pct then
    v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('key', 'worker_requests', 'value', v_worker, 'limit', p_worker_limit, 'percent', v_pct));
  end if;
  if v_realtime * 100 > p_realtime_limit * v_pct then
    v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('key', 'realtime_messages', 'value', v_realtime, 'limit', p_realtime_limit, 'percent', v_pct));
  end if;
  if v_db * 100 > p_db_limit_bytes * v_pct then
    v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('key', 'db_size', 'value', v_db, 'limit', p_db_limit_bytes, 'percent', v_pct));
  end if;
  if v_storage * 100 > p_storage_limit_bytes * v_pct then
    v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('key', 'storage_size', 'value', v_storage, 'limit', p_storage_limit_bytes, 'percent', v_pct));
  end if;

  return jsonb_build_object(
    'day', to_char(v_start at time zone 'UTC', 'YYYY-MM-DD'),
    'events', v_events,
    'rooms', jsonb_build_object('created', v_rooms_created, 'total', v_rooms_total),
    'players_joined', v_players,
    'chat_events', v_chat,
    'worker_requests_est', v_worker,
    'realtime_messages_est', v_realtime,
    'db_bytes', v_db,
    'storage_bytes', v_storage,
    'threshold_percent', v_pct,
    'alerts', v_alerts);
end $$;

revoke all on function public.daily_summary(timestamptz, bigint, bigint, bigint, bigint) from public, anon, authenticated;
grant execute on function public.daily_summary(timestamptz, bigint, bigint, bigint, bigint) to service_role;
