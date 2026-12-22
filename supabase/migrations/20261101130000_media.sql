-- 第 19 張:圖片附檔(SPEC §5、§6、§12)。
-- - puzzle_media:獨立的媒體表(kind 用文字加 CHECK,預留 audio 與 video)。只有 CI 經 import_content 寫入;對外全拒絕;建立後不可變(只有 uploaded_at 可以從空值設為時間)。
-- - 同一個來源檔案(source_sha256)只儲存一份、只發佈一個路徑:版本因為別的欄位改變而新增時,重用既有的儲存與發佈路徑。
-- - 路徑是 CI 產生的隨機 128 位元(各自獨立:知道其中一個推不出另一個);資料庫只檢查格式。
-- - 房間狀態與關卡回顧只回傳「目前這一關」與「已解開關卡」的圖片路徑(AC-CONTENT-08)。
-- - Storage bucket(私有、只允許三種 mime、bucket 層大小上限):只有 CI 的 secret key 能寫;沒有任何匿名政策。
--   本機測試堆疊沒有 Storage,以替身的 storage.buckets 表驗證(scripts/test-stubs.sql);沒有 storage schema 時略過。

create table public.puzzle_media (
  id uuid primary key default gen_random_uuid(),
  puzzle_version_id uuid not null references public.puzzle_versions (id),
  sort_order integer not null check (sort_order between 1 and 4),
  kind text not null check (kind in ('image', 'audio', 'video')),
  mime text not null check (mime ~ '^[a-z]+/[a-z0-9.+-]+$'),
  bytes integer not null check (bytes > 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  width integer check (width is null or width > 0),
  height integer check (height is null or height > 0),
  duration_ms integer check (duration_ms is null or duration_ms > 0),
  alt_text text not null default '' check (length(alt_text) <= 200 and (kind <> 'image' or btrim(alt_text) <> '')),
  transcript text check (transcript is null or length(transcript) <= 20000),
  storage_path text not null check (storage_path ~ '^[a-z]+/[0-9a-f]{32}\.[a-z0-9]+$'),
  publish_path text not null check (publish_path ~ '^/media/[0-9a-f]{32}\.[a-z0-9]+$'),
  uploaded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (puzzle_version_id, sort_order)
);
create index puzzle_media_source_idx on public.puzzle_media (source_sha256);
create index puzzle_media_storage_idx on public.puzzle_media (storage_path);
create index puzzle_media_publish_idx on public.puzzle_media (publish_path);

alter table public.puzzle_media enable row level security;
revoke all on table public.puzzle_media from public, anon, authenticated, service_role;

create function public.puzzle_media_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'puzzle media rows are immutable'; end if;
  -- 只允許 uploaded_at 從空值變成時間;其他欄位一個字都不能動。
  if old.uploaded_at is not null or new.uploaded_at is null
     or (to_jsonb(new) - 'uploaded_at') is distinct from (to_jsonb(old) - 'uploaded_at') then
    raise exception 'puzzle media rows are immutable';
  end if;
  return new;
end $$;
create trigger puzzle_media_immutable before update or delete on public.puzzle_media
  for each row execute function public.puzzle_media_guard();

-- 單一項目的檢查(import_content 內部使用):設定的白名單與上限在這裡讀取,不寫死。
create function public.media_validate(p_item jsonb, p_pid text, p_idx int) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  at text := format('puzzle %s media item %s', p_pid, p_idx);
  k text; v_mime text; v_ext text; v_w bigint; v_h bigint; v_bytes bigint; v_alt text;
begin
  if jsonb_typeof(p_item) is distinct from 'object' then raise exception 'content_invalid: % must be an object', at; end if;
  for k in select jsonb_object_keys(p_item) loop
    if k not in ('kind', 'source_sha256', 'sha256', 'mime', 'bytes', 'width', 'height', 'alt', 'storage_path', 'publish_path') then
      raise exception 'content_invalid: % has unknown field %', at, k;
    end if;
  end loop;
  if jsonb_typeof(p_item -> 'kind') is distinct from 'string' or (p_item ->> 'kind') is distinct from 'image'
     or not coalesce(public.cfg_json('media_allowed_kinds') ? (p_item ->> 'kind'), false) then
    raise exception 'content_invalid: % kind must be image (audio and video are reserved, not enabled)', at;
  end if;
  v_mime := p_item ->> 'mime';
  if jsonb_typeof(p_item -> 'mime') is distinct from 'string' or not coalesce(public.cfg_json('media_allowed_mimes') ? v_mime, false) then
    raise exception 'content_invalid: % mime % is not allowed', at, coalesce(v_mime, '(missing)');
  end if;
  v_ext := case v_mime when 'image/png' then 'png' when 'image/jpeg' then 'jpg' when 'image/webp' then 'webp' else null end;
  if v_ext is null then raise exception 'content_invalid: % mime % has no supported extension', at, v_mime; end if;
  if jsonb_typeof(p_item -> 'bytes') is distinct from 'number' or coalesce((p_item ->> 'bytes') !~ '^[0-9]{1,9}$', true) then
    raise exception 'content_invalid: % bytes must be a positive integer', at;
  end if;
  v_bytes := (p_item ->> 'bytes')::bigint;
  if v_bytes < 1 or v_bytes > public.cfg_int('media_max_bytes_image') then
    raise exception 'content_invalid: % bytes % is outside 1 to % (media_max_bytes_image)', at, v_bytes, public.cfg_int('media_max_bytes_image');
  end if;
  if jsonb_typeof(p_item -> 'width') is distinct from 'number' or coalesce((p_item ->> 'width') !~ '^[0-9]{1,6}$', true)
     or jsonb_typeof(p_item -> 'height') is distinct from 'number' or coalesce((p_item ->> 'height') !~ '^[0-9]{1,6}$', true) then
    raise exception 'content_invalid: % width and height must be positive integers', at;
  end if;
  v_w := (p_item ->> 'width')::bigint; v_h := (p_item ->> 'height')::bigint;
  if v_w < 1 or v_h < 1 or greatest(v_w, v_h) > public.cfg_int('media_max_dimension_image') then
    raise exception 'content_invalid: % width/height %x% exceeds the dimension limit % (media_max_dimension_image)', at, v_w, v_h, public.cfg_int('media_max_dimension_image');
  end if;
  v_alt := p_item ->> 'alt';
  if jsonb_typeof(p_item -> 'alt') is distinct from 'string' or btrim(v_alt) = '' or length(v_alt) > 200 then
    raise exception 'content_invalid: % alt (alternative text) is required, 1 to 200 characters', at;
  end if;
  if jsonb_typeof(p_item -> 'sha256') is distinct from 'string' or coalesce((p_item ->> 'sha256') !~ '^[0-9a-f]{64}$', true) then
    raise exception 'content_invalid: % sha256 must be 64 lowercase hex characters', at;
  end if;
  if jsonb_typeof(p_item -> 'source_sha256') is distinct from 'string' or coalesce((p_item ->> 'source_sha256') !~ '^[0-9a-f]{64}$', true) then
    raise exception 'content_invalid: % source_sha256 must be 64 lowercase hex characters', at;
  end if;
  if jsonb_typeof(p_item -> 'storage_path') is distinct from 'string' or coalesce((p_item ->> 'storage_path') !~ ('^images/[0-9a-f]{32}\.' || v_ext || '$'), true) then
    raise exception 'content_invalid: % storage_path must be images/<32 random hex>.% matching the mime', at, v_ext;
  end if;
  if jsonb_typeof(p_item -> 'publish_path') is distinct from 'string' or coalesce((p_item ->> 'publish_path') !~ ('^/media/[0-9a-f]{32}\.' || v_ext || '$'), true) then
    raise exception 'content_invalid: % publish_path must be /media/<32 random hex>.% matching the mime', at, v_ext;
  end if;
end $$;

-- 為一個新版本建立媒體列。同一個來源檔案已存在就重用它的儲存路徑、發佈路徑、處理結果與上傳狀態。回傳建立的列數。
create function public.media_attach(p_version uuid, p_items jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_item jsonb; v_idx int := 0; e public.puzzle_media; n int := 0;
begin
  if p_items is null then return 0; end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    v_idx := v_idx + 1;
    select * into e from public.puzzle_media
      where source_sha256 = v_item ->> 'source_sha256' and kind = v_item ->> 'kind'
      order by created_at, id limit 1;
    if found then
      insert into public.puzzle_media (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path, uploaded_at)
        values (p_version, v_idx, e.kind, e.mime, e.bytes, e.sha256, e.source_sha256, e.width, e.height, btrim(v_item ->> 'alt'), e.storage_path, e.publish_path, e.uploaded_at);
    else
      insert into public.puzzle_media (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path)
        values (p_version, v_idx, v_item ->> 'kind', v_item ->> 'mime', (v_item ->> 'bytes')::int, v_item ->> 'sha256', v_item ->> 'source_sha256',
                (v_item ->> 'width')::int, (v_item ->> 'height')::int, btrim(v_item ->> 'alt'), v_item ->> 'storage_path', v_item ->> 'publish_path');
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;

-- 一個題目版本的媒體(給玩家看的形狀:不含雜湊與儲存路徑)。
create function public.puzzle_media_json(p_version uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', m.kind, 'path', m.publish_path, 'alt', m.alt_text, 'width', m.width, 'height', m.height) order by m.sort_order), '[]'::jsonb)
  from public.puzzle_media m where m.puzzle_version_id = p_version
$$;

-- 待上傳的物件(同一個儲存路徑只列一次):CI 匯入後依這份清單上傳,成功後標記。重跑安全。
create function public.list_pending_media() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x order by x.storage_path), '[]'::jsonb) from (
    select distinct on (m.storage_path) m.storage_path, m.mime, m.sha256, m.source_sha256, m.bytes
    from public.puzzle_media m where m.uploaded_at is null order by m.storage_path, m.created_at
  ) x
$$;

create function public.mark_media_uploaded(p_storage_paths text[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare p text; n int;
begin
  if p_storage_paths is null then raise exception 'content_invalid: storage paths required'; end if;
  foreach p in array p_storage_paths loop
    if p !~ '^images/[0-9a-f]{32}\.[a-z0-9]+$' then raise exception 'content_invalid: bad storage path'; end if;
  end loop;
  update public.puzzle_media set uploaded_at = clock_timestamp() where storage_path = any (p_storage_paths) and uploaded_at is null;
  get diagnostics n = row_count;
  return n;
end $$;

-- 所有要發佈成靜態資產的檔案(每個發佈路徑一列;包含已被新版本取代的舊圖,進行中的房間還要用)。
create function public.list_media_assets() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x order by x.publish_path), '[]'::jsonb) from (
    select distinct on (m.publish_path) m.publish_path, m.storage_path, m.sha256, m.mime, m.bytes, (m.uploaded_at is not null) as uploaded
    from public.puzzle_media m order by m.publish_path, m.created_at
  ) x
$$;

revoke all on function public.media_validate(jsonb, text, int) from public, anon, authenticated;
revoke all on function public.media_attach(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.puzzle_media_json(uuid) from public, anon, authenticated;
revoke all on function public.list_pending_media() from public, anon, authenticated;
revoke all on function public.mark_media_uploaded(text[]) from public, anon, authenticated;
revoke all on function public.list_media_assets() from public, anon, authenticated;
grant execute on function public.list_pending_media() to service_role;
grant execute on function public.mark_media_uploaded(text[]) to service_role;
grant execute on function public.list_media_assets() to service_role;

-- Storage bucket(正本):私有,bucket 層限制 mime 與大小。沒有為 storage.objects 建立任何政策,所以匿名與已登入使用者都不能讀、寫或列出。
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      values ('puzzle-media', 'puzzle-media', false, 2097152, array['image/png', 'image/jpeg', 'image/webp'])
    on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
  end if;
end $$;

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
  v_media jsonb; v_media_in jsonb; v_item jsonb; v_idx int; v_media_created int := 0; v_seen_src text[];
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
        if k not in ('id', 'question', 'answer', 'serial', 'media') then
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

      -- 附檔(第 19 張):資料庫再檢查一次 CI 的處理結果;版本雜湊含媒體的「來源雜湊、替代文字、排序」。
      v_media := '[]'::jsonb;
      v_media_in := null;
      if puz ? 'media' then
        v_media_in := puz -> 'media';
        if jsonb_typeof(v_media_in) <> 'array' or jsonb_array_length(v_media_in) < 1 or jsonb_array_length(v_media_in) > 4 then
          raise exception 'content_invalid: puzzle % media must be a list of 1 to 4 items', v_pid;
        end if;
        v_seen_src := '{}';
        v_idx := 0;
        for v_item in select value from jsonb_array_elements(v_media_in) loop
          v_idx := v_idx + 1;
          perform public.media_validate(v_item, v_pid, v_idx);
          if (v_item ->> 'source_sha256') = any (v_seen_src) then
            raise exception 'content_invalid: puzzle % media item % duplicates an earlier item (same source file)', v_pid, v_idx;
          end if;
          v_seen_src := v_seen_src || (v_item ->> 'source_sha256');
          v_media := v_media || jsonb_build_array(jsonb_build_object(
            'kind', v_item ->> 'kind', 'source_sha256', v_item ->> 'source_sha256', 'alt', btrim(v_item ->> 'alt'), 'sort', v_idx));
        end loop;
      end if;

      select p.theme_id, p.archived, p.current_version_id into v_owner, v_was_archived, v_current
        from public.puzzles p where p.puzzle_id = v_pid;
      if v_owner is not null and v_owner <> v_theme_id then
        raise exception 'content_invalid: puzzle % already belongs to theme %', v_pid, v_owner;
      end if;

      -- 沒有附檔的題目,雜湊輸入與第 18 張以前完全相同(不會讓既有題目因為這張票長出新版本)。
      v_hash := encode(sha256(convert_to(
        (case when v_media = '[]'::jsonb
           then jsonb_build_object('question', v_question, 'answer', v_answer, 'serial', v_serial)
           else jsonb_build_object('question', v_question, 'answer', v_answer, 'serial', v_serial, 'media', v_media) end)::text, 'utf8')), 'hex');

      if v_owner is null then
        insert into public.puzzles (puzzle_id, theme_id) values (v_pid, v_theme_id);
        insert into public.puzzle_versions (puzzle_id, content_hash, question, answer, serial)
          values (v_pid, v_hash, v_question, v_answer, v_serial) returning id into v_version;
        v_media_created := v_media_created + public.media_attach(v_version, v_media_in);
        created := created + 1;
      else
        select v.id into v_version from public.puzzle_versions v where v.puzzle_id = v_pid and v.content_hash = v_hash;
        if v_version is null then
          -- 內容或 serial 有變動:新版本(舊版本一字不動;觸發器把目前版本指過去)。
          insert into public.puzzle_versions (puzzle_id, content_hash, question, answer, serial)
            values (v_pid, v_hash, v_question, v_answer, v_serial) returning id into v_version;
          v_media_created := v_media_created + public.media_attach(v_version, v_media_in);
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
                            'puzzles_archived', archived_n, 'puzzles_unarchived', unarchived_n,
                            'media_created', v_media_created);
end $$;

create or replace function public.get_room_state(p_room_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r public.rooms;
  t public.themes;
  total int;
  q text;
  m jsonb := '[]'::jsonb;
begin
  select * into r from public.rooms where room_code = p_room_code;
  if not found then raise exception 'app_error:ROOM_NOT_FOUND'; end if;
  select * into t from public.themes where theme_id = r.theme_id;
  total := cardinality(r.puzzle_version_ids);
  if r.progress <= total then
    select v.question into q from public.puzzle_versions v where v.id = r.puzzle_version_ids[r.progress];
    -- 圖片只在「抵達」這一關時才回傳(目前這一關);之後的關卡一律不回傳,所以圖片網址無法被事先取得。
    m := public.puzzle_media_json(r.puzzle_version_ids[r.progress]);
  end if;
  -- 絕不回傳答案。進度超過題目總數就是破關狀態,沒有目前題目。
  return jsonb_build_object(
    'room_code', r.room_code,
    'theme', jsonb_build_object('theme_id', t.theme_id, 'name', t.name),
    'status', case when r.progress > total then 'solved' else 'active' end,
    'progress', r.progress,
    'total', total,
    'question', q,
    'media', m,
    'last_seq', r.last_seq,
    -- 已解關卡:1 到 P−1(未解任何關為空;破關後為全部)
    'solved_stages', coalesce((select jsonb_agg(g order by g) from generate_series(1, least(r.progress - 1, total)) g), '[]'::jsonb)
  );
end $$;

create or replace function public.get_stage_review(p_session_hash text, p_room_code text, p_stage integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  cap constant int := 500;
  r public.rooms;
  v_total int;
  v_start bigint;
  v_solved bigint;
  v_question text;
  v_media jsonb;
  v_events jsonb;
  v_count int;
begin
  if p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_room_code is null or p_room_code !~ '^[A-HJ-NP-Z2-9]{8,12}$' then
    raise exception 'app_error:INVALID_INPUT';
  end if;
  -- 先驗身分:無效或不屬於這個房間的 session 一律 INVALID_TOKEN(不洩漏任何房間資料)
  perform 1 from public.sessions where session_hash = p_session_hash and room_code = p_room_code
    and public.session_is_live(created_at, last_seen_at);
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
  v_media := public.puzzle_media_json(r.puzzle_version_ids[p_stage]); -- 已解開的關卡(上面已檢查 p_stage < progress)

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
  return jsonb_build_object('stage', p_stage, 'question', v_question, 'media', v_media, 'events', v_events, 'truncated', v_count > cap);
end $$;

notify pgrst, 'reload schema';
