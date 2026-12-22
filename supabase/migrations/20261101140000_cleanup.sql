-- 清除作業(第 22 張,SPEC §9)。資料庫內執行;RPC 只授權給 service_role。
-- 清除的對象:過期房間(連同玩家、工作階段、聊天事件)、過期的安全事件、無引用且超過保留期的舊題目版本與它們的媒體列。
-- Storage 裡的實體物件不在資料庫內刪除(D44):媒體列刪除後,「再沒有任何媒體列引用」的儲存路徑寫進 media_delete_queue,
--   由 CI 部署時用 secret key 刪除(不用 pg_net,不把 secret key 放進資料庫)。

-- 新設定:舊題目版本的保留天數(D45)。信封在這裡加入(第 22 張的遷移尚未部署,所以直接放在本檔)。
insert into public.config_envelope (name, kind, min_value, max_value, allowed)
  values ('puzzle_version_retention_days', 'int', 7, 180, null);

-- 待刪除的 Storage 物件。只有清除函式與(切片 5 的)CI 用的 RPC 會碰它;不對任何角色授權。
create table public.media_delete_queue (
  storage_path text primary key check (storage_path ~ '^[a-z]+/[0-9a-f]{32}\.[a-z0-9]+$'),
  queued_at timestamptz not null default clock_timestamp()
);
create index media_delete_queue_queued_idx on public.media_delete_queue (queued_at);
alter table public.media_delete_queue enable row level security;
revoke all on table public.media_delete_queue from public, anon, authenticated, service_role;

-- 這個版本現在可以被清除嗎?(D46)只有「清除函式在交易內設了旗標」且「沒有任何房間或題目引用它」才成立。
-- 旗標用交易級設定(set_config 第三個參數為 true):交易結束就消失,不會殘留在連線上。
create function public.cleanup_version_deletable(p_version uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(current_setting('app.cleanup', true), '') = 'on'
    and not exists (select 1 from public.rooms r where p_version = any (r.puzzle_version_ids))
    and not exists (select 1 from public.puzzles p where p.current_version_id = p_version)
$$;
revoke all on function public.cleanup_version_deletable(uuid) from public, anon, authenticated;

-- 題目版本與媒體列平常不可變、不可刪;只有 DELETE 且 cleanup_version_deletable 成立時放行(其他欄位仍不可更新)。
create or replace function public.puzzle_versions_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' and public.cleanup_version_deletable(old.id) then return old; end if;
  raise exception 'puzzle versions are immutable';
end $$;

create or replace function public.puzzle_media_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    if public.cleanup_version_deletable(old.puzzle_version_id) then return old; end if;
    raise exception 'puzzle media rows are immutable';
  end if;
  -- 只允許 uploaded_at 從空值變成時間;其他欄位一個字都不能動。
  if old.uploaded_at is not null or new.uploaded_at is null
     or (to_jsonb(new) - 'uploaded_at') is distinct from (to_jsonb(old) - 'uploaded_at') then
    raise exception 'puzzle media rows are immutable';
  end if;
  return new;
end $$;

-- p_now 只供測試帶入時間(與 post_chat 相同做法);排程呼叫時為 null,使用資料庫時間。
-- p_budget_ms:單次時間預算(預設 20 秒,D50)。每批處理前檢查,耗盡就停下並回報 complete = false,
--   下次續跑;每一批在同一個交易內完成,所以不會留下一半的房間或版本。
-- p_batch:每批房間數或版本數。
-- 回傳 {complete, rooms_deleted, versions_deleted, media_deleted, media_queued, security_events_purged}。
create function public.cleanup_expired(
  p_now timestamptz default null, p_budget_ms int default 20000, p_batch int default 200
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_start timestamptz := clock_timestamp();
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_codes text[];
  v_deleted int := 0;
  v_versions uuid[];
  v_paths text[];
  v_retention int := public.cfg_int('puzzle_version_retention_days')::int;
  v_versions_deleted int := 0;
  v_media_deleted int := 0;
  v_media_queued int := 0;
  v_n int;
  v_events int;
begin
  loop
    -- 活動時間無效(infinity、-infinity)的房間一律不清除;兩條規則都是「嚴格超過」。
    -- 規則 1:無互動超過 room_cleanup_days 天,不論狀態。
    -- 規則 2:只有建房者一人、沒有任何聊天(系統事件不算),無互動超過 empty_room_cleanup_hours 小時。
    select array_agg(c.room_code) into v_codes from (
      select r.room_code from public.rooms r
      where isfinite(r.last_activity_at)
        and (
          r.last_activity_at < v_now - make_interval(days => public.cfg_int('room_cleanup_days')::int)
          or (
            r.last_activity_at < v_now - make_interval(hours => public.cfg_int('empty_room_cleanup_hours')::int)
            and (select count(*) from public.players p where p.room_code = r.room_code) <= 1
            and not exists (select 1 from public.room_events e where e.room_code = r.room_code and e.kind = 'chat')
          )
        )
      order by r.last_activity_at, r.room_code
      limit greatest(p_batch, 1)
    ) c;

    exit when v_codes is null;                      -- 沒有待清除的房間:完成

    if clock_timestamp() - v_start >= make_interval(secs => greatest(p_budget_ms, 0) / 1000.0) then
      return jsonb_build_object('complete', false, 'rooms_deleted', v_deleted, 'versions_deleted', 0, 'media_deleted', 0, 'media_queued', 0, 'security_events_purged', 0);   -- 預算耗盡:不動資料,留待下次
    end if;

    -- 子資料先刪,最後刪房間。
    delete from public.room_events where room_code = any (v_codes);
    delete from public.sessions where room_code = any (v_codes);
    delete from public.players where room_code = any (v_codes);
    delete from public.rooms where room_code = any (v_codes);
    v_deleted := v_deleted + cardinality(v_codes);
  end loop;

  -- 舊題目版本與媒體(AC-CLEAN-08)。放在房間之後:剛被刪掉的房間引用的版本,同一次就可以回收。
  -- 未被引用 = 沒有房間含它、不是題目的目前版本;且建立時間嚴格超過保留期(時間無效的版本不動)。
  loop
    select array_agg(c.id) into v_versions from (
      select v.id from public.puzzle_versions v
      where isfinite(v.created_at)
        and v.created_at < v_now - make_interval(days => v_retention)
        and not exists (select 1 from public.puzzles p where p.current_version_id = v.id)
        and not exists (select 1 from public.rooms r where v.id = any (r.puzzle_version_ids))
      order by v.created_at, v.id
      limit greatest(p_batch, 1)
    ) c;

    exit when v_versions is null;

    if clock_timestamp() - v_start >= make_interval(secs => greatest(p_budget_ms, 0) / 1000.0) then
      return jsonb_build_object('complete', false, 'rooms_deleted', v_deleted, 'versions_deleted', v_versions_deleted,
        'media_deleted', v_media_deleted, 'media_queued', v_media_queued, 'security_events_purged', 0);
    end if;

    -- 先記下這批媒體用到的儲存路徑,再刪媒體列、刪版本;最後只把「再沒有任何媒體列引用」的路徑放進佇列。
    -- (引用檢查必須在刪除之後的另一個陳述式做:同一個陳述式內看不到自己的刪除。)
    perform set_config('app.cleanup', 'on', true);
    select coalesce(array_agg(distinct m.storage_path), '{}') into v_paths
      from public.puzzle_media m where m.puzzle_version_id = any (v_versions);
    delete from public.puzzle_media where puzzle_version_id = any (v_versions);
    get diagnostics v_n = row_count;
    v_media_deleted := v_media_deleted + v_n;
    delete from public.puzzle_versions where id = any (v_versions);
    perform set_config('app.cleanup', 'off', true);

    insert into public.media_delete_queue (storage_path)
      select p from unnest(v_paths) p
      where not exists (select 1 from public.puzzle_media m where m.storage_path = p)
      on conflict (storage_path) do nothing;
    get diagnostics v_n = row_count;
    v_media_queued := v_media_queued + v_n;
    v_versions_deleted := v_versions_deleted + cardinality(v_versions);
  end loop;

  -- 過期的安全事件(保留天數由 security_events_retention_days 控制)。
  v_events := public.purge_security_events();

  return jsonb_build_object('complete', true, 'rooms_deleted', v_deleted, 'versions_deleted', v_versions_deleted,
    'media_deleted', v_media_deleted, 'media_queued', v_media_queued, 'security_events_purged', v_events);
end $$;

revoke all on function public.cleanup_expired(timestamptz, int, int) from public, anon, authenticated;
grant execute on function public.cleanup_expired(timestamptz, int, int) to service_role;

-- CI 的 Storage 刪除步驟用的兩個 RPC(切片 5;D44、D47、D48、D49)。
-- 流程:CI 在整個部署成功之後,以「本次部署開始時間」呼叫 list_media_delete_queue,用 secret key 刪除 Storage 物件,
--   成功的路徑再呼叫 ack_media_delete 移出佇列;失敗的留著,下次部署重試。

-- 列出「入佇列時間嚴格早於 p_before」且「目前沒有任何媒體列引用」的儲存路徑(D48、D49)。
-- 被重新引用的路徑不列出(CI 不會去刪);它們在 ack_media_delete 時一併移出佇列。
create function public.list_media_delete_queue(p_before timestamptz, p_limit int default 500) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x.storage_path order by x.queued_at, x.storage_path), '[]'::jsonb) from (
    select q.storage_path, q.queued_at from public.media_delete_queue q
    where q.queued_at < p_before
      and not exists (select 1 from public.puzzle_media m where m.storage_path = q.storage_path)
    order by q.queued_at, q.storage_path
    limit greatest(coalesce(p_limit, 500), 1)
  ) x
$$;

-- 把已刪除的路徑移出佇列,並順便移出已被重新引用的過時項目;回傳移出的筆數。路徑格式不符就整批拒絕。
create function public.ack_media_delete(p_storage_paths text[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare p text; n int;
begin
  if p_storage_paths is null then raise exception 'content_invalid: storage paths required'; end if;
  foreach p in array p_storage_paths loop
    if p is null or p !~ '^[a-z]+/[0-9a-f]{32}\.[a-z0-9]+$' then raise exception 'content_invalid: bad storage path'; end if;
  end loop;
  delete from public.media_delete_queue q
    where q.storage_path = any (p_storage_paths)
       or exists (select 1 from public.puzzle_media m where m.storage_path = q.storage_path);
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.list_media_delete_queue(timestamptz, int) from public, anon, authenticated;
revoke all on function public.ack_media_delete(text[]) from public, anon, authenticated;
grant execute on function public.list_media_delete_queue(timestamptz, int) to service_role;
grant execute on function public.ack_media_delete(text[]) to service_role;

notify pgrst, 'reload schema';
