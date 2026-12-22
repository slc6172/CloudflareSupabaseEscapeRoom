-- 聊天、序號與同步(第 14 張,SPEC §9、§10、§11)。
-- - 聊天與系統公告共用同一個房間內序號空間(rooms.last_seq),序號由房間列鎖保證連續無空洞。
-- - post_chat:先驗身分(無效 session 不計數)→ 輸入檢查 → 取房間列鎖 → 頻率限制 → 寫入。被拒不寫入、不推進計時窗。
-- - sync_room:唯讀,不取鎖;客戶端序號等於房間序號時不讀事件表。
-- - append_room_event:內部函式(呼叫者須在房間列鎖內);答題換關的系統公告之後也用它。不對任何角色開放。
-- - 內部錯誤以 `app_error:<錯誤碼>` 表示;時間可由 p_now 注入(只有 service_role 能呼叫)。

create table public.room_events (
  room_code text not null references public.rooms (room_code) on delete cascade,
  seq bigint not null check (seq >= 1),
  kind text not null check (kind in ('chat', 'system')),
  -- 聊天的發送者(由伺服端依 session 決定);系統公告為 null。不設外鍵:事件是房間的歷史紀錄。
  player_id uuid,
  nickname text,
  content text not null check (char_length(content) between 1 and 2000),
  created_at timestamptz not null default now(),
  primary key (room_code, seq)
);
alter table public.room_events enable row level security;
revoke all on table public.room_events from public, anon, authenticated, service_role;

alter table public.players add column last_chat_at timestamptz;

-- 事件的對外形狀:時間是固定格式的 ISO 字串(UTC,毫秒)。
create function public.event_json(e public.room_events) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'seq', e.seq, 'type', e.kind, 'nickname', e.nickname, 'content', e.content,
    'created_at', to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
$$;

-- 內部:在房間內分配下一個序號並寫入事件。呼叫者必須已取得(或這個 UPDATE 本身就取得)房間列鎖。
create function public.append_room_event(
  p_room_code text, p_kind text, p_player_id uuid, p_nickname text, p_content text, p_now timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_seq bigint;
  e public.room_events;
begin
  update public.rooms set last_seq = last_seq + 1, last_activity_at = coalesce(p_now, clock_timestamp())
    where room_code = p_room_code returning last_seq into v_seq;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;
  insert into public.room_events (room_code, seq, kind, player_id, nickname, content, created_at)
    values (p_room_code, v_seq, p_kind, p_player_id, p_nickname, p_content, coalesce(p_now, clock_timestamp()))
    returning * into e;
  return public.event_json(e);
end $$;

create function public.post_chat(p_session_hash text, p_room_code text, p_content text, p_now timestamptz default null) returns jsonb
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
    where s.session_hash = p_session_hash and s.room_code = p_room_code;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 3. 內容(便宜,不消耗額度):首尾空白去除後 1 到 message_max 字(以字元計)
  v_content := regexp_replace(coalesce(p_content, ''), '^\s+|\s+$', '', 'g');
  if char_length(v_content) < 1 or char_length(v_content) > max_len then raise exception 'app_error:INVALID_INPUT'; end if;

  -- 4. 房間列鎖:序號、頻率限制都在鎖內
  perform 1 from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 等鎖期間 session 可能已被新登入取代:鎖內再確認一次
  perform 1 from public.sessions where session_hash = p_session_hash and player_id = v_player;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;

  select last_chat_at into v_last from public.players where player_id = v_player;
  if v_last is not null and v_now < v_last + make_interval(secs => interval_ms / 1000.0) then
    raise exception 'app_error:RATE_LIMITED'; -- 被拒不寫入、不推進計時窗
  end if;

  v_event := public.append_room_event(p_room_code, 'chat', v_player, v_nickname, v_content, v_now);
  update public.players set last_chat_at = v_now where player_id = v_player;
  return jsonb_build_object('event', v_event, 'last_seq', (v_event ->> 'seq')::bigint);
end $$;

-- 同步:唯讀、不取鎖。回房間狀態(含目前題目)與序號大於 p_after_seq 的事件(單次最多 poll_max_messages 則)。
create function public.sync_room(p_session_hash text, p_room_code text, p_after_seq bigint, p_limit int default null) returns jsonb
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
  perform 1 from public.sessions where session_hash = p_session_hash and room_code = p_room_code;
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

revoke all on function public.event_json(public.room_events) from public, anon, authenticated;
revoke all on function public.append_room_event(text, text, uuid, text, text, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.post_chat(text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.sync_room(text, text, bigint, int) from public, anon, authenticated;
grant execute on function public.post_chat(text, text, text, timestamptz) to service_role;
grant execute on function public.sync_room(text, text, bigint, int) to service_role;

notify pgrst, 'reload schema';
