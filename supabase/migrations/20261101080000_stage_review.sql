-- 關卡回顧(第 16 張,SPEC §9)。
-- - 房間狀態新增 solved_stages(已解關卡編號,由進度推導:1 到 P−1;破關後為全部關卡),前端用它列出可回顧的關卡。
-- - get_stage_review:唯讀、不取鎖。回傳第 N 關的題目版本與「該關討論期間」的聊天紀錄;
--   討論期間取自第 15 張記錄的明確欄位 room_stages [start_seq, solved_seq](不靠系統公告個數推導)。
-- - 只含聊天(系統公告是邊界,不算討論內容);單次最多 500 則(防止回應無限大),超過回最早的 500 則並標示 truncated。
-- - 未解開的關卡(含目前進行中的關)與超出範圍一律 INVALID_INPUT;身分先於關卡編號檢查。
-- - 內部錯誤以 `app_error:<錯誤碼>` 表示。答案從不出現在任何回應。

create or replace function public.get_room_state(p_room_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r public.rooms;
  t public.themes;
  total int;
  q text;
begin
  select * into r from public.rooms where room_code = p_room_code;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;
  select * into t from public.themes where theme_id = r.theme_id;
  total := cardinality(r.puzzle_version_ids);
  if r.progress <= total then
    select v.question into q from public.puzzle_versions v where v.id = r.puzzle_version_ids[r.progress];
  end if;
  -- 絕不回傳答案。進度超過題目總數就是破關狀態,沒有目前題目。
  return jsonb_build_object(
    'room_code', r.room_code,
    'theme', jsonb_build_object('theme_id', t.theme_id, 'name', t.name),
    'status', case when r.progress > total then 'solved' else 'active' end,
    'progress', r.progress,
    'total', total,
    'question', q,
    'last_seq', r.last_seq,
    -- 已解關卡:1 到 P−1(未解任何關為空;破關後為全部)
    'solved_stages', coalesce((select jsonb_agg(g order by g) from generate_series(1, least(r.progress - 1, total)) g), '[]'::jsonb)
  );
end $$;

create function public.get_stage_review(p_session_hash text, p_room_code text, p_stage integer) returns jsonb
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
  perform 1 from public.sessions where session_hash = p_session_hash and room_code = p_room_code;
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

revoke all on function public.get_stage_review(text, text, integer) from public, anon, authenticated;
grant execute on function public.get_stage_review(text, text, integer) to service_role;

notify pgrst, 'reload schema';
