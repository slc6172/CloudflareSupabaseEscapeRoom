-- 答題、換關與破關(第 15 張,SPEC §4、§9)。
-- - 答案只存在 puzzle_versions;沒有任何函式回傳答案(包含答錯、過期與錯誤)。
-- - 比對在資料庫內執行:兩邊都做 NFKC 正規化、去首尾空白、轉小寫,再嚴格相等。
-- - submit_answer 順序:格式 → 身分 → 答案內容 → 取房間列鎖 → 鎖內再確認身分 → 過期檢查 → 頻率限制 → 比對 → 寫入。
--   過期先於頻率限制(過期的提交不評分、不消耗額度);被拒絕的請求不推進計時窗。
-- - 回應是「結果」(correct / wrong / stale),因為錯誤碼清單固定,沒有「過期」錯誤碼;過期的回應帶目前房間狀態讓客戶端重畫。
-- - 答對:進度、公告事件(序號)、該關的序號區間、計時窗都在同一個交易內,全有或全無。
-- - 內部錯誤以 `app_error:<錯誤碼>` 表示;時間可由 p_now 注入(只有 service_role 能呼叫)。

alter table public.players add column last_answer_at timestamptz;

-- 每一關解開時的序號區間(明確欄位,取代以系統公告個數推導):第 N 關的討論期間是 [start_seq, solved_seq]。
create table public.room_stages (
  room_code text not null references public.rooms (room_code) on delete cascade,
  stage integer not null check (stage >= 1),
  start_seq bigint not null check (start_seq >= 1),
  solved_seq bigint not null check (solved_seq >= start_seq),
  solved_at timestamptz not null default now(),
  primary key (room_code, stage)
);
alter table public.room_stages enable row level security;
revoke all on table public.room_stages from public, anon, authenticated, service_role;

create function public.normalize_answer(t text) returns text
language sql immutable set search_path = '' as $$
  select lower(regexp_replace(normalize(coalesce(t, ''), NFKC), '^\s+|\s+$', '', 'g'))
$$;

-- 空值、空字串一律不符(不丟例外、不誤判)。
create function public.check_answer(submitted text, canonical text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare a text; b text;
begin
  if submitted is null or canonical is null then return false; end if;
  a := public.normalize_answer(submitted);
  b := public.normalize_answer(canonical);
  return a <> '' and a = b;
end $$;

create function public.submit_answer(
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
    where s.session_hash = p_session_hash and s.room_code = p_room_code;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 3. 答案內容(便宜,不消耗額度):去首尾空白後 1 到 200 字(以字元計)
  v_answer := regexp_replace(coalesce(p_answer, ''), '^\s+|\s+$', '', 'g');
  if char_length(v_answer) < 1 or char_length(v_answer) > 200 then raise exception 'app_error:INVALID_INPUT'; end if;

  -- 4. 房間列鎖:過期檢查、頻率限制、評分、換關都在鎖內
  select * into r from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'app_error:INVALID_TOKEN'; end if;
  -- 等鎖期間 session 可能已被新登入取代:鎖內再確認一次
  perform 1 from public.sessions where session_hash = p_session_hash and player_id = v_player;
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

revoke all on function public.normalize_answer(text) from public, anon, authenticated, service_role;
revoke all on function public.check_answer(text, text) from public, anon, authenticated, service_role;
revoke all on function public.submit_answer(text, text, integer, text, timestamptz) from public, anon, authenticated;
grant execute on function public.submit_answer(text, text, integer, text, timestamptz) to service_role;

notify pgrst, 'reload schema';
