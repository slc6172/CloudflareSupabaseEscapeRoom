-- 安全事件記錄(第 10 張,SPEC §13、§17、§18)。
-- 只存「類型、房間代碼、暱稱鍵、截斷的月輪換 IP 雜湊、時間」。絕不存 PIN、session、鹽、雜湊、完整 IP、聊天內容。
-- 資料表對外全拒絕(連 service_role 都不能直接讀寫),只能透過下面的 RPC。

create table public.security_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  event_type text not null check (event_type in (
    'LOGIN_FAILED', 'LOGIN_THROTTLED', 'INVALID_TOKEN', 'RATE_LIMITED', 'CAPACITY', 'CAPTCHA_FAILED', 'ROOM_FULL')),
  room_code text,
  nickname_key text,
  ip_hash text check (ip_hash is null or ip_hash ~ '^[0-9a-f]{16}$')
);
create index security_events_created_idx on public.security_events (created_at);
create index security_events_type_created_idx on public.security_events (event_type, created_at);

alter table public.security_events enable row level security;
revoke all on table public.security_events from public, anon, authenticated, service_role;

-- 寫入:所有使用者可控的輸入都在這裡再清理一次(Worker 端之外的第二道關)。
--  * 房間代碼:大寫後必須符合 32 字元字集(無 0 O 1 I)的 8 到 12 碼,否則以 (invalid) 取代,
--    所以 session 或雜訊無法混進紀錄。
--  * 暱稱鍵:控制字元與換行換成空白、截斷到 64 字,無法偽造第二行日誌。
--  * IP 雜湊:只接受 16 到 64 位十六進位並截斷到 16 位;其他一律存 NULL(原始 IP 絕不入庫)。
create function public.record_security_event(
  p_event_type text, p_room_code text, p_nickname_key text, p_ip_hash text
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_room text;
  v_nick text;
  v_ip text;
  v_id bigint;
begin
  v_room := nullif(btrim(coalesce(p_room_code, '')), '');
  if v_room is not null then
    v_room := upper(v_room);
    if v_room !~ '^[A-HJ-NP-Z2-9]{8,12}$' then
      v_room := '(invalid)';
    end if;
  end if;

  v_nick := nullif(btrim(left(
    regexp_replace(coalesce(p_nickname_key, ''), E'[\\x01-\\x1f\\x7f-\\x9f\\u2028\\u2029]', ' ', 'g'), 64)), '');

  v_ip := case when p_ip_hash ~ '^[0-9a-f]{16,64}$' then left(p_ip_hash, 16) else null end;

  insert into public.security_events (event_type, room_code, nickname_key, ip_hash)
    values (p_event_type, v_room, v_nick, v_ip)
    returning id into v_id;
  return v_id;
end $$;

-- 清除超過保留期的事件(保留天數由設定 security_events_retention_days 控制,預設 30 天)。
-- 排程由第 22 張的清除作業呼叫;可重複執行。
create function public.purge_security_events() returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  with d as (
    delete from public.security_events
    where created_at < now() - make_interval(days => public.cfg_int('security_events_retention_days')::int)
    returning 1
  )
  select count(*)::int into n from d;
  return n;
end $$;

revoke all on function public.record_security_event(text, text, text, text) from public, anon, authenticated;
revoke all on function public.purge_security_events() from public, anon, authenticated;
grant execute on function public.record_security_event(text, text, text, text) to service_role;
grant execute on function public.purge_security_events() to service_role;

notify pgrst, 'reload schema';
