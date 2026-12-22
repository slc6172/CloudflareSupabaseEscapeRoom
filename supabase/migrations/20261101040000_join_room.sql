-- 加入與重新登入(第 12 張,SPEC §3、§7、§9)。
-- 流程:Credential Service 先呼叫 get_player_credential(不取鎖),在鎖外完成 PBKDF2,
-- 再呼叫 join_room;join_room 在房間列鎖內只做「比對與提交」。
-- 內部錯誤以 `app_error:<錯誤碼>` 表示;CREDENTIAL_STALE 只在服務與資料庫之間使用(並行註冊時鹽已變),不會對外。

-- 取得某暱稱鍵的憑證(鹽、雜湊、參數);沒有該玩家 = 註冊(player 為 null)。
create function public.get_player_credential(p_room_code text, p_nickname_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  p public.players;
begin
  if p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$'
     or p_nickname_key is null or p_nickname_key = '' or length(p_nickname_key) > 64 then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  perform 1 from public.rooms where room_code = p_room_code;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;
  select * into p from public.players where room_code = p_room_code and nickname_key = p_nickname_key;
  if not found then return jsonb_build_object('player', null); end if;
  return jsonb_build_object('player', jsonb_build_object('pin_salt', p.pin_salt, 'pin_hash', p.pin_hash, 'pin_params', p.pin_params));
end $$;

-- 加入:新暱稱 = 註冊;既有暱稱 = 重新登入並輪換工作階段(舊的立即失效)。
-- 驗證與格式檢查在取鎖之前;鎖內只比對與寫入。
create function public.join_room(
  p_room_code text, p_nickname text, p_nickname_key text,
  p_pin_salt text, p_pin_hash text, p_pin_params text, p_session_hash text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  nick_max int := public.cfg_int('nickname_max')::int;
  max_players int := public.cfg_int('max_players_per_room')::int;
  p public.players;
  v_player uuid;
  v_nickname text;
begin
  -- 無效輸入先於取鎖
  if p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$'
     or p_nickname is null or btrim(p_nickname) = '' or length(p_nickname) > nick_max
     or p_nickname_key is null or p_nickname_key = '' or length(p_nickname_key) > 64
     or p_pin_salt is null or p_pin_salt !~ '^[0-9a-f]{32}$'
     or p_pin_hash is null or p_pin_hash !~ '^[0-9a-f]{64}$'
     or p_pin_params is null or p_pin_params = ''
     or p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  -- 房間列鎖:同一房間的加入一次一個(人數上限與同暱稱並行註冊都靠它)
  perform 1 from public.rooms where room_code = p_room_code for update;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;

  select * into p from public.players where room_code = p_room_code and nickname_key = p_nickname_key;
  if found then
    -- 鹽不同:呼叫者用的是舊的(或不存在時的)憑證,請它重新取得再試
    if p.pin_salt <> p_pin_salt then raise exception 'app_error:CREDENTIAL_STALE'; end if;
    if p.pin_hash <> p_pin_hash then raise exception 'app_error:BAD_CREDENTIALS'; end if;
    v_player := p.player_id;
    v_nickname := p.nickname; -- 保留第一次的顯示暱稱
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

revoke all on function public.get_player_credential(text, text) from public, anon, authenticated;
revoke all on function public.join_room(text, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.get_player_credential(text, text) to service_role;
grant execute on function public.join_room(text, text, text, text, text, text, text) to service_role;

notify pgrst, 'reload schema';
