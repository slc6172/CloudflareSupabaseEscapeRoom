-- 房間、玩家、工作階段(第 11 張,SPEC §3、§7、§9)。
-- 內部錯誤以 `app_error:<錯誤碼>` 表示,由 Worker 對映成對外的錯誤契約。
-- 資料表對外全拒絕;RPC 只授權給 service_role。

create table public.rooms (
  room_code text primary key check (room_code ~ '^[A-HJ-NP-Z2-9]{8,12}$'),
  theme_id text not null references public.themes (theme_id),
  -- 建房當下抽出的題目版本,順序即遊玩順序(進度從 1 開始,指向這個陣列的位置)。
  puzzle_version_ids uuid[] not null check (cardinality(puzzle_version_ids) >= 1),
  progress integer not null default 1 check (progress >= 1),
  last_seq bigint not null default 0,
  created_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now()
);

create table public.players (
  player_id uuid primary key default gen_random_uuid(),
  room_code text not null references public.rooms (room_code) on delete cascade,
  nickname text not null check (btrim(nickname) <> ''),
  nickname_key text not null check (nickname_key <> '' and length(nickname_key) <= 64),
  -- 只存每位玩家獨立的鹽與經 pepper 處理的雜湊(pepper 只在 Credential Service 的執行期密鑰),絕不存 PIN。
  pin_salt text not null check (pin_salt ~ '^[0-9a-f]{32}$'),
  pin_hash text not null check (pin_hash ~ '^[0-9a-f]{64}$'),
  pin_params text not null,
  created_at timestamptz not null default now(),
  unique (room_code, nickname_key)
);

create table public.sessions (
  -- 只存工作階段值的 SHA-256;原值只存在於使用者的 cookie。
  session_hash text primary key check (session_hash ~ '^[0-9a-f]{64}$'),
  -- unique:每位玩家同時只有一個有效工作階段。
  player_id uuid not null unique references public.players (player_id) on delete cascade,
  room_code text not null references public.rooms (room_code) on delete cascade,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

alter table public.rooms enable row level security;
alter table public.players enable row level security;
alter table public.sessions enable row level security;
revoke all on table public.rooms, public.players, public.sessions from public, anon, authenticated, service_role;

-- 房間代碼:密碼學安全亂數(gen_random_uuid 由 pg_strong_random 產生),32 字元字集(去除 0 O 1 I)。
-- 每個位元組取低 5 位元(256 是 32 的整數倍,沒有取模偏差);UUID 的位元組 6 與 8 含固定的版本/變體位元,跳過。
create function public.generate_room_code() returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  len int := public.cfg_int('room_code_length')::int;
  code text := '';
  b bytea;
  i int;
begin
  while length(code) < len loop
    b := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    for i in 0..15 loop
      continue when i in (6, 8);
      exit when length(code) >= len;
      code := code || substr(alphabet, (get_byte(b, i) & 31) + 1, 1);
    end loop;
  end loop;
  return code;
end $$;

create function public.get_room_state(p_room_code text) returns jsonb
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
    'last_seq', r.last_seq
  );
end $$;

-- 建房:單一交易內完成抽題、建立房間、建立建房者、發出工作階段;任一步失敗全部回滾。
create function public.create_room(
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
  if not found or t.mode <> 'random' then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  select count(*) into available from public.puzzles p
    where p.theme_id = t.theme_id and not p.archived
      and exists (select 1 from public.puzzle_versions v where v.puzzle_id = p.puzzle_id);
  if available < t.pick then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  -- 以密碼學安全亂數為排序鍵抽出 pick 個不重複的題目版本(每題取最新版本)。
  ids := array(
    select v.id
    from public.puzzles p
    join lateral (
      select pv.id from public.puzzle_versions pv where pv.puzzle_id = p.puzzle_id
      order by pv.created_at desc, pv.id limit 1
    ) v on true
    where p.theme_id = t.theme_id and not p.archived
    order by gen_random_uuid()
    limit t.pick
  );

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

create function public.resolve_session(p_session_hash text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('player_id', p.player_id, 'room_code', s.room_code, 'nickname', p.nickname)
  from public.sessions s join public.players p on p.player_id = s.player_id
  where s.session_hash = p_session_hash
$$;

revoke all on function public.generate_room_code() from public, anon, authenticated;
revoke all on function public.get_room_state(text) from public, anon, authenticated;
revoke all on function public.create_room(text, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.resolve_session(text) from public, anon, authenticated;
grant execute on function public.generate_room_code() to service_role;
grant execute on function public.get_room_state(text) to service_role;
grant execute on function public.create_room(text, text, text, text, text, text, text) to service_role;
grant execute on function public.resolve_session(text) to service_role;

notify pgrst, 'reload schema';
