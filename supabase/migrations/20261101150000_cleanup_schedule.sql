-- 清除排程(第 22 張,D50):每小時整點執行 public.cleanup_expired()(不帶參數,使用資料庫時間;單次預算 20 秒,耗盡下次續跑)。
-- pg_cron 只在 Supabase 雲端可用(P2 已實測);本機 apt 安裝的 Postgres 沒有它,所以這份遷移必須防呆:
--   有 pg_cron 才建立擴充並排程;沒有就安全略過(只印 notice)。
-- 同名排程會被覆蓋(cron.schedule 的行為),所以重跑遷移不會產生重複的排程。
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    perform cron.schedule('escape-room-cleanup', '0 * * * *', 'select public.cleanup_expired()');
  else
    raise notice 'pg_cron is not available: the cleanup schedule was not created';
  end if;
end $$;
