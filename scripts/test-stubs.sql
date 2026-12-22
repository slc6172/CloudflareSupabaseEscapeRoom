-- 本機測試堆疊專用:替身的 `auth` 與 `realtime` 結構,讓第 17 張的遷移與測試能在沒有 Supabase Realtime 的本機資料庫上執行。
-- 雲端專案已內建這些,**不要在雲端執行**。這裡只重現「資料庫端」的行為:
--   realtime.send 把訊息寫進 realtime.messages(像真的一樣:失敗只發出警告、不讓交易失敗);
--   真正把訊息遞送給 WebSocket 訂閱者的是 Realtime 伺服器,本機沒有(由第 01 張 P1 實測與 staging 驗證涵蓋)。
create schema if not exists auth;
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

create schema if not exists realtime;
create table realtime.messages (
  id uuid primary key default gen_random_uuid(),
  topic text not null,
  extension text not null,
  payload jsonb,
  event text,
  private boolean default false,
  inserted_at timestamp not null default now(),
  updated_at timestamp not null default now()
);
alter table realtime.messages enable row level security;
create function realtime.topic() returns text language sql stable as $$
  select nullif(current_setting('realtime.topic', true), '')
$$;
create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
language plpgsql as $$
begin
  execute format('set local realtime.topic to %L', topic);
  insert into realtime.messages (payload, event, topic, private, extension) values (payload, event, topic, private, 'broadcast');
exception when others then
  raise warning 'ErrorSendingBroadcastMessage: %', sqlerrm;
end $$;

-- Supabase 預設:各角色對 realtime schema 與 messages 表有權限,實際的存取控制靠 RLS 政策(沒有政策 = 全拒絕)。
grant usage on schema realtime to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated, service_role;
grant select, insert, update, delete on table realtime.messages to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;
grant execute on function realtime.topic() to anon, authenticated, service_role;

-- Storage 的替身(第 19 張):只有 buckets 表,讓遷移裡建立 bucket 的敘述能在本機驗證。真正的上傳與下載由 test/s2 的假 Storage 伺服器涵蓋。
create schema if not exists storage;
create table storage.buckets (
  id text primary key,
  name text not null unique,
  public boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- 重現 Supabase 對 public schema 的預設授權:新建的資料表、序列、函式自動授權給 anon、authenticated、service_role。
-- 這是第 25 張補上的:沒有它,本機看不出「某個遷移忘了撤銷權限」,上線才會暴露。
-- 之後每個遷移都必須明確撤銷(攻擊者視角的測試 test/s1/attack-data-plane.test.ts 會逐一檢查)。
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
