-- sequential 模式、題目版本不可變與封存(第 18 張,SPEC §3、§4、§5)。
-- - puzzles.current_version_id:題目「目前」的版本。新版本寫入時由觸發器自動指過去;
--   改回舊內容(A→B→A)時由匯入重新指回舊版本(版本表仍然不可改不可刪)。
-- - import_content:sequential 必須每題有 serial(正整數、題庫內唯一、題數不超過 max_sequential_puzzles)、
--   不可有 pick;內容或 serial 有變動 → 新版本;相同內容 → 不產生新版本;
--   匯入包裡拿掉的題目 = 封存(同一題庫內),又加回來 = 解除封存。整個匯入仍是單一交易。
-- - create_room:兩種模式都快照「有序的題目版本 ID 陣列」(只取目前版本、不含封存題);
--   random 為隨機抽 pick 題,sequential 依 serial 由小到大全部出完。

alter table public.puzzles add column current_version_id uuid references public.puzzle_versions (id);

update public.puzzles p set current_version_id = (
  select pv.id from public.puzzle_versions pv where pv.puzzle_id = p.puzzle_id
  order by pv.created_at desc, pv.id limit 1);

-- 新增版本時,該題的目前版本自動指向它。
create function public.puzzle_versions_set_current() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.puzzles set current_version_id = new.id where puzzle_id = new.puzzle_id;
  return new;
end $$;

create trigger puzzle_versions_set_current after insert on public.puzzle_versions
  for each row execute function public.puzzle_versions_set_current();

revoke all on function public.puzzle_versions_set_current() from public, anon, authenticated;

create or replace function public.import_content(p_packs jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  pack jsonb; theme jsonb; puz jsonb;
  v_theme_id text; v_pid text; v_mode text; v_pick bigint;
  v_pick_min bigint; v_pick_max bigint; v_max_seq bigint;
  v_question text; v_answer text; v_serial int; v_hash text; v_owner text;
  v_version uuid; v_current uuid; v_was_archived boolean;
  seen_themes text[] := '{}'; seen_puzzles text[] := '{}';
  pack_pids text[]; pack_serials int[];
  created int := 0; unchanged int := 0; themes_changed int := 0; n_themes int := 0;
  versions_created int := 0; reverted int := 0; archived_n int := 0; unarchived_n int := 0;
  n_archived int;
  k text;
begin
  if p_packs is null or jsonb_typeof(p_packs) <> 'array' or jsonb_array_length(p_packs) = 0 then
    raise exception 'content_invalid: payload must be a non-empty array of packs';
  end if;
  v_pick_min := public.cfg_int('puzzle_pick_min');
  v_pick_max := public.cfg_int('puzzle_pick_max');
  v_max_seq := public.cfg_int('max_sequential_puzzles');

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
    if v_mode is distinct from 'random' and v_mode is distinct from 'sequential' then
      raise exception 'content_invalid: theme % mode must be random or sequential', v_theme_id;
    end if;
    v_pick := null;
    if v_mode = 'random' then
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
    else
      if theme ? 'pick' and jsonb_typeof(theme -> 'pick') <> 'null' then
        raise exception 'content_invalid: theme % is sequential and must not have a pick', v_theme_id;
      end if;
      if jsonb_array_length(pack -> 'puzzles') = 0 then
        raise exception 'content_invalid: theme % needs at least one puzzle', v_theme_id;
      end if;
      if jsonb_array_length(pack -> 'puzzles') > v_max_seq then
        raise exception 'content_invalid: theme % has % puzzles, above max_sequential_puzzles %', v_theme_id, jsonb_array_length(pack -> 'puzzles'), v_max_seq;
      end if;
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

    pack_pids := '{}';
    pack_serials := '{}';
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
      pack_pids := pack_pids || v_pid;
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
        if jsonb_typeof(puz -> 'serial') <> 'number' or (puz ->> 'serial') !~ '^[0-9]{1,10}$'
           or (puz ->> 'serial')::bigint < 1 or (puz ->> 'serial')::bigint > 2147483647 then
          raise exception 'content_invalid: puzzle % serial must be a positive integer (1 to 2147483647)', v_pid;
        end if;
        v_serial := (puz ->> 'serial')::int;
      elsif v_mode = 'sequential' then
        raise exception 'content_invalid: puzzle % needs a serial (sequential theme %)', v_pid, v_theme_id;
      end if;
      if v_mode = 'sequential' then
        if v_serial = any (pack_serials) then
          raise exception 'content_invalid: theme % has a duplicate serial % (puzzle %)', v_theme_id, v_serial, v_pid;
        end if;
        pack_serials := pack_serials || v_serial;
      end if;

      select p.theme_id, p.archived, p.current_version_id into v_owner, v_was_archived, v_current
        from public.puzzles p where p.puzzle_id = v_pid;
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
      else
        select v.id into v_version from public.puzzle_versions v where v.puzzle_id = v_pid and v.content_hash = v_hash;
        if v_version is null then
          -- 內容或 serial 有變動:新版本(舊版本一字不動;觸發器把目前版本指過去)。
          insert into public.puzzle_versions (puzzle_id, content_hash, question, answer, serial)
            values (v_pid, v_hash, v_question, v_answer, v_serial);
          versions_created := versions_created + 1;
        elsif v_version is distinct from v_current then
          -- 改回以前出現過的內容:重用舊版本,目前版本指回去。
          update public.puzzles set current_version_id = v_version where puzzle_id = v_pid;
          reverted := reverted + 1;
        else
          unchanged := unchanged + 1;
        end if;
        if v_was_archived then
          update public.puzzles set archived = false where puzzle_id = v_pid;
          unarchived_n := unarchived_n + 1;
        end if;
      end if;
    end loop;

    -- 這個題庫裡、不在這份匯入包的題目 = 下架(封存,不刪除)。
    update public.puzzles set archived = true
      where theme_id = v_theme_id and not archived and puzzle_id <> all (pack_pids);
    get diagnostics n_archived = row_count;
    archived_n := archived_n + n_archived;
  end loop;

  return jsonb_build_object('themes', n_themes, 'themes_changed', themes_changed,
                            'puzzles_created', created, 'puzzles_unchanged', unchanged,
                            'versions_created', versions_created, 'puzzles_reverted', reverted,
                            'puzzles_archived', archived_n, 'puzzles_unarchived', unarchived_n);
end $$;

-- 題庫清單:只算「未封存且有目前版本」的題目。
create or replace function public.list_themes() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(
    case when t.mode = 'random'
      then jsonb_build_object('theme_id', t.theme_id, 'name', t.name, 'description', t.description, 'mode', t.mode, 'pick', t.pick)
      else jsonb_build_object('theme_id', t.theme_id, 'name', t.name, 'description', t.description, 'mode', t.mode, 'count', c.n)
    end order by t.theme_id collate "C"), '[]'::jsonb)
  from public.themes t
  cross join lateral (
    select count(*) as n from public.puzzles p
    where p.theme_id = t.theme_id and not p.archived and p.current_version_id is not null
  ) c
  where not t.archived and c.n >= 1 and (t.mode <> 'random' or c.n >= t.pick)
$$;

create or replace function public.create_room(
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
  if not found then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  select count(*) into available from public.puzzles p
    where p.theme_id = t.theme_id and not p.archived and p.current_version_id is not null;
  if available < 1 or (t.mode = 'random' and available < t.pick) then
    raise exception 'app_error:INVALID_INPUT';
  end if;

  if t.mode = 'random' then
    -- 以密碼學安全亂數為排序鍵抽出 pick 個不重複的題目(取各題的目前版本);抽出順序即遊玩順序。
    ids := array(
      select p.current_version_id
      from public.puzzles p
      where p.theme_id = t.theme_id and not p.archived and p.current_version_id is not null
      order by gen_random_uuid()
      limit t.pick
    );
  else
    -- sequential:全部未封存的題目,依 serial 由小到大(serial 是匯入時就保證存在且唯一的)。
    if exists (
      select 1 from public.puzzles p join public.puzzle_versions v on v.id = p.current_version_id
      where p.theme_id = t.theme_id and not p.archived and v.serial is null
    ) then
      raise exception 'content_inconsistent: sequential theme % has a puzzle without serial', t.theme_id;
    end if;
    ids := array(
      select v.id
      from public.puzzles p join public.puzzle_versions v on v.id = p.current_version_id
      where p.theme_id = t.theme_id and not p.archived
      order by v.serial, v.puzzle_id
    );
  end if;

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

notify pgrst, 'reload schema';
