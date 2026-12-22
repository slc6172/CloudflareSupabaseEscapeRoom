-- 預設拒絕:public 綱要裡新建的函式一律不開放給 public / anon / authenticated,
-- 之後每個 RPC 都要明確授權給 service_role。資料表也沿用「啟用 RLS、不建立任何對 anon / authenticated 的政策」。
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

create function public.health_ping() returns boolean
language sql security definer set search_path = ''
as $$ select true $$;

revoke all on function public.health_ping() from public, anon, authenticated;
grant execute on function public.health_ping() to service_role;
