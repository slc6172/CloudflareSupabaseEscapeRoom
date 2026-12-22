-- 工作階段壽命與登出(第 20 張,SPEC §7、§12):
-- - 閒置超過 session_idle_hours(滑動)或自建立起超過 session_absolute_days → 視同不存在(INVALID_TOKEN)。
--   判斷集中在 public.session_is_live;所有讀取 sessions 的入口都套用它,所以不會有漏網的入口。
-- - 滑動由 resolve_session 負責:Worker 的每一個需要 session 的請求都會先走這裡(通過 CSRF 與 schema 驗證之後),
--   所以任何入口的活動都延長閒置期;為了不讓每次輪詢都寫入,距離上次記錄超過 1 分鐘才更新(閒置期的精確度是 1 分鐘)。
--   活動只更新 last_seen_at,不動 created_at,所以絕對上限不會被延長;已過期的 session 不會被活動復活。
-- - logout_session:刪除該工作階段(同一玩家再登入會建立新的)。

create function public.session_is_live(p_created_at timestamptz, p_last_seen_at timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select now() - p_last_seen_at <= make_interval(hours => public.cfg_int('session_idle_hours')::int)
     and now() - p_created_at <= make_interval(days => public.cfg_int('session_absolute_days')::int)
$$;

create or replace function public.resolve_session(p_session_hash text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r record;
begin
  select s.player_id, s.room_code, p.nickname, s.last_seen_at into r
    from public.sessions s join public.players p on p.player_id = s.player_id
    where s.session_hash = p_session_hash and public.session_is_live(s.created_at, s.last_seen_at);
  if not found then return null; end if;
  if r.last_seen_at < now() - interval '1 minute' then
    update public.sessions set last_seen_at = now() where session_hash = p_session_hash;
  end if;
  return jsonb_build_object('player_id', r.player_id, 'room_code', r.room_code, 'nickname', r.nickname);
end $$;

create function public.logout_session(p_session_hash text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  delete from public.sessions where session_hash = p_session_hash;
  return found;
end $$;

revoke all on function public.session_is_live(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.logout_session(text) from public, anon, authenticated;
grant execute on function public.logout_session(text) to service_role;

-- 以下四個函式與先前的版本相同,只有「session 查詢」多了存活條件。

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
  update public.players set last_chat_at = v_now where player_id = v_player;
  return jsonb_build_object('event', v_event, 'last_seq', (v_event ->> 'seq')::bigint);
end $$;

create or replace function public.sync_room(p_session_hash text, p_room_code text, p_after_seq bigint, p_limit int default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  cap int := public.cfg_int('poll_max_messages')::int;
  v_limit int;
  v_state jsonb;
  v_room_seq bigint;
  v_events jsonb;
  v_last bigint;
  v_returned bigint;
begin
  if p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  perform 1 from public.sessions where session_hash = p_session_hash and room_code = p_room_code
    and public.session_is_live(created_at, last_seen_at);
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if; -- 不洩漏任何房間資料
  if p_after_seq is null or p_after_seq < 0 or (p_limit is not null and p_limit < 1) then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  v_limit := least(coalesce(p_limit, cap), cap);

  v_state := public.get_room_state(p_room_code);
  v_room_seq := (v_state ->> 'last_seq')::bigint;

  if p_after_seq = v_room_seq then
    -- 已追上:不讀事件表
    return jsonb_build_object('room', v_state, 'events', '[]'::jsonb, 'last_seq', p_after_seq, 'has_more', false);
  elsif p_after_seq > v_room_seq then
    -- 客戶端序號大於房間序號(不該發生):不假設已追上,讀取確認並回報伺服端真實的最後序號
    select coalesce(max(seq), 0) into v_last from public.room_events where room_code = p_room_code;
    return jsonb_build_object('room', v_state, 'events', '[]'::jsonb, 'last_seq', v_last, 'has_more', false);
  end if;

  select coalesce(jsonb_agg(public.event_json(e) order by e.seq), '[]'::jsonb), max(e.seq)
    into v_events, v_returned
    from (select * from public.room_events where room_code = p_room_code and seq > p_after_seq order by seq limit v_limit) e;
  v_last := coalesce(v_returned, p_after_seq);
  return jsonb_build_object('room', v_state, 'events', v_events, 'last_seq', v_last, 'has_more', v_last < v_room_seq);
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

  return jsonb_build_object('result', 'correct', 'room', public.get_room_state(p_room_code),
                            'event', v_event, 'last_seq', (v_event ->> 'seq')::bigint);
end $$;

create or replace function public.get_stage_review(p_session_hash text, p_room_code text, p_stage integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  cap constant int := 500;
  r public.rooms;
  v_total int;
  v_start bigint;
  v_solved bigint;
  v_question text;
  v_events jsonb;
  v_count int;
begin
  if p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  -- 先驗身分:無效或不屬於這個房間的 session 一律 INVALID_TOKEN(不洩漏任何房間資料)
  perform 1 from public.sessions where session_hash = p_session_hash and room_code = p_room_code
    and public.session_is_live(created_at, last_seen_at);
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;

  select * into r from public.rooms where room_code = p_room_code;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  v_total := cardinality(r.puzzle_version_ids);
  -- 只能回顧已解開的關卡(1 到 P−1);目前進行中的關、之後的關、超出總數都拒絕,不能提前偷看
  if p_stage is null or p_stage < 1 or p_stage >= r.progress or p_stage > v_total then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  select s.start_seq, s.solved_seq into v_start, v_solved from public.room_stages s where s.room_code = p_room_code and s.stage = p_stage;
  if not found then raise exception 'app_error:INTERNAL'; end if; -- 已解開卻沒有區間紀錄:資料不一致,失敗關閉
  select v.question into v_question from public.puzzle_versions v where v.id = r.puzzle_version_ids[p_stage];

  select coalesce(jsonb_agg(public.event_json(e) order by e.seq), '[]'::jsonb), count(*)
    into v_events, v_count
    from (select * from public.room_events
            where room_code = p_room_code and kind = 'chat' and seq between v_start and v_solved
            order by seq limit cap + 1) e;
  if v_count > cap then
    -- 超過上限:只回最早的 cap 則(上面多取 1 則只是為了判斷)
    select coalesce(jsonb_agg(public.event_json(e) order by e.seq), '[]'::jsonb) into v_events
      from (select * from public.room_events
              where room_code = p_room_code and kind = 'chat' and seq between v_start and v_solved
              order by seq limit cap) e;
  end if;
  return jsonb_build_object('stage', p_stage, 'question', v_question, 'events', v_events, 'truncated', v_count > cap);
end $$;

notify pgrst, 'reload schema';
