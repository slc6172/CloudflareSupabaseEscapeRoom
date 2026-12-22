-- 設定管道(第 08 張,SPEC §12)。
-- config_envelope:SPEC §12 的「絕對界線」,只能由遷移修改;連 service_role 都不能寫。
--   git 的 config/limits.json 只能在這個信封之內收緊,不能放寬;安全下限(PIN 最小位數、節流不可關閉等)因此無法被降低。
-- app_config:目前生效的值與 git 界線;觸發器讓「同步」與「緊急直接改 SQL」走同一套檢查。

create table public.config_envelope (
  name text primary key,
  kind text not null check (kind in ('int', 'enum', 'set')),
  min_value bigint,
  max_value bigint,
  allowed jsonb,
  check (
    (kind = 'int' and min_value is not null and max_value is not null and min_value <= max_value and allowed is null)
    or (kind in ('enum', 'set') and allowed is not null and jsonb_typeof(allowed) = 'array' and min_value is null and max_value is null)
  )
);

create table public.app_config (
  name text primary key references public.config_envelope (name),
  value jsonb not null,
  min_value bigint,
  max_value bigint,
  updated_at timestamptz not null default now()
);

alter table public.config_envelope enable row level security;
alter table public.app_config enable row level security;
revoke all on table public.config_envelope from public, anon, authenticated, service_role;
revoke all on table public.app_config from public, anon, authenticated, service_role;

insert into public.config_envelope (name, kind, min_value, max_value, allowed) values
  ('max_players_per_room', 'int', 2, 16, null),
  ('max_total_rooms', 'int', 10, 2000, null),
  ('max_active_rooms', 'int', 1, 200, null),
  ('active_window_minutes', 'int', 1, 60, null),
  ('max_room_creations_per_hour', 'int', 1, 600, null),
  ('max_room_creations_per_day', 'int', 1, 2000, null),
  ('nickname_max', 'int', 8, 32, null),
  ('pin_min', 'int', 4, 8, null),
  ('pin_max', 'int', 8, 16, null),
  ('message_max', 'int', 50, 2000, null),
  ('room_code_length', 'int', 8, 12, null),
  ('chat_min_interval_ms', 'int', 250, 10000, null),
  ('answer_min_interval_ms', 'int', 500, 30000, null),
  ('login_lock_after_failures', 'int', 2, 10, null),
  ('login_lock_base_seconds', 'int', 5, 300, null),
  ('login_lock_max_seconds', 'int', 60, 86400, null),
  ('turnstile_after_aggregate_failures', 'int', 3, 100, null),
  ('poll_max_messages', 'int', 10, 500, null),
  ('max_chat_events_per_room', 'int', 200, 20000, null),
  ('fallback_poll_seconds', 'int', 10, 120, null),
  ('realtime_jwt_ttl_minutes', 'int', 5, 60, null),
  ('session_idle_hours', 'int', 1, 72, null),
  ('session_absolute_days', 'int', 1, 30, null),
  ('room_cleanup_days', 'int', 1, 180, null),
  ('empty_room_cleanup_hours', 'int', 1, 720, null),
  ('security_events_retention_days', 'int', 7, 90, null),
  ('puzzle_pick_min', 'int', 1, 10, null),
  ('puzzle_pick_max', 'int', 10, 100, null),
  ('max_sequential_puzzles', 'int', 5, 200, null),
  ('media_max_bytes_image', 'int', 10240, 2097152, null),
  ('media_max_dimension_image', 'int', 200, 4096, null),
  ('media_allowed_kinds', 'set', null, null, '["image", "audio", "video"]'::jsonb),
  ('media_allowed_mimes', 'set', null, null, '["image/png", "image/jpeg", "image/webp"]'::jsonb),
  ('media_delivery', 'enum', null, null, '["assets", "storage"]'::jsonb);

-- 檢查單一設定項目:名稱已知、型別正確、git 界線在信封內、值在界線內。
create function public.config_check_item(p_name text, p_value jsonb, p_min bigint, p_max bigint)
returns void language plpgsql stable set search_path = '' as $$
declare
  e public.config_envelope;
  n bigint;
  bad int;
begin
  select * into e from public.config_envelope where name = p_name;
  if not found then
    raise exception 'config_invalid: % is not a known setting', p_name;
  end if;

  if e.kind = 'int' then
    if jsonb_typeof(p_value) <> 'number' or (p_value #>> '{}') !~ '^-?[0-9]+$' then
      raise exception 'config_invalid: % must be an integer', p_name;
    end if;
    if p_min is null or p_max is null then
      raise exception 'config_invalid: % requires min and max', p_name;
    end if;
    if p_min > p_max or p_min < e.min_value or p_max > e.max_value then
      raise exception 'config_invalid: % bounds [%, %] are outside the allowed envelope [%, %]', p_name, p_min, p_max, e.min_value, e.max_value;
    end if;
    n := (p_value #>> '{}')::bigint;
    if n < p_min or n > p_max then
      raise exception 'config_invalid: % value % is outside [%, %]', p_name, n, p_min, p_max;
    end if;
  elsif e.kind = 'enum' then
    if jsonb_typeof(p_value) <> 'string' or not (e.allowed ? (p_value #>> '{}')) then
      raise exception 'config_invalid: % must be one of %', p_name, e.allowed;
    end if;
  else
    if jsonb_typeof(p_value) <> 'array' or jsonb_array_length(p_value) = 0 then
      raise exception 'config_invalid: % must be a non-empty list', p_name;
    end if;
    select count(*) into bad from jsonb_array_elements(p_value) x
      where jsonb_typeof(x) <> 'string' or not (e.allowed ? (x #>> '{}'));
    if bad > 0 then
      raise exception 'config_invalid: % contains values outside %', p_name, e.allowed;
    end if;
  end if;
end $$;

create function public.app_config_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  perform public.config_check_item(new.name, new.value, new.min_value, new.max_value);
  new.updated_at := now();
  return new;
end $$;

create trigger app_config_guard before insert or update on public.app_config
  for each row execute function public.app_config_guard();

-- 跨變數條件:在提交時檢查(同一個交易內可先後修改兩個值)。
-- 延遲到提交時才執行,那時已回到呼叫者身分,所以必須是 security definer 才讀得到設定表。
create function public.config_check_pairs() returns trigger language plpgsql security definer set search_path = '' as $$
declare a bigint; b bigint;
begin
  select (value #>> '{}')::bigint into a from public.app_config where name = 'login_lock_base_seconds';
  select (value #>> '{}')::bigint into b from public.app_config where name = 'login_lock_max_seconds';
  if a is not null and b is not null and a > b then
    raise exception 'config_invalid: login_lock_base_seconds (%) must not exceed login_lock_max_seconds (%)', a, b;
  end if;
  select (value #>> '{}')::bigint into a from public.app_config where name = 'pin_min';
  select (value #>> '{}')::bigint into b from public.app_config where name = 'pin_max';
  if a is not null and b is not null and a > b then
    raise exception 'config_invalid: pin_min (%) must not exceed pin_max (%)', a, b;
  end if;
  select (value #>> '{}')::bigint into a from public.app_config where name = 'puzzle_pick_min';
  select (value #>> '{}')::bigint into b from public.app_config where name = 'puzzle_pick_max';
  if a is not null and b is not null and a > b then
    raise exception 'config_invalid: puzzle_pick_min (%) must not exceed puzzle_pick_max (%)', a, b;
  end if;
  return null;
end $$;

create constraint trigger app_config_pairs after insert or update on public.app_config
  deferrable initially deferred for each row execute function public.config_check_pairs();

-- 同步:payload 必須恰好包含信封內的每一個變數;全部成功或全部不變。
create function public.sync_config(p_items jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  k text;
  v jsonb;
  missing text;
  changed int := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'object' then
    raise exception 'config_invalid: payload must be an object';
  end if;
  for k in select jsonb_object_keys(p_items) loop
    if not exists (select 1 from public.config_envelope where name = k) then
      raise exception 'config_invalid: % is not a known setting', k;
    end if;
  end loop;
  select string_agg(e.name, ', ' order by e.name) into missing
    from public.config_envelope e where not (p_items ? e.name);
  if missing is not null then
    raise exception 'config_invalid: missing settings: %', missing;
  end if;

  for k, v in select key, value from jsonb_each(p_items) loop
    if jsonb_typeof(v) <> 'object' or not (v ? 'value') then
      raise exception 'config_invalid: % must be an object with a value', k;
    end if;
    insert into public.app_config as c (name, value, min_value, max_value)
      values (k, v -> 'value', (v ->> 'min')::bigint, (v ->> 'max')::bigint)
    on conflict (name) do update
      set value = excluded.value, min_value = excluded.min_value, max_value = excluded.max_value
      where (c.value, c.min_value, c.max_value) is distinct from (excluded.value, excluded.min_value, excluded.max_value);
    if found then changed := changed + 1; end if;
  end loop;
  return jsonb_build_object('changed', changed);
end $$;

create function public.get_config() returns jsonb language sql stable security definer set search_path = ''
as $$ select coalesce(jsonb_object_agg(name, value), '{}'::jsonb) from public.app_config $$;

create function public.get_config_full() returns jsonb language sql stable security definer set search_path = ''
as $$ select coalesce(jsonb_object_agg(name, jsonb_strip_nulls(jsonb_build_object('value', value, 'min', min_value, 'max', max_value))), '{}'::jsonb) from public.app_config $$;

create function public.get_config_envelope() returns jsonb language sql stable security definer set search_path = ''
as $$ select coalesce(jsonb_object_agg(name, jsonb_strip_nulls(jsonb_build_object('kind', kind, 'min', min_value, 'max', max_value, 'allowed', allowed))), '{}'::jsonb) from public.config_envelope $$;

-- 給其他 RPC 在交易內讀取單一設定(之後各票使用)。
create function public.cfg_int(p_name text) returns bigint language plpgsql stable security definer set search_path = '' as $$
declare r bigint;
begin
  select (value #>> '{}')::bigint into r from public.app_config where name = p_name;
  if r is null then raise exception 'config_invalid: % is not set', p_name; end if;
  return r;
end $$;

create function public.cfg_json(p_name text) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  select value into r from public.app_config where name = p_name;
  if r is null then raise exception 'config_invalid: % is not set', p_name; end if;
  return r;
end $$;

revoke all on function public.config_check_item(text, jsonb, bigint, bigint) from public, anon, authenticated;
revoke all on function public.app_config_guard() from public, anon, authenticated;
revoke all on function public.config_check_pairs() from public, anon, authenticated;
revoke all on function public.sync_config(jsonb) from public, anon, authenticated;
revoke all on function public.get_config() from public, anon, authenticated;
revoke all on function public.get_config_full() from public, anon, authenticated;
revoke all on function public.get_config_envelope() from public, anon, authenticated;
revoke all on function public.cfg_int(text) from public, anon, authenticated;
revoke all on function public.cfg_json(text) from public, anon, authenticated;
grant execute on function public.sync_config(jsonb) to service_role;
grant execute on function public.get_config() to service_role;
grant execute on function public.get_config_full() to service_role;
grant execute on function public.get_config_envelope() to service_role;
grant execute on function public.cfg_int(text) to service_role;
grant execute on function public.cfg_json(text) to service_role;

notify pgrst, 'reload schema';
