// 第 27 張:遷移守門(AC-NEW-07「回滾後舊版 Worker 仍與資料庫相容」的靜態部分)。
// 回滾只換 Worker 與 Edge Functions,資料庫不回滾,所以舊版程式要能跑在新版資料庫上:
// prod 第一次發佈之後的遷移只能「加」,不能改壞舊版會用到的東西。已發佈的遷移不可再修改(否則 prod 與 git 悄悄脫節)。
import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
let dir = "", base = "";
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "mig-")); mkdirSync(path.join(dir, "migrations")); base = path.join(dir, "baseline.json"); });
const mig = (name: string, sql: string) => writeFileSync(path.join(dir, "migrations", name), sql);
const run = (...args: string[]) => spawnSync("node", [path.join(ROOT, "scripts/ci/check-migrations.mjs"), "--dir", path.join(dir, "migrations"), "--baseline", base, ...args], { encoding: "utf8", cwd: ROOT });

const V1 = "20270101000000_init.sql", V2 = "20270102000000_next.sql";
const INIT = `create table public.rooms (id int primary key, name text);
create function public.post_chat(p_room int, p_content text) returns int language sql as $$ select 1 $$;`;

describe("檔名與順序(沒有基準也檢查)", () => {
  it("正常 → 0;沒有基準時說明尚未建立", () => {
    mig(V1, INIT);
    const r = run(); expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("尚未建立基準");
  });
  it("檔名不是 14 位時間戳 + 底線 + 名稱.sql → 中止", () => { mig("init.sql", INIT); expect(run().status).toBe(1); mig("20270101_init.sql", INIT); expect(run().status).toBe(1); });
  it("版本號重複 → 中止(supabase db push 會出錯)", () => { mig("20270101000000_a.sql", INIT); mig("20270101000000_b.sql", "select 1;"); const r = run(); expect(r.status).toBe(1); expect(r.stderr).toContain("重複"); });
  it("沒有任何遷移檔 → 中止", () => { expect(run().status).toBe(1); });
});

describe("基準:已發佈的遷移不可修改", () => {
  it("--update-baseline 寫入基準;之後沒有改動 → 0", () => {
    mig(V1, INIT);
    expect(run("--update-baseline").status).toBe(0);
    expect(existsSync(base)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(base, "utf8")).released)).toEqual(["20270101000000"]);
    const r = run(); expect(r.status, r.stderr).toBe(0);
  });
  it("已發佈的遷移被改了一個字元 → 中止,訊息指出是哪個檔案", () => {
    mig(V1, INIT); run("--update-baseline"); mig(V1, INIT + "\n-- 偷偷改\n");
    const r = run(); expect(r.status).toBe(1); expect(r.stderr).toContain(V1); expect(r.stderr).toContain("已發佈");
  });
  it("已發佈的遷移被刪除 → 中止", () => { mig(V1, INIT); run("--update-baseline"); writeFileSync(path.join(dir, "migrations", V1), ""); spawnSync("rm", [path.join(dir, "migrations", V1)]); mig(V2, "select 1;"); expect(run().status).toBe(1); });
  it("新遷移的版本比已發佈的舊(插在中間)→ 中止(supabase db push 會拒絕)", () => {
    mig("20270105000000_released.sql", INIT); run("--update-baseline");
    mig("20270103000000_inserted.sql", "alter table public.rooms add column x int;");
    const r = run(); expect(r.status).toBe(1); expect(r.stderr).toContain("插");
  });
  it("基準損壞(不是合法的 JSON 或格式不對)→ 中止,不當成沒有基準", () => { mig(V1, INIT); writeFileSync(base, "{oops"); expect(run().status).toBe(1); writeFileSync(base, JSON.stringify({ nope: 1 })); expect(run().status).toBe(1); });
});

describe("基準之後的遷移只能加,不能改壞舊版 Worker 會用到的東西", () => {
  beforeEach(() => { mig(V1, INIT); expect(run("--update-baseline").status).toBe(0); });
  const bad = (sql: string, hint: RegExp) => { mig(V2, sql); const r = run(); expect(r.status, sql).toBe(1); expect(r.stderr, sql).toMatch(hint); };
  const good = (sql: string) => { mig(V2, sql); const r = run(); expect(r.status, `${sql}\n${r.stderr}`).toBe(0); };

  it("允許的:加欄位(可為空或有預設值)、加資料表、加索引、加函式(新名稱)、取代同簽章的函式、補資料、放寬(刪限制、刪政策、刪索引)", () => {
    good("alter table public.rooms add column note text;");
    good("alter table public.rooms add column n int not null default 0;");
    good("create table public.extra (id int primary key);");
    good("create index idx_x on public.rooms (name);");
    good("create function public.new_thing(p int) returns int language sql as $$ select p $$;");
    good("create or replace function public.post_chat(p_room int, p_content text) returns int language sql as $$ select 2 $$;");
    good("update public.rooms set name = 'x' where name is null;");
    good("alter table public.rooms drop constraint if exists some_check;");
    good("drop index if exists idx_x; drop policy if exists p on public.rooms;");
  });

  it("禁止:刪資料表、刪欄位、刪函式、刪型別、刪 schema、刪檢視", () => {
    bad("drop table public.rooms;", /刪除/);
    bad("alter table public.rooms drop column name;", /刪除/);
    bad("drop function public.post_chat(int, text);", /刪除/);
    bad("drop type public.thing;", /刪除/);
    bad("drop schema private cascade;", /刪除/);
    bad("drop view public.v;", /刪除/);
  });

  it("禁止:改名、改欄位型別、設成不可為空、移除預設值", () => {
    bad("alter table public.rooms rename to rooms2;", /改名/);
    bad("alter table public.rooms rename column name to title;", /改名/);
    bad("alter table public.rooms alter column name type varchar(10);", /型別/);
    bad("alter table public.rooms alter column name set not null;", /不可為空/);
    bad("alter table public.rooms alter column name drop default;", /預設值/);
  });

  it("禁止:加上沒有預設值的 not null 欄位、加上限制(舊版程式的寫入可能違反)", () => {
    bad("alter table public.rooms add column n int not null;", /not null/);
    bad("alter table public.rooms add constraint c check (id > 0);", /限制/);
    bad("alter table public.rooms add constraint u unique (name);", /限制/);
    good("alter table public.rooms add constraint c check (id > 0) not valid;");
  });

  it("禁止:關閉 RLS、清空或刪除資料表內容", () => {
    bad("alter table public.rooms disable row level security;", /RLS/);
    bad("truncate public.rooms;", /清空|刪除資料/);
    bad("delete from public.rooms;", /清空|刪除資料/);
  });

  it("禁止:新增同名但簽章不同的函式(PostgREST 會因多載而無法選擇;要用新名稱,例如 post_chat_v2)", () => {
    bad("create function public.post_chat(p_room int, p_content text, p_extra text default null) returns int language sql as $$ select 1 $$;", /多載/);
    bad("create or replace function public.post_chat(p_room int) returns int language sql as $$ select 1 $$;", /多載/);
    good("create function public.post_chat_v2(p_room int, p_content text, p_extra text default null) returns int language sql as $$ select 1 $$;");
  });

  it("函式本體裡的 delete from、drop 不算(只看頂層的結構變更)", () => {
    good("create function public.cleanup() returns void language plpgsql as $$ begin delete from public.rooms; truncate public.rooms; end $$;");
  });

  it("註解裡的關鍵字不算", () => { good("-- drop table public.rooms;\n/* alter table x drop column y */ select 1;"); });

  it("例外:檔案裡有 `-- allow-contract: 原因(至少 10 個字)` → 通過,但輸出警告,提醒要等回滾視窗過了才能部署", () => {
    mig(V2, "-- allow-contract: 舊欄位已經沒有任何版本使用,已過兩個發佈週期\nalter table public.rooms drop column name;");
    const r = run(); expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain("allow-contract"); expect(r.stdout).toContain(V2);
    mig(V2, "-- allow-contract: 太短\nalter table public.rooms drop column name;");
    expect(run().status).toBe(1);
  });

  it("這個遷移在基準之後新增,基準更新(--update-baseline)之後才凍結;更新後再改它 → 中止", () => {
    good("alter table public.rooms add column note text;");
    expect(run("--update-baseline").status).toBe(0);
    mig(V2, "alter table public.rooms add column note text; -- changed");
    expect(run().status).toBe(1);
  });
});

describe("實際專案(沒有基準:只檢查檔名與順序)", () => {
  it("專案目前的遷移通過檔名與順序檢查", () => {
    const r = spawnSync("node", [path.join(ROOT, "scripts/ci/check-migrations.mjs")], { encoding: "utf8", cwd: ROOT });
    expect(r.status, r.stderr).toBe(0);
  });
});
