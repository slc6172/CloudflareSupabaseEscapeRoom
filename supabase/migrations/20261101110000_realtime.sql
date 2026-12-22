-- 即時推送(第 17 張,SPEC §10):
-- - 每個房間有內部 ID(rooms.room_id),私有頻道 topic 為 room:<room_id>,**不是**公開的房間代碼。
-- - 事件由 RPC 在交易內經 realtime.send 廣播,payload 帶完整內容(chat、stage_solved、session_replaced)。
--   廣播是「盡力而為」:失敗只發警告、不影響交易;序號才是權威(客戶端偵測缺口後以同步端點補洞)。
-- - 被新登入取代:工作階段有「世代」(sessions.generation,每次重新登入加 1);舊工作階段仍有效時被取代 →
--   寫入一則 session_replaced 事件(取得序號,與聊天、公告共用序號空間)並廣播,事件帶新的世代。
--   客戶端的 JWT 換新端點回傳自己的世代:世代小於事件的世代 = 自己被取代;相等 = 取代別人的就是自己(不需處理)。
-- - realtime.messages 的唯讀訂閱政策(TO authenticated)是「所有資料表對 authenticated 全拒絕」的唯一例外;
--   不建立任何客戶端寫入政策,所以玩家無法偽造系統公告。

alter table public.rooms add column room_id uuid not null default gen_random_uuid();
create unique index rooms_room_id_key on public.rooms (room_id);

alter table public.sessions add column generation integer not null default 1 check (generation >= 1);

alter table public.room_events drop constraint room_events_kind_check;
alter table public.room_events add constraint room_events_kind_check check (kind in ('chat', 'system', 'session_replaced'));
alter table public.room_events add column generation integer check (generation is null or generation >= 1);

-- 事件的對外形狀(同步與廣播共用)。session_replaced 多帶世代。
create or replace function public.event_json(e public.room_events) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'seq', e.seq, 'type', e.kind, 'nickname', e.nickname, 'content', e.content,
    'created_at', to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    || case when e.kind = 'session_replaced' then jsonb_build_object('generation', e.generation) else '{}'::jsonb end
$$;

-- 廣播:topic 以房間內部 ID 為基礎。任何失敗都吞掉(只警告):廣播不可以讓聊天或答題的交易失敗。
create function public.broadcast_room_event(p_room_code text, p_event text, p_payload jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_room_id uuid;
begin
  select room_id into v_room_id from public.rooms where room_code = p_room_code;
  if v_room_id is null then return; end if;
  perform realtime.send(p_payload, p_event, 'room:' || v_room_id::text, true);
exception when others then
  raise warning 'broadcast_failed: %', sqlerrm;
end $$;
revoke all on function public.broadcast_room_event(text, text, jsonb) from public, anon, authenticated;

-- append_room_event 多一個選用的世代參數(只有 session_replaced 使用)。換簽章,所以先刪舊的。
drop function public.append_room_event(text, text, uuid, text, text, timestamptz);
create function public.append_room_event(
  p_room_code text, p_kind text, p_player_id uuid, p_nickname text, p_content text,
  p_now timestamptz default null, p_generation integer default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_seq bigint;
  e public.room_events;
begin
  update public.rooms set last_seq = last_seq + 1, last_activity_at = coalesce(p_now, clock_timestamp())
    where room_code = p_room_code returning last_seq into v_seq;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;
  insert into public.room_events (room_code, seq, kind, player_id, nickname, content, created_at, generation)
    values (p_room_code, v_seq, p_kind, p_player_id, p_nickname, p_content, coalesce(p_now, clock_timestamp()), p_generation)
    returning * into e;
  return public.event_json(e);
end $$;
revoke all on function public.append_room_event(text, text, uuid, text, text, timestamptz, integer) from public, anon, authenticated, service_role;

-- 以下函式與先前版本相同,只多了「廣播」(與 resolve_session 多回傳兩個欄位)。
-- resolve_session 多回傳房間內部 ID 與世代(給 realtime-token 端點簽發 JWT 與回報世代)。
create or replace function public.resolve_session(p_session_hash text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r record;
begin
  select s.player_id, s.room_code, p.nickname, s.last_seen_at, s.generation, rm.room_id into r
    from public.sessions s
    join public.players p on p.player_id = s.player_id
    join public.rooms rm on rm.room_code = s.room_code
    where s.session_hash = p_session_hash and public.session_is_live(s.created_at, s.last_seen_at);
  if not found then return null; end if;
  if r.last_seen_at < now() - interval '1 minute' then
    update public.sessions set last_seen_at = now() where session_hash = p_session_hash;
  end if;
  return jsonb_build_object('player_id', r.player_id, 'room_code', r.room_code, 'nickname', r.nickname,
                            'room_id', r.room_id, 'generation', r.generation);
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

  select last_chat_at into v_last from public.players where player_id = v_player;
  if v_last is not null and v_now < v_last + make_interval(secs => interval_ms / 1000.0) then
    raise exception 'app_error:RATE_LIMITED'; -- 被拒不寫入、不推進計時窗
  end if;

  v_event := public.append_room_event(p_room_code, 'chat', v_player, v_nickname, v_content, v_now);
  perform public.broadcast_room_event(p_room_code, 'chat', v_event); -- 同一個交易內廣播(失敗不影響交易)
  update public.players set last_chat_at = v_now where player_id = v_player;
  return jsonb_build_object('event', v_event, 'last_seq', (v_event ->> 'seq')::bigint);
end $$;

create or replace function public.submit_answer(
  p_session_hash text, p_room_code text, p_progress integer, p_answer text, p_now timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  interval_ms int := public.cfg_int('answer_min_interval_ms')::int;
  v_player uuid;
  v_nickname text;
  v_answer text;
  r public.rooms;
  v_total int;
  v_last timestamptz;
  v_canonical text;
  v_next int;
  v_text text;
  v_event jsonb;
  v_start bigint;
begin
  -- 1. 格式(便宜)
  if p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$'
     or p_progress is null or p_progress < 1 then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  -- 2. 先驗身分:無效或不屬於這個房間的 session 一律 INVALID_TOKEN(不計數、不洩漏房間是否存在)
  select p.player_id, p.nickname into v_player, v_nickname
    from public.sessions s join public.players p on p.player_id = s.player_id
    where s.session_hash = p_session_hash and s.room_code = p_room_code
      and public.session_is_live(s.created_at, s.last_seen_at);
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 3. 答案內容(便宜,不消耗額度):去首尾空白後 1 到 200 字(以字元計)
  v_answer := regexp_replace(coalesce(p_answer, ''), '^\s+|\s+$', '', 'g');
  if char_length(v_answer) < 1 or char_length(v_answer) > 200 then raise exception 'app_error:INVALID_INPUT'; end if;

  -- 4. 房間列鎖:過期檢查、頻率限制、評分、換關都在鎖內
  select * into r from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 等鎖期間 session 可能已被新登入取代:鎖內再確認一次
  perform 1 from public.sessions where session_hash = p_session_hash and player_id = v_player
    and public.session_is_live(created_at, last_seen_at);
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;

  -- 5. 過期:提交時所見進度不等於房間目前進度(或房間已破關)→ 不評分、不改任何東西,回目前狀態
  v_total := cardinality(r.puzzle_version_ids);
  if r.progress > v_total or p_progress <> r.progress then
    return jsonb_build_object('result', 'stale', 'room', public.get_room_state(p_room_code), 'last_seq', r.last_seq);
  end if;

  -- 6. 頻率限制(答題與聊天各自獨立);被拒不寫入、不推進計時窗
  select last_answer_at into v_last from public.players where player_id = v_player;
  if v_last is not null and v_now < v_last + make_interval(secs => interval_ms / 1000.0) then
    raise exception 'app_error:RATE_LIMITED';
  end if;

  -- 7. 比對(答案只在這裡被讀取,從不離開資料庫)
  select v.answer into v_canonical from public.puzzle_versions v where v.id = r.puzzle_version_ids[r.progress];

  if not public.check_answer(v_answer, v_canonical) then
    -- 答錯:只推進這位玩家的答題計時窗(否則可以無限制地猜);房間、事件、活動時間都不變
    update public.players set last_answer_at = v_now where player_id = v_player;
    return jsonb_build_object('result', 'wrong', 'room', public.get_room_state(p_room_code), 'last_seq', r.last_seq);
  end if;

  -- 8. 答對:同一個交易內完成公告、序號、進度、關卡區間與計時窗(任一步失敗全部回滾)
  v_next := r.progress + 1;
  v_text := case when v_next <= v_total
    then v_nickname || ' 答對了,進入第 ' || v_next || ' 關'
    else v_nickname || ' 答對了,全部關卡完成!' end;
  v_event := public.append_room_event(p_room_code, 'system', null, null, v_text, v_now);
  update public.rooms set progress = v_next where room_code = p_room_code;
  select coalesce(max(solved_seq), 0) + 1 into v_start from public.room_stages where room_code = p_room_code and stage = r.progress - 1;
  insert into public.room_stages (room_code, stage, start_seq, solved_seq, solved_at)
    values (p_room_code, r.progress, v_start, (v_event ->> 'seq')::bigint, v_now);
  update public.players set last_answer_at = v_now where player_id = v_player;
  perform public.broadcast_room_event(p_room_code, 'stage_solved', jsonb_build_object(
    'event', v_event, 'room', public.get_room_state(p_room_code), 'solved_stage', r.progress));

  return jsonb_build_object('result', 'correct', 'room', public.get_room_state(p_room_code),
                            'event', v_event, 'last_seq', (v_event ->> 'seq')::bigint);
end $$;

create or replace function public.join_room(
  p_room_code text, p_nickname text, p_nickname_key text,
  p_pin_salt text, p_pin_hash text, p_pin_params text, p_session_hash text,
  p_ip_hash text default null, p_captcha_verified boolean default false, p_now timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  nick_max int := public.cfg_int('nickname_max')::int;
  max_players int := public.cfg_int('max_players_per_room')::int;
  lock_after int := public.cfg_int('login_lock_after_failures')::int;
  lock_base int := public.cfg_int('login_lock_base_seconds')::int;
  lock_max int := public.cfg_int('login_lock_max_seconds')::int;
  captcha_after int := public.cfg_int('turnstile_after_aggregate_failures')::int;
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_ip text := coalesce(p_ip_hash, '-');
  p public.players;
  v_player uuid;
  v_nickname text;
  v_old_gen int;
  v_new_gen int;
  v_event jsonb;
  v_blocked timestamptz;
  v_total bigint;
  v_failures bigint;
  v_wait_seconds numeric;
begin
  -- 無效輸入先於取鎖
  if p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$'
     or p_nickname is null or btrim(p_nickname) = '' or length(p_nickname) > nick_max
     or p_nickname_key is null or p_nickname_key = '' or length(p_nickname_key) > 64
     or p_pin_salt is null or p_pin_salt !~ '^[0-9a-f]{32}$'
     or p_pin_hash is null or p_pin_hash !~ '^[0-9a-f]{64}$'
     or p_pin_params is null or p_pin_params = ''
     or p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or v_ip !~ '^([0-9a-f]{1,64}|-)$'
     or p_captcha_verified is null then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  -- 房間列鎖:同一房間的加入一次一個(人數上限、同暱稱並行註冊、失敗階梯都靠它)
  perform 1 from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;

  select * into p from public.players where room_code = p_room_code and nickname_key = p_nickname_key;
  if found then
    -- 等待期間(含正確 PIN):不驗證 PIN、不寫入
    select blocked_until into v_blocked from public.login_failures
      where room_code = p_room_code and nickname_key = p_nickname_key and ip_hash = v_ip;
    if v_blocked is not null and v_now < v_blocked then raise exception 'app_error:THROTTLED'; end if;
    -- 彙總失敗達門檻:要求通過人機驗證(不是鎖死)
    select coalesce(sum(failures), 0) into v_total from public.login_failures
      where room_code = p_room_code and nickname_key = p_nickname_key;
    if v_total >= captcha_after and not p_captcha_verified then raise exception 'app_error:CAPTCHA_REQUIRED'; end if;

    -- 鹽不同:呼叫者用的是舊的(或不存在時的)憑證,請它重新取得再試
    if p.pin_salt <> p_pin_salt then raise exception 'app_error:CREDENTIAL_STALE'; end if;
    if p.pin_hash <> p_pin_hash then
      -- 失敗:一次 upsert(一列)。次數上限 10^9 避免溢位;等待 = base × 2^(超過門檻的次數),上限 max。
      insert into public.login_failures as f (room_code, nickname_key, ip_hash, failures, updated_at)
        values (p_room_code, p_nickname_key, v_ip, 1, v_now)
        on conflict (room_code, nickname_key, ip_hash) do update
          set failures = least(f.failures, 1000000000) + 1, updated_at = v_now
        returning failures into v_failures;
      if v_failures >= lock_after then
        v_wait_seconds := least(lock_base::numeric * power(2::numeric, least(v_failures - lock_after, 30)), lock_max);
        update public.login_failures set blocked_until = v_now + make_interval(secs => v_wait_seconds::double precision)
          where room_code = p_room_code and nickname_key = p_nickname_key and ip_hash = v_ip;
      end if;
      return jsonb_build_object('error', 'BAD_CREDENTIALS');
    end if;
    v_player := p.player_id;
    v_nickname := p.nickname; -- 保留第一次的顯示暱稱
    -- 成功:歸零這個暱稱的所有失敗(沒有先前失敗時這一句不寫入任何東西)
    delete from public.login_failures where room_code = p_room_code and nickname_key = p_nickname_key;
  else
    if (select count(*) from public.players where room_code = p_room_code) >= max_players then
      raise exception 'app_error:ROOM_FULL';
    end if;
    insert into public.players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params)
      values (p_room_code, p_nickname, p_nickname_key, p_pin_salt, p_pin_hash, p_pin_params)
      returning player_id into v_player;
    v_nickname := p_nickname;
  end if;

  -- 每位玩家只有一個有效工作階段:換成新的,舊的立即失效
  -- 舊的工作階段若仍有效,就是「被新登入取代」:取得序號、廣播 session_replaced(帶新的世代)。已失效(登出、過期)的不算。
  select s.generation into v_old_gen from public.sessions s
    where s.player_id = v_player and public.session_is_live(s.created_at, s.last_seen_at);
  insert into public.sessions (session_hash, player_id, room_code) values (p_session_hash, v_player, p_room_code)
    on conflict (player_id) do update set session_hash = excluded.session_hash, created_at = now(), last_seen_at = now(),
      generation = public.sessions.generation + 1
    returning generation into v_new_gen;
  if v_old_gen is not null then
    v_event := public.append_room_event(p_room_code, 'session_replaced', v_player, v_nickname, v_nickname, v_now, v_new_gen);
    perform public.broadcast_room_event(p_room_code, 'session_replaced', v_event);
  end if;

  return public.get_room_state(p_room_code) || jsonb_build_object('nickname', v_nickname);
end $$;

-- 訂閱政策(唯讀):連線的 topic 必須等於 room:<JWT 的 room_id claim>。與第 01 張 P1 實測通過的政策相同。
-- 注意這是「所有資料表對 authenticated 全拒絕」的唯一例外;沒有任何 INSERT、UPDATE、DELETE 政策。
create policy "room members can subscribe to their own room channel" on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) = 'room:' || (auth.jwt() ->> 'room_id')
  );

notify pgrst, 'reload schema';
