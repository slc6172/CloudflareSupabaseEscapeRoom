// 第 22 張切片 5(資料庫部分):CI 用的待刪除佇列 RPC,以及 pg_cron 排程遷移(D44、D47、D48、D49、D50)。
// 排程本身(pg_cron 在雲端是否執行)無法在本機驗證:本機 Postgres 沒有 pg_cron,這裡只用替身驗證「遷移在有 pg_cron 時會排程、沒有時安全略過、重跑不重複」。
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { rpc, sql } from "../support/stack";
import { ROOT } from "../s2/helpers";

const hex32 = (n: number) => n.toString(16).padStart(32, "0");
const P = (n: number) => `images/${hex32(n)}.png`;
const one = (q: string) => { const r = sql(q); expect(r.status, r.err).toBe(0); return r.out; };

beforeEach(() => { expect(sql("delete from media_delete_queue").status).toBe(0); });

const enqueue = (n: number, ageSql: string) => expect(sql(`insert into media_delete_queue (storage_path, queued_at) values ('${P(n)}', ${ageSql})`).status).toBe(0);

/** 讓某個路徑被一個(暫時的)媒體列引用;回傳還原函式。 */
function referencePath(n: number): () => void {
  const pid = one("select puzzle_id from puzzles limit 1").split("\n")[0];
  const orig = one(`select current_version_id from puzzles where puzzle_id = '${pid}'`);
  const ver = one(`insert into puzzle_versions (puzzle_id, content_hash, question, answer, created_at) values ('${pid}', 'q-ref-${n}-${Date.now()}', 'q', 'a', now()) returning id`).split("\n")[0];
  expect(sql(`insert into puzzle_media (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path)
    values ('${ver}', 1, 'image', 'image/png', 1, repeat('a',64), repeat('b',64), 1, 1, 'a', '${P(n)}', '/media/${hex32(n)}.png')`).status).toBe(0);
  return () => expect(sql(`update puzzles set current_version_id = '${orig}' where puzzle_id = '${pid}';
    begin; select set_config('app.cleanup','on',true); delete from puzzle_media where puzzle_version_id = '${ver}'; delete from puzzle_versions where id = '${ver}'; commit;`).status).toBe(0);
}

describe("list_media_delete_queue(只列部署開始之前入佇列、且沒有媒體列引用的項目)", () => {
  it("只回傳 queued_at 嚴格早於 p_before 的項目,依入佇列時間排序", async () => {
    enqueue(1, "now() - interval '3 hours'"); enqueue(2, "now() - interval '1 hour'"); enqueue(3, "now() - interval '2 hours'");
    const r = await rpc("list_media_delete_queue", { p_before: new Date(Date.now() - 90 * 60_000).toISOString() });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([P(1), P(3)]);
  });

  it("queued_at 剛好等於 p_before 的項目不列出(嚴格早於)", async () => {
    enqueue(6, "'2026-01-01T00:00:00.123Z'::timestamptz"); enqueue(7, "'2026-01-01T00:00:00.122Z'::timestamptz");
    const r = await rpc("list_media_delete_queue", { p_before: "2026-01-01T00:00:00.123Z" });
    expect(r.json).toEqual([P(7)]);
  });

  it("已被某個媒體列引用的路徑不列出(D49:刪除前再確認)", async () => {
    enqueue(4, "now() - interval '1 day'"); enqueue(5, "now() - interval '1 day'");
    const restore = referencePath(4);
    const r = await rpc("list_media_delete_queue", { p_before: new Date(Date.now() + 60_000).toISOString() });
    expect(r.json).toEqual([P(5)]);
    restore();
  });

  it("p_limit 限制一次回傳的數量", async () => {
    for (let i = 1; i <= 5; i++) enqueue(10 + i, `now() - interval '${i} hours'`);
    const r = await rpc("list_media_delete_queue", { p_before: new Date(Date.now() + 60_000).toISOString(), p_limit: 2 });
    expect((r.json as string[]).length).toBe(2);
  });

  it("沒有 p_before 或型別不對:拒絕", async () => {
    expect((await rpc("list_media_delete_queue", {})).status).toBeGreaterThanOrEqual(400);
  });
});

describe("ack_media_delete(CI 刪除成功後移出佇列)", () => {
  it("只移出指定的項目並回傳數量;其他項目留著下次重試(D47)", async () => {
    enqueue(21, "now()"); enqueue(22, "now()"); enqueue(23, "now()");
    const r = await rpc("ack_media_delete", { p_storage_paths: [P(21), P(22), P(99)] });
    expect(r.status).toBe(200);
    expect(r.json).toBe(2);
    expect(one("select storage_path from media_delete_queue")).toBe(P(23));
  });

  it("已被重新引用的過時佇列項目一併移出(不會被當成待刪除)", async () => {
    enqueue(41, "now()"); enqueue(42, "now()");
    const restore = referencePath(41);
    const r = await rpc("ack_media_delete", { p_storage_paths: [] });
    expect(r.json).toBe(1);
    expect(one("select storage_path from media_delete_queue")).toBe(P(42));
    restore();
  });

  it("格式不符的路徑整批拒絕、不移出任何項目", async () => {
    enqueue(31, "now()");
    const r = await rpc("ack_media_delete", { p_storage_paths: [P(31), "../etc/passwd"] });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(one("select count(*) from media_delete_queue")).toBe("1");
  });

  it("空陣列:回傳 0", async () => {
    expect((await rpc("ack_media_delete", { p_storage_paths: [] })).json).toBe(0);
  });
});

describe("權限", () => {
  it("兩個 RPC 只授權 service_role", () => {
    for (const fn of ["list_media_delete_queue(timestamptz,int)", "ack_media_delete(text[])", "cleanup_expired(timestamptz,int,int)"]) {
      expect(one(`select has_function_privilege('anon', '${fn}'::regprocedure, 'execute') or has_function_privilege('authenticated', '${fn}'::regprocedure, 'execute')`), fn).toBe("f");
      expect(one(`select has_function_privilege('service_role', '${fn}'::regprocedure, 'execute')`), fn).toBe("t");
    }
  });
});

describe("pg_cron 排程遷移(D50)", () => {
  const file = readFileSync(path.join(ROOT, "supabase/migrations/20261101150000_cleanup_schedule.sql"), "utf8");
  const STUB = `create schema cron;
    create table cron.stub_jobs (jobname text primary key, schedule text not null, command text not null);
    create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
      $f$ insert into cron.stub_jobs values (job_name, schedule, command) on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning 1::bigint $f$;`;
  afterEach(() => { sql("drop schema if exists cron cascade"); });

  it("沒有 pg_cron(本機):遷移不報錯、不留下任何東西", () => {
    expect(sql("select to_regnamespace('cron') is null").out).toBe("t");
    expect(sql(file).status).toBe(0);
    expect(sql("select to_regnamespace('cron') is null").out).toBe("t");
  });

  it("有 pg_cron:每小時整點排程 cleanup_expired(),不帶參數;重跑不重複", () => {
    expect(sql(STUB).status).toBe(0);
    expect(sql(file).status).toBe(0);
    expect(sql(file).status).toBe(0);
    expect(sql("select count(*) from cron.stub_jobs").out).toBe("1");
    expect(sql("select jobname || '|' || schedule || '|' || command from cron.stub_jobs").out)
      .toBe("escape-room-cleanup|0 * * * *|select public.cleanup_expired()");
  });

  it("排程的指令真的可以執行(以本機 Postgres 呼叫)", () => {
    expect(sql("select public.cleanup_expired()").status).toBe(0);
  });
});
