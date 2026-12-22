-- 登入節流(第 13 張,SPEC §8):失敗階梯(房間 + 暱稱鍵 + IP 雜湊)與彙總保護。
-- - 一次失敗只寫入一列(upsert);彙總失敗數 = 同房間同暱稱所有 IP 列的加總,不需要第二張表。
-- - 節流與人機驗證的檢查、失敗的記錄都在房間列鎖內完成,並行猜測無法繞過階梯。
-- - BAD_CREDENTIALS 以「結果」回傳而不是例外:例外會把剛寫入的失敗紀錄一起回滾。
-- - 等待期間與需要人機驗證時,不驗證 PIN、不寫入(以例外回傳)。
-- - 時間可由 p_now 注入(只有 service_role 能呼叫),讓邊界能精確測試;正式呼叫不帶,使用實際時間。

create table public.login_failures (
  room_code text not null references public.rooms (room_code) on delete cascade,
  nickname_key text not null check (nickname_key <> '' and length(nickname_key) <= 64),
  -- 每月輪換密鑰的 HMAC 截斷值;取不到 IP 時用 '-'(共用的一列)。絕不存原始 IP。
  ip_hash text not null check (ip_hash ~ '^([0-9a-f]{1,64}|-)$'),
  failures bigint not null check (failures >= 1),
  blocked_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key (room_code, nickname_key, ip_hash)
);
alter table public.login_failures enable row level security;
revoke all on table public.login_failures from public, anon, authenticated, service_role;

-- 取代第 12 張的版本(新增參數):先移除舊簽章。
drop function public.get_player_credential(text, text);
drop function public.join_room(text, text, text, text, text, text, text);

-- 彙總失敗的人機驗證門檻與節流狀態,供 Credential Service 在鎖外「先看一眼」(省下昂貴的雜湊)。
-- 真正的判斷在 join_room 的鎖內再做一次。
create function public.get_player_credential(
  p_room_code text, p_nickname_key text, p_ip_hash text default null, p_now timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p public.players;
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_ip text := coalesce(p_ip_hash, '-');
  v_blocked timestamptz;
  v_total bigint;
begin
  if p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$'
     or p_nickname_key is null or p_nickname_key = '' or length(p_nickname_key) > 64
     or v_ip !~ '^([0-9a-f]{1,64}|-)$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  perform 1 from public.rooms where room_code = p_room_code;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;
  select * into p from public.players where room_code = p_room_code and nickname_key = p_nickname_key;
  if not found then
    return jsonb_build_object('player', null, 'throttled', false, 'retry_after_ms', null, 'captcha_required', false);
  end if;
  select blocked_until into v_blocked from public.login_failures
    where room_code = p_room_code and nickname_key = p_nickname_key and ip_hash = v_ip;
  select coalesce(sum(failures), 0) into v_total from public.login_failures
    where room_code = p_room_code and nickname_key = p_nickname_key;
  return jsonb_build_object(
    'player', jsonb_build_object('pin_salt', p.pin_salt, 'pin_hash', p.pin_hash, 'pin_params', p.pin_params),
    'throttled', v_blocked is not null and v_now < v_blocked,
    'retry_after_ms', case when v_blocked is not null and v_now < v_blocked
      then ceil(extract(epoch from (v_blocked - v_now)) * 1000)::bigint else null end,
    'captcha_required', v_total >= public.cfg_int('turnstile_after_aggregate_failures')
  );
end $$;

-- 加入:新暱稱 = 註冊;既有暱稱 = 重新登入並輪換工作階段。
create function public.join_room(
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
  insert into public.sessions (session_hash, player_id, room_code) values (p_session_hash, v_player, p_room_code)
    on conflict (player_id) do update set session_hash = excluded.session_hash, created_at = now(), last_seen_at = now();

  return public.get_room_state(p_room_code) || jsonb_build_object('nickname', v_nickname);
end $$;

revoke all on function public.get_player_credential(text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.join_room(text, text, text, text, text, text, text, text, boolean, timestamptz) from public, anon, authenticated;
grant execute on function public.get_player_credential(text, text, text, timestamptz) to service_role;
grant execute on function public.join_room(text, text, text, text, text, text, text, text, boolean, timestamptz) to service_role;

notify pgrst, 'reload schema';
