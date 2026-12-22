// 第 22 張切片 5:CI 的 Storage 刪除步驟(scripts/content/purge-media.mjs;D44、D47、D48、D49)。S2。
// 用假的 Supabase Storage 伺服器驗證:請求形狀(DELETE /object/<bucket>、本文 prefixes、只送 apikey)、只刪部署開始之前入佇列的項目、
// 刪除前再確認沒有媒體列引用、失敗只警告不擋部署(退出碼 0、項目留在佇列、下次重試)。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import path from "node:path";
import { sql, serviceJwt, restUrl } from "../support/stack";
import { ROOT } from "./helpers";
import { startFakeStorage, type FakeStorage } from "./media-helpers";

let storage: FakeStorage;
const key = () => serviceJwt();
/** 非同步執行子行程(假的 Storage 跑在這個行程裡,不能同步等待)。 */
function runNode(args: string[], envx: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("node", args, { cwd: ROOT, env: { PATH: process.env.PATH!, ...envx } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const baseEnv = () => ({ REST_URL: restUrl(), CI_IMPORT_KEY: key(), STORAGE_URL: `${storage.url}/storage/v1` });
const purge = (before: string, extra: Record<string, string> = {}, flags: string[] = []) =>
  runNode([path.join(ROOT, "scripts/content/purge-media.mjs"), "--before", before, ...flags], { ...baseEnv(), ...extra });
const FUTURE = () => new Date(Date.now() + 3600_000).toISOString();
const hex32 = (n: number) => n.toString(16).padStart(32, "0");
const P = (n: number) => `images/${hex32(n)}.png`;
const one = (q: string) => { const r = sql(q); expect(r.status, r.err).toBe(0); return r.out; };
const queueRows = () => one("select storage_path from media_delete_queue order by storage_path").split("\n").filter(Boolean);
/** 把路徑放進佇列,並在假 Storage 放一個物件。 */
const enqueue = (n: number, ageSql = "now() - interval '1 hour'") => {
  expect(sql(`insert into media_delete_queue (storage_path, queued_at) values ('${P(n)}', ${ageSql})`).status).toBe(0);
  storage.objects.set(`puzzle-media/${P(n)}`, { body: Buffer.from("x"), contentType: "image/png" });
};
const deletes = () => storage.requests.filter((r) => r.method === "DELETE");

beforeAll(async () => { storage = await startFakeStorage(8919, key()); });
afterAll(() => { storage.stop(); });
beforeEach(() => {
  expect(sql("delete from media_delete_queue").status).toBe(0);
  storage.objects.clear(); storage.requests.length = 0; storage.setGate(null);
});

describe("刪除 Storage 物件", () => {
  it("刪除佇列中的物件並移出佇列;請求是 DELETE /object/puzzle-media、本文 prefixes、只送 apikey(沒有 Authorization)", async () => {
    enqueue(1); enqueue(2);
    storage.objects.set(`puzzle-media/${P(3)}`, { body: Buffer.from("keep"), contentType: "image/png" }); // 不在佇列:不能動
    const r = await purge(FUTURE());
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect([...storage.objects.keys()]).toEqual([`puzzle-media/${P(3)}`]);
    expect(queueRows()).toEqual([]);
    expect(deletes().length).toBe(1);
    const d = deletes()[0];
    expect(d.url).toBe("/storage/v1/object/puzzle-media");
    expect(d.headers.apikey).toBe(key());
    expect(d.headers.authorization).toBeUndefined();
    expect((JSON.parse(d.body!).prefixes as string[]).sort()).toEqual([P(1), P(2)]);
    expect(r.stdout).toMatch(/已刪除 2 個/);
    expect(r.stdout).toMatch(/未刪除 0 個/);
  });

  it("只處理入佇列時間早於 --before(本次部署開始)的項目(D48)", async () => {
    enqueue(11, "'2026-01-01T00:00:00Z'::timestamptz"); enqueue(12, "'2026-03-01T00:00:00Z'::timestamptz");
    const r = await purge("2026-02-01T00:00:00Z");
    expect(r.status).toBe(0);
    expect(storage.objects.has(`puzzle-media/${P(11)}`)).toBe(false);
    expect(storage.objects.has(`puzzle-media/${P(12)}`)).toBe(true);
    expect(queueRows()).toEqual([P(12)]);
  });

  it("沒有待刪除項目:不呼叫 Storage、退出碼 0", async () => {
    const r = await purge(FUTURE());
    expect(r.status).toBe(0);
    expect(deletes().length).toBe(0);
    expect(r.stdout).toMatch(/沒有待刪除/);
  });

  it("超過一批時分批刪除(每次請求最多 100 個路徑)", async () => {
    for (let i = 0; i < 250; i++) enqueue(1000 + i);
    const r = await purge(FUTURE());
    expect(r.status, r.stderr).toBe(0);
    expect(deletes().map((d) => (JSON.parse(d.body!).prefixes as string[]).length)).toEqual([100, 100, 50]);
    expect(storage.objects.size).toBe(0);
    expect(queueRows()).toEqual([]);
  });

  it("重複執行無變動", async () => {
    enqueue(21);
    await purge(FUTURE());
    storage.requests.length = 0;
    const r = await purge(FUTURE());
    expect(r.status).toBe(0);
    expect(deletes().length).toBe(0);
  });
});

describe("刪除前再確認沒有媒體列引用(D49)", () => {
  it("路徑被某個媒體列引用:不刪 Storage 物件,並把過時的佇列項目移出", async () => {
    enqueue(31); enqueue(32);
    const pid = one("select puzzle_id from puzzles limit 1").split("\n")[0];
    const orig = one(`select current_version_id from puzzles where puzzle_id = '${pid}'`);
    const ver = one(`insert into puzzle_versions (puzzle_id, content_hash, question, answer, created_at) values ('${pid}', 'purge-ref-${Date.now()}', 'q', 'a', now()) returning id`).split("\n")[0];
    expect(sql(`insert into puzzle_media (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path)
      values ('${ver}', 1, 'image', 'image/png', 1, repeat('a',64), repeat('b',64), 1, 1, 'a', '${P(31)}', '/media/${hex32(31)}.png')`).status).toBe(0);
    try {
      const r = await purge(FUTURE());
      expect(r.status).toBe(0);
      expect(storage.objects.has(`puzzle-media/${P(31)}`)).toBe(true);  // 仍被引用:不能刪
      expect(storage.objects.has(`puzzle-media/${P(32)}`)).toBe(false);
      expect(queueRows()).toEqual([]);                                  // 過時項目已移出
    } finally {
      sql(`update puzzles set current_version_id = '${orig}' where puzzle_id = '${pid}';
        begin; select set_config('app.cleanup','on',true); delete from puzzle_media where puzzle_version_id = '${ver}'; delete from puzzle_versions where id = '${ver}'; commit;`);
    }
  });
});

describe("失敗只警告、不擋部署(D47)", () => {
  it("Storage 刪除失敗:退出碼 0、項目留在佇列、輸出警告與「未刪除 N 個」;下次部署重試成功", async () => {
    enqueue(41); enqueue(42);
    storage.setGate((m) => m === "DELETE");
    const r = await purge(FUTURE());
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/::warning::/);
    expect(r.stdout).toMatch(/未刪除 2 個/);
    expect(queueRows()).toEqual([P(41), P(42)]);
    expect(storage.objects.size).toBe(2);

    storage.setGate(null);
    const r2 = await purge(FUTURE());
    expect(r2.status).toBe(0);
    expect(r2.stdout).toMatch(/未刪除 0 個/);
    expect(queueRows()).toEqual([]);
    expect(storage.objects.size).toBe(0);
  });

  it("部分批次失敗:成功的批次移出佇列,失敗的留著", async () => {
    for (let i = 0; i < 150; i++) enqueue(2000 + i);
    let n = 0;
    storage.setGate((m) => m === "DELETE" && ++n === 2); // 第二個 DELETE 請求失敗
    const r = await purge(FUTURE());
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/已刪除 100 個/);
    expect(r.stdout).toMatch(/未刪除 50 個/);
    expect(queueRows().length).toBe(50);
    expect(storage.objects.size).toBe(50);
  });

  it("資料庫連不上:警告、退出碼 0(不擋部署)", async () => {
    const r = await purge(FUTURE(), { REST_URL: "http://127.0.0.1:1/rest/v1" });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/::warning::/);
    expect(deletes().length).toBe(0);
  });

  it("金鑰錯誤(Storage 回 401):警告、退出碼 0、項目留在佇列", async () => {
    enqueue(51);
    const r = await purge(FUTURE(), { STORAGE_URL: `${storage.url}/storage/v1`, CI_IMPORT_KEY: "wrong-key" });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/::warning::/);
    expect(queueRows()).toEqual([P(51)]);
  });
});

describe("用法錯誤", () => {
  it("缺少 --before 或格式不是時間:退出碼 1(這是設定錯誤,不是暫時性失敗)", async () => {
    const r = await runNode([path.join(ROOT, "scripts/content/purge-media.mjs")], baseEnv());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--before/); // 是用法錯誤訊息,不是未捕捉的例外
    const r2 = await purge("not-a-date");
    expect(r2.status).toBe(1);
    expect(r2.stderr).toMatch(/--before/);
  });
});
