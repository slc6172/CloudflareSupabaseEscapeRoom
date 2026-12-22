-- 權限的補強(第 25 張,攻擊者視角稽核的發現):函式、序列的遺漏,以及讓未來的物件預設就是關的。
-- 問題:遷移 0 的 `alter default privileges in schema public revoke execute on functions from public` 無效。
-- PostgreSQL 的「限定 schema」的預設權限只能撤銷 schema 層級的預設授權;內建的全域預設(函式預設授權 EXECUTE 給 PUBLIC)撤不掉。
-- 結果:沒有逐一撤銷的函式(例如觸發器函式 puzzle_media_guard)對 PUBLIC 可執行,也就是 anon 可以執行。
-- 修正:(1) 全域預設撤銷 PUBLIC 的 EXECUTE(之後 postgres 建立的函式不再預設開放);
--       (2) 一次撤銷 public schema 現有所有函式(不含擴充套件的成員)對 PUBLIC、anon、authenticated 的 EXECUTE。service_role 與擁有者不受影響。
-- 之後新增的函式若忘了撤銷:(1) 讓它預設就是關的,test/s1/attack-data-plane.test.ts 的目錄掃描也會逮到。
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;
-- 另外兩種物件的預設授權也關掉(Supabase 預設會把 public 的新資料表、序列自動授權給 anon、authenticated):
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;

do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as fn from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.fn);
  end loop;
end $$;

-- 序列:資料表早就逐一撤銷了,序列(例如 security_events 的識別欄位序列)卻留著 anon、authenticated 的權限。
do $$
declare r record;
begin
  for r in select c.oid::regclass as sq from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' loop
    execute format('revoke all on sequence %s from public, anon, authenticated', r.sq);
  end loop;
end $$;
