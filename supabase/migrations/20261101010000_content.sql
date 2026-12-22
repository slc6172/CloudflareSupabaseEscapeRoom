-- 內容匯入管線(第 09 張,SPEC §4、§5)。
-- 題目與答案只存在這些表;表不對外開放,答案從不離開資料庫(沒有任何 RPC 回傳答案)。

create table public.themes (
  theme_id text primary key
    check (theme_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(theme_id) <= 40),
  name text not null check (btrim(name) <> '' and length(name) <= 40),
  description text not null check (btrim(description) <> '' and length(description) <= 200),
  mode text not null check (mode in ('random', 'sequential')),
  pick integer,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((mode = 'random' and pick is not null and pick >= 1) or (mode = 'sequential' and pick is null))
);

create table public.puzzles (
  puzzle_id text primary key
    check (puzzle_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(puzzle_id) <= 64),
  theme_id text not null references public.themes (theme_id),
  archived boolean not null default false,
  created_at timestamptz not null default now()
);
create index puzzles_theme_idx on public.puzzles (theme_id);

-- 題目版本不可變:內容或 serial 有任何變動就是新的一列(新版本行為在第 18 張)。
create table public.puzzle_versions (
  id uuid primary key default gen_random_uuid(),
  puzzle_id text not null references public.puzzles (puzzle_id),
  content_hash text not null,
  question text not null check (btrim(question) <> '' and length(question) <= 1000),
  answer text not null check (btrim(answer) <> '' and length(answer) <= 100),
  serial integer check (serial is null or serial >= 1),
  created_at timestamptz not null default now(),
  unique (puzzle_id, content_hash)
);

create function public.puzzle_versions_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'puzzle versions are immutable';
end $$;

create trigger puzzle_versions_no_update_delete before update or delete on public.puzzle_versions
  for each row execute function public.puzzle_versions_immutable();

alter table public.themes enable row level security;
alter table public.puzzles enable row level security;
alter table public.puzzle_versions enable row level security;
revoke all on table public.themes, public.puzzles, public.puzzle_versions from public, anon, authenticated, service_role;

-- 匯入:全部成功或全部不變。資料庫再檢查一次(CI 驗證之外的第二道關)。
create function public.import_content(p_packs jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  pack jsonb; theme jsonb; puz jsonb;
  v_theme_id text; v_pid text; v_mode text; v_pick bigint;
  v_pick_min bigint; v_pick_max bigint;
  v_question text; v_answer text; v_serial int; v_hash text; v_owner text;
  seen_themes text[] := '{}'; seen_puzzles text[] := '{}';
  created int := 0; unchanged int := 0; themes_changed int := 0; n_themes int := 0;
  k text;
begin
  if p_packs is null or jsonb_typeof(p_packs) <> 'array' or jsonb_array_length(p_packs) = 0 then
    raise exception 'content_invalid: payload must be a non-empty array of packs';
  end if;
  v_pick_min := public.cfg_int('puzzle_pick_min');
  v_pick_max := public.cfg_int('puzzle_pick_max');

  for pack in select value from jsonb_array_elements(p_packs) loop
    if jsonb_typeof(pack) <> 'object' or jsonb_typeof(pack -> 'theme') <> 'object' or jsonb_typeof(pack -> 'puzzles') <> 'array' then
      raise exception 'content_invalid: each pack needs a theme object and a puzzles array';
    end if;
    theme := pack -> 'theme';
    v_theme_id := theme ->> 'id';
    if jsonb_typeof(theme -> 'id') <> 'string' or v_theme_id !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(v_theme_id) > 40 then
      raise exception 'content_invalid: theme id % is not a valid slug', coalesce(v_theme_id, '(missing)');
    end if;
    if v_theme_id = any (seen_themes) then
      raise exception 'content_invalid: theme % appears more than once', v_theme_id;
    end if;
    seen_themes := seen_themes || v_theme_id;
    if jsonb_typeof(theme -> 'name') <> 'string' or btrim(theme ->> 'name') = '' or length(theme ->> 'name') > 40 then
      raise exception 'content_invalid: theme % name must be 1-40 characters', v_theme_id;
    end if;
    if jsonb_typeof(theme -> 'description') <> 'string' or btrim(theme ->> 'description') = '' or length(theme ->> 'description') > 200 then
      raise exception 'content_invalid: theme % description must be 1-200 characters', v_theme_id;
    end if;
    v_mode := theme ->> 'mode';
    if v_mode = 'sequential' then
      raise exception 'content_invalid: theme % mode sequential is not supported yet', v_theme_id;
    elsif v_mode is distinct from 'random' then
      raise exception 'content_invalid: theme % mode must be random or sequential', v_theme_id;
    end if;
    if jsonb_typeof(theme -> 'pick') <> 'number' or (theme ->> 'pick') !~ '^[0-9]+$' then
      raise exception 'content_invalid: theme % pick must be an integer', v_theme_id;
    end if;
    v_pick := (theme ->> 'pick')::bigint;
    if v_pick < v_pick_min or v_pick > v_pick_max then
      raise exception 'content_invalid: theme % pick % is outside [%, %]', v_theme_id, v_pick, v_pick_min, v_pick_max;
    end if;
    if v_pick > jsonb_array_length(pack -> 'puzzles') then
      raise exception 'content_invalid: theme % pick % exceeds its % puzzles', v_theme_id, v_pick, jsonb_array_length(pack -> 'puzzles');
    end if;
    for k in select jsonb_object_keys(theme) loop
      if k not in ('id', 'name', 'description', 'mode', 'pick') then
        raise exception 'content_invalid: theme % has unknown field %', v_theme_id, k;
      end if;
    end loop;

    insert into public.themes as t (theme_id, name, description, mode, pick)
      values (v_theme_id, theme ->> 'name', theme ->> 'description', v_mode, v_pick::int)
    on conflict (theme_id) do update
      set name = excluded.name, description = excluded.description, mode = excluded.mode, pick = excluded.pick, updated_at = now()
      where (t.name, t.description, t.mode, t.pick) is distinct from (excluded.name, excluded.description, excluded.mode, excluded.pick);
    if found then themes_changed := themes_changed + 1; end if;
    n_themes := n_themes + 1;

    for puz in select value from jsonb_array_elements(pack -> 'puzzles') loop
      if jsonb_typeof(puz) <> 'object' then
        raise exception 'content_invalid: theme % has a puzzle that is not an object', v_theme_id;
      end if;
      v_pid := puz ->> 'id';
      if jsonb_typeof(puz -> 'id') <> 'string' or v_pid !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(v_pid) > 64 then
        raise exception 'content_invalid: puzzle id % is not a valid slug', coalesce(v_pid, '(missing)');
      end if;
      if v_pid = any (seen_puzzles) then
        raise exception 'content_invalid: puzzle % appears more than once', v_pid;
      end if;
      seen_puzzles := seen_puzzles || v_pid;
      for k in select jsonb_object_keys(puz) loop
        if k not in ('id', 'question', 'answer', 'serial') then
          raise exception 'content_invalid: puzzle % has unknown field %', v_pid, k;
        end if;
      end loop;
      if jsonb_typeof(puz -> 'question') <> 'string' or btrim(puz ->> 'question') = '' or length(puz ->> 'question') > 1000 then
        raise exception 'content_invalid: puzzle % question must be 1-1000 characters', v_pid;
      end if;
      if jsonb_typeof(puz -> 'answer') <> 'string' or btrim(puz ->> 'answer') = '' or length(puz ->> 'answer') > 100 then
        raise exception 'content_invalid: puzzle % answer must be a string of 1-100 characters', v_pid;
      end if;
      v_question := puz ->> 'question';
      v_answer := puz ->> 'answer';
      v_serial := null;
      if puz ? 'serial' then
        if jsonb_typeof(puz -> 'serial') <> 'number' or (puz ->> 'serial') !~ '^[0-9]+$' or (puz ->> 'serial')::bigint < 1 then
          raise exception 'content_invalid: puzzle % serial must be a positive integer', v_pid;
        end if;
        v_serial := (puz ->> 'serial')::int;
      end if;

      select p.theme_id into v_owner from public.puzzles p where p.puzzle_id = v_pid;
      if v_owner is not null and v_owner <> v_theme_id then
        raise exception 'content_invalid: puzzle % already belongs to theme %', v_pid, v_owner;
      end if;

      v_hash := encode(sha256(convert_to(
        jsonb_build_object('question', v_question, 'answer', v_answer, 'serial', v_serial)::text, 'utf8')), 'hex');

      if v_owner is null then
        insert into public.puzzles (puzzle_id, theme_id) values (v_pid, v_theme_id);
        insert into public.puzzle_versions (puzzle_id, content_hash, question, answer, serial)
          values (v_pid, v_hash, v_question, v_answer, v_serial);
        created := created + 1;
      elsif exists (select 1 from public.puzzle_versions v where v.puzzle_id = v_pid and v.content_hash = v_hash) then
        unchanged := unchanged + 1;
      else
        raise exception 'content_invalid: puzzle % content changed; creating new versions is not supported yet', v_pid;
      end if;
    end loop;
  end loop;

  return jsonb_build_object('themes', n_themes, 'themes_changed', themes_changed,
                            'puzzles_created', created, 'puzzles_unchanged', unchanged);
end $$;

-- 題庫清單(只含公開欄位)。題數不足的題庫不出現;依 theme_id 穩定排序。
-- random 只公開 pick(不公開題庫總題數);sequential 公開題數。
create function public.list_themes() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(
    case when t.mode = 'random'
      then jsonb_build_object('theme_id', t.theme_id, 'name', t.name, 'description', t.description, 'mode', t.mode, 'pick', t.pick)
      else jsonb_build_object('theme_id', t.theme_id, 'name', t.name, 'description', t.description, 'mode', t.mode, 'count', c.n)
    end order by t.theme_id collate "C"), '[]'::jsonb)
  from public.themes t
  cross join lateral (
    select count(*) as n from public.puzzles p
    where p.theme_id = t.theme_id and not p.archived
      and exists (select 1 from public.puzzle_versions v where v.puzzle_id = p.puzzle_id)
  ) c
  where not t.archived and c.n >= 1 and (t.mode <> 'random' or c.n >= t.pick)
$$;

revoke all on function public.puzzle_versions_immutable() from public, anon, authenticated;
revoke all on function public.import_content(jsonb) from public, anon, authenticated;
revoke all on function public.list_themes() from public, anon, authenticated;
grant execute on function public.import_content(jsonb) to service_role;
grant execute on function public.list_themes() to service_role;

notify pgrst, 'reload schema';
