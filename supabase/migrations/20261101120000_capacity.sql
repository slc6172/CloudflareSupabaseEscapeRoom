-- 第 21 張:容量與頻率上限(SPEC §9、§12)。
-- - rooms.chat_event_count:每房聊天事件數(只算 kind = 'chat'),在 post_chat 的房間列鎖內維護;既有資料回填。
-- - create_room:容量檢查(總數、活躍數、每小時、每日),只有建房之間用交易級諮詢鎖序列化。
-- - post_chat:每房聊天總量上限。
-- 內部錯誤一律 app_error:CAPACITY(Worker 對映成 503 CAPACITY)。

alter table public.rooms add column chat_event_count integer not null default 0 check (chat_event_count >= 0);
update public.rooms r set chat_event_count = (select count(*) from public.room_events e where e.room_code = r.room_code and e.kind = 'chat');

create index rooms_created_at_idx on public.rooms (created_at);
create index rooms_last_activity_at_idx on public.rooms (last_activity_at);

create or replace function public.create_room(
  p_theme_id text, p_nickname text, p_nickname_key text,
  p_pin_salt text, p_pin_hash text, p_pin_params text, p_session_hash text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t public.themes;
  available int;
  ids uuid[];
  v_code text;
  attempts int := 0;
  v_inserted boolean;
  v_player uuid;
  nick_max int := public.cfg_int('nickname_max')::int;
begin
  if p_nickname is null or btrim(p_nickname) = '' or length(p_nickname) > nick_max
     or p_nickname_key is null or p_nickname_key = '' or length(p_nickname_key) > 64
     or p_pin_salt is null or p_pin_salt !~ '^[0-9a-f]{32}$'
     or p_pin_hash is null or p_pin_hash !~ '^[0-9a-f]{64}$'
     or p_pin_params is null or p_pin_params = ''
     or p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  select * into t from public.themes where theme_id = p_theme_id and not archived;
  if not found then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  select count(*) into available from public.puzzles p
    where p.theme_id = t.theme_id and not p.archived and p.current_version_id is not null;
  if available < 1 or (t.mode = 'random' and available < t.pick) then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  if t.mode = 'random' then
    -- 以密碼學安全亂數為排序鍵抽出 pick 個不重複的題目(取各題的目前版本);抽出順序即遊玩順序。
    ids := array(
      select p.current_version_id
      from public.puzzles p
      where p.theme_id = t.theme_id and not p.archived and p.current_version_id is not null
      order by gen_random_uuid()
      limit t.pick
    );
  else
    -- sequential:全部未封存的題目,依 serial 由小到大(serial 是匯入時就保證存在且唯一的)。
    if exists (
      select 1 from public.puzzles p join public.puzzle_versions v on v.id = p.current_version_id
      where p.theme_id = t.theme_id and not p.archived and v.serial is null
    ) then
      raise exception 'content_inconsistent: sequential theme % has a puzzle without serial', t.theme_id;
    end if;
    ids := array(
      select v.id
      from public.puzzles p join public.puzzle_versions v on v.id = p.current_version_id
      where p.theme_id = t.theme_id and not p.archived
      order by v.serial, v.puzzle_id
    );
  end if;

  -- 容量檢查(第 21 張,SPEC §9、§12)。任一項達上限就 CAPACITY;整個交易回滾,所以被拒的建房不寫入任何資料、不消耗任何額度。
  -- 並行建房:只有「建房」之間用交易級諮詢鎖序列化(交易結束自動釋放),讓總數、活躍數、每小時、每日的上限在並行時也不會被超過。
  -- 聊天、答題、加入、同步都不取這把鎖,所以不會被建房阻塞(AC-CONC-04)。鎖放在輸入驗證與選題之後,INVALID_INPUT 的請求不會排隊。
  perform pg_advisory_xact_lock(hashtextextended('escape-room:create-room', 0));
  if (select count(*) from public.rooms) >= public.cfg_int('max_total_rooms')
     or (select count(*) from public.rooms
           where last_activity_at > clock_timestamp() - make_interval(mins => public.cfg_int('active_window_minutes')::int))
        >= public.cfg_int('max_active_rooms')
     -- 每小時、每日是固定的時鐘窗(UTC 整點與 UTC 日曆日),用 rooms.created_at 計算:被拒的建房沒有寫入,所以自然不消耗額度。
     or (select count(*) from public.rooms
           where created_at >= (date_trunc('hour', clock_timestamp() at time zone 'utc') at time zone 'utc'))
        >= public.cfg_int('max_room_creations_per_hour')
     or (select count(*) from public.rooms
           where created_at >= (date_trunc('day', clock_timestamp() at time zone 'utc') at time zone 'utc'))
        >= public.cfg_int('max_room_creations_per_day') then
    raise exception 'app_error:CAPACITY';
  end if;

  -- 在交易內確認代碼唯一:衝突(包含另一個並行交易剛建立的)就重抽。
  loop
    v_code := public.generate_room_code();
    insert into public.rooms (room_code, theme_id, puzzle_version_ids) values (v_code, t.theme_id, ids)
      on conflict (room_code) do nothing;
    v_inserted := found;
    exit when v_inserted;
    attempts := attempts + 1;
    if attempts >= 20 then raise exception 'app_error:UNAVAILABLE'; end if;
  end loop;

  insert into public.players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params)
    values (v_code, p_nickname, p_nickname_key, p_pin_salt, p_pin_hash, p_pin_params)
    returning player_id into v_player;

  insert into public.sessions (session_hash, player_id, room_code) values (p_session_hash, v_player, v_code);

  return public.get_room_state(v_code);
end $$;

create or replace function public.post_chat(p_session_hash text, p_room_code text, p_content text, p_now timestamptz default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  max_len int := public.cfg_int('message_max')::int;
  interval_ms int := public.cfg_int('chat_min_interval_ms')::int;
  v_player uuid;
  v_nickname text;
  v_last timestamptz;
  v_content text;
  v_event jsonb;
begin
  -- 1. 格式(便宜)
  if p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  -- 2. 先驗身分:無效或不屬於這個房間的 session 一律 INVALID_TOKEN(不計數、不洩漏房間是否存在)
  select p.player_id, p.nickname into v_player, v_nickname
    from public.sessions s join public.players p on p.player_id = s.player_id
    where s.session_hash = p_session_hash and s.room_code = p_room_code
      and public.session_is_live(s.created_at, s.last_seen_at);
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 3. 內容(便宜,不消耗額度):首尾空白去除後 1 到 message_max 字(以字元計)
  v_content := regexp_replace(coalesce(p_content, ''), '^\s+|\s+$', '', 'g');
  if char_length(v_content) < 1 or char_length(v_content) > max_len then raise exception 'app_error:INVALID_INPUT'; end if;

  -- 4. 房間列鎖:序號、頻率限制都在鎖內
  perform 1 from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 等鎖期間 session 可能已被新登入取代:鎖內再確認一次
  perform 1 from public.sessions where session_hash = p_session_hash and player_id = v_player
    and public.session_is_live(created_at, last_seen_at);
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;

  -- 每房聊天總量(第 21 張,AC-CHAT-10):只算聊天事件(換關與公告不算)。在頻率限制之前判斷,額滿時結果固定為 CAPACITY;
  -- 被拒不寫入、不推進計時窗。
  if (select chat_event_count from public.rooms where room_code = p_room_code) >= public.cfg_int('max_chat_events_per_room') then
    raise exception 'app_error:CAPACITY';
  end if;

  select last_chat_at into v_last from public.players where player_id = v_player;
  if v_last is not null and v_now < v_last + make_interval(secs => interval_ms / 1000.0) then
    raise exception 'app_error:RATE_LIMITED'; -- 被拒不寫入、不推進計時窗
  end if;

  v_event := public.append_room_event(p_room_code, 'chat', v_player, v_nickname, v_content, v_now);
  perform public.broadcast_room_event(p_room_code, 'chat', v_event); -- 同一個交易內廣播(失敗不影響交易)
  update public.rooms set chat_event_count = chat_event_count + 1 where room_code = p_room_code;
  update public.players set last_chat_at = v_now where player_id = v_player;
  return jsonb_build_object('event', v_event, 'last_seq', (v_event ->> 'seq')::bigint);
end $$;

notify pgrst, 'reload schema';
