// 第 22 張切片 4:舊題目版本與媒體回收(AC-CLEAN-08,設計 D43 到 D49)。S1(資料庫層)。
// 「未被引用」= 沒有任何 rooms.puzzle_version_ids 含它、也不是任何題目的 current_version_id;再加上版本建立時間「嚴格超過」保留期。
// puzzle_media 與 puzzle_versions 平常都不可刪;只有清除函式在交易內設旗標、且該版本未被引用時,觸發器才放行(D46)。
// 刪除媒體列後,只有「再沒有任何媒體列引用該儲存路徑」的物件才進待刪除佇列(D44、D49)。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const BASE = "2026-06-01T00:00:00Z";
const DAY = 86_400_000;
const at = (ms: number) => new Date(Date.parse(BASE) + ms).toISOString();
const cleanup = (nowIso: string, extra: Record<string, unknown> = {}) => rpc("cleanup_expired", { p_now: nowIso, ...extra });

let P = "";            // 測試專用的題目
let originalCurrent = "";
let seq = 0;

const one = (q: string) => { const r = sql(q); expect(r.status, r.err).toBe(0); return r.out.split("\n")[0]; };
const hex32 = (n: number) => n.toString(16).padStart(32, "0");

/** 新增一個題目版本(觸發器會把它設為目前版本,所以用完要 setCurrent 還原)。 */
const mkVersion = (createdSql: string) => {
  seq += 1;
  return one(`insert into puzzle_versions (puzzle_id, content_hash, question, answer, created_at)
    values ('${P}', 'cv-${seq}-${Date.now()}', 'q${seq}', 'a${seq}', ${createdSql}) returning id`);
};
const setCurrent = (id: string) => expect(sql(`update puzzles set current_version_id = '${id}' where puzzle_id = '${P}'`).status).toBe(0);
/** 為版本加一張圖;pathNo 相同代表共用同一個儲存路徑(同一個來源檔案)。 */
const mkMedia = (version: string, sortOrder: number, pathNo: number) => expect(sql(`insert into puzzle_media
  (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path)
  values ('${version}', ${sortOrder}, 'image', 'image/png', 100, repeat('a',64), repeat('b',63) || '${pathNo % 10}', 10, 10, 'alt',
  'images/${hex32(pathNo)}.png', '/media/${hex32(pathNo)}.png')`).status).toBe(0);
/** 新增一間由指定版本組成的房間(活動時間由 SQL 運算式決定)。 */
const mkRoom = (versions: string[], activeSql: string) => one(`insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at)
  values (public.generate_room_code(), 'demo-castle', array[${versions.map((v) => `'${v}'::uuid`).join(",")}], ${activeSql}, ${activeSql}) returning room_code`);

const versionExists = (id: string) => Number(one(`select count(*) from puzzle_versions where id = '${id}'`)) === 1;
const mediaCount = (version: string) => Number(one(`select count(*) from puzzle_media where puzzle_version_id = '${version}'`));
const queued = () => sql("select storage_path from media_delete_queue order by storage_path").out.split("\n").filter(Boolean);
const TS = (iso: string) => `'${iso}'::timestamptz`;

beforeAll(() => {
  resetContent();
  expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  P = one("select puzzle_id from puzzles where theme_id = 'demo-castle' and not archived order by puzzle_id limit 1");
});
beforeEach(() => {
  originalCurrent = one(`select current_version_id from puzzles where puzzle_id = '${P}'`);
  expect(sql("truncate rooms cascade; delete from security_events; delete from media_delete_queue").status).toBe(0);
});
afterEach(() => {
  // 還原目前版本、清掉本檔建立的版本與媒體(用與清除函式相同的旗標),並還原設定。
  setCurrent(originalCurrent);
  expect(sql(`truncate rooms cascade; delete from media_delete_queue;
    update app_config set value = to_jsonb(30) where name = 'puzzle_version_retention_days';
    begin; select set_config('app.cleanup', 'on', true);
    delete from puzzle_media where puzzle_version_id in (select id from puzzle_versions where content_hash like 'cv-%');
    delete from puzzle_versions where content_hash like 'cv-%'; commit;`).status).toBe(0);
});

describe("版本與媒體的保留期(AC-CLEAN-08、D45)", () => {
  it("剛好等於保留期保留;嚴格超過才刪,連同它的媒體;較新的版本不動", async () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 1);
    const fresh = mkVersion(TS(at(10 * DAY))); mkMedia(fresh, 1, 2);
    setCurrent(originalCurrent);

    expect((await cleanup(at(30 * DAY))).status).toBe(200);
    expect(versionExists(old)).toBe(true); // 剛好 30 天:保留
    expect(mediaCount(old)).toBe(1);

    const r = await cleanup(at(30 * DAY + 1000));
    expect(r.status).toBe(200);
    expect(versionExists(old)).toBe(false);
    expect(mediaCount(old)).toBe(0);
    expect(versionExists(fresh)).toBe(true);
    expect(mediaCount(fresh)).toBe(1);
    expect(r.json).toMatchObject({ complete: true, versions_deleted: 1, media_deleted: 1, media_queued: 1 });
    expect(queued()).toEqual([`images/${hex32(1)}.png`]);
  });

  it("保留天數來自設定 puzzle_version_retention_days(改成 7 天就以 7 天為準)", async () => {
    const old = mkVersion(TS(BASE)); setCurrent(originalCurrent);
    await cleanup(at(8 * DAY));
    expect(versionExists(old)).toBe(true); // 預設 30 天
    expect(sql("update app_config set value = to_jsonb(7) where name = 'puzzle_version_retention_days'").status).toBe(0);
    await cleanup(at(7 * DAY)); expect(versionExists(old)).toBe(true); // 剛好 7 天
    await cleanup(at(8 * DAY)); expect(versionExists(old)).toBe(false);
  });

  it("設定的信封:低於 7 或高於 180 都寫不進去", () => {
    expect(sql("update app_config set value = to_jsonb(6) where name = 'puzzle_version_retention_days'").status).not.toBe(0);
    expect(sql("update app_config set value = to_jsonb(181) where name = 'puzzle_version_retention_days'").status).not.toBe(0);
  });

  it("建立時間無效(-infinity、infinity)的版本一律不刪", async () => {
    const a = mkVersion("'-infinity'::timestamptz"); const b = mkVersion("'infinity'::timestamptz"); setCurrent(originalCurrent);
    await cleanup(at(60 * DAY));
    expect(versionExists(a)).toBe(true);
    expect(versionExists(b)).toBe(true);
  });
});

describe("被引用的版本不刪(D46)", () => {
  it("存活的房間引用的版本,即使超過保留期也不刪(連同它的媒體)", async () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 3); setCurrent(originalCurrent);
    const room = mkRoom([old], TS(at(60 * DAY - 3_600_000))); // 一小時前才有互動:兩條清除規則都不適用
    const r = await cleanup(at(60 * DAY));
    expect(r.json).toMatchObject({ versions_deleted: 0, media_deleted: 0, media_queued: 0 });
    expect(versionExists(old)).toBe(true);
    expect(mediaCount(old)).toBe(1);
    expect(Number(one(`select count(*) from rooms where room_code = '${room}'`))).toBe(1);
    expect(queued()).toEqual([]);
  });

  it("引用它的房間在同一次清除中被刪,版本與媒體也在同一次清除中回收", async () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 4); setCurrent(originalCurrent);
    mkRoom([old], TS(BASE)); // 60 天沒有互動
    const r = await cleanup(at(60 * DAY));
    expect(r.json).toMatchObject({ complete: true, rooms_deleted: 1, versions_deleted: 1, media_deleted: 1, media_queued: 1 });
    expect(versionExists(old)).toBe(false);
  });

  it("題目的目前版本(current_version_id)不刪,即使很舊", async () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 5); // 新增後它自動成為目前版本
    await cleanup(at(60 * DAY));
    expect(versionExists(old)).toBe(true);
    expect(mediaCount(old)).toBe(1);
    setCurrent(originalCurrent);
    await cleanup(at(60 * DAY)); // 不再是目前版本後才回收
    expect(versionExists(old)).toBe(false);
  });
});

describe("共用儲存路徑的引用計數(D44、D49)", () => {
  it("同一路徑仍有別的版本引用時不進佇列;最後一個引用消失才進佇列(只一次)", async () => {
    const keep = mkVersion(TS(at(20 * DAY))); mkMedia(keep, 1, 6);
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 6); mkMedia(old, 2, 7); // 6 與 keep 共用;7 只有它用
    setCurrent(originalCurrent);

    const r1 = await cleanup(at(40 * DAY));
    expect(r1.json).toMatchObject({ versions_deleted: 1, media_deleted: 2, media_queued: 1 });
    expect(queued()).toEqual([`images/${hex32(7)}.png`]);
    expect(mediaCount(keep)).toBe(1);

    await cleanup(at(40 * DAY)); // 重複執行無變動
    expect(queued()).toEqual([`images/${hex32(7)}.png`]);

    const r2 = await cleanup(at(60 * DAY)); // keep 超過 30 天
    expect(r2.json).toMatchObject({ versions_deleted: 1, media_deleted: 1, media_queued: 1 });
    expect(queued()).toEqual([`images/${hex32(6)}.png`, `images/${hex32(7)}.png`]);
  });

  it("佇列項目記錄入佇列時間(供 CI 只處理部署開始之前的項目,D48)", async () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 8); setCurrent(originalCurrent);
    await cleanup(at(60 * DAY));
    const age = Number(one("select extract(epoch from (clock_timestamp() - queued_at)) from media_delete_queue"));
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60);
  });

  it("同一次清除中多個版本共用同一路徑,佇列只有一筆", async () => {
    const a = mkVersion(TS(BASE)); mkMedia(a, 1, 9);
    const b = mkVersion(TS(BASE)); mkMedia(b, 1, 9);
    setCurrent(originalCurrent);
    const r = await cleanup(at(60 * DAY));
    expect(r.json).toMatchObject({ versions_deleted: 2, media_deleted: 2, media_queued: 1 });
    expect(queued()).toEqual([`images/${hex32(9)}.png`]);
  });
});

describe("觸發器例外(D46)", () => {
  const del = (flag: boolean, version: string) => sql(`begin;
    ${flag ? "select set_config('app.cleanup', 'on', true);" : ""}
    delete from puzzle_media where puzzle_version_id = '${version}';
    delete from puzzle_versions where id = '${version}'; commit;`);

  it("沒有旗標:媒體與版本都刪不掉(與以前相同)", () => {
    const v = mkVersion(TS(BASE)); mkMedia(v, 1, 10); setCurrent(originalCurrent);
    expect(del(false, v).status).not.toBe(0);
    expect(sql(`delete from puzzle_versions where id = '${v}'`).status).not.toBe(0);
    expect(versionExists(v)).toBe(true);
    expect(mediaCount(v)).toBe(1);
  });

  it("有旗標但版本被房間引用:仍刪不掉,整個交易回滾", () => {
    const v = mkVersion(TS(BASE)); mkMedia(v, 1, 11); setCurrent(originalCurrent);
    mkRoom([v], "now()");
    const r = del(true, v);
    expect(r.status).not.toBe(0);
    expect(versionExists(v)).toBe(true);
    expect(mediaCount(v)).toBe(1);
  });

  it("有旗標但版本是目前版本:仍刪不掉", () => {
    const v = mkVersion(TS(BASE)); mkMedia(v, 1, 12); // 目前版本
    expect(del(true, v).status).not.toBe(0);
    expect(versionExists(v)).toBe(true);
    expect(mediaCount(v)).toBe(1);
  });

  it("旗標只在交易內有效:同一連線的下一個交易沒有旗標", () => {
    const v = mkVersion(TS(BASE)); mkMedia(v, 1, 13); setCurrent(originalCurrent);
    expect(sql(`select set_config('app.cleanup', 'on', true); select 1;`).status).toBe(0);
    expect(sql(`delete from puzzle_media where puzzle_version_id = '${v}'`).status).not.toBe(0);
  });

  it("有旗標、未被引用:放行(證明例外真的存在,不是整個被停用)", () => {
    const v = mkVersion(TS(BASE)); mkMedia(v, 1, 14); setCurrent(originalCurrent);
    expect(del(true, v).status).toBe(0);
    expect(versionExists(v)).toBe(false);
  });

  it("清除函式執行完後旗標不殘留:同一連線的下一個交易仍刪不掉(連線池安全)", () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 18);                                              // 會被這次清除刪掉(讓旗標真的被設過)
    const fresh = mkVersion(TS(at(60 * DAY))); mkMedia(fresh, 1, 17); setCurrent(originalCurrent); // 未被引用,但還沒超過保留期
    const r = sql(`begin; select public.cleanup_expired('${at(60 * DAY)}'); commit;
      delete from puzzle_media where puzzle_version_id = '${fresh}';`);
    expect(r.err).toMatch(/immutable/); // 錯誤必須來自觸發器,不是別的原因
    expect(versionExists(old)).toBe(false);
    expect(mediaCount(fresh)).toBe(1);
  });

  it("其他欄位仍不可更新(只有刪除有例外)", () => {
    const v = mkVersion(TS(BASE)); mkMedia(v, 1, 15); setCurrent(originalCurrent);
    expect(sql(`begin; select set_config('app.cleanup', 'on', true); update puzzle_versions set answer = 'x' where id = '${v}'; commit;`).status).not.toBe(0);
    expect(sql(`begin; select set_config('app.cleanup', 'on', true); update puzzle_media set alt_text = 'x' where puzzle_version_id = '${v}'; commit;`).status).not.toBe(0);
  });
});

describe("待刪除佇列的權限", () => {
  it("待刪除佇列表不對任何角色授權;RLS 開啟", () => {
    expect(sql("select count(*) from information_schema.role_table_grants where table_name = 'media_delete_queue' and grantee in ('anon','authenticated','service_role','public')").out).toBe("0");
    expect(sql("select relrowsecurity from pg_class where oid = 'public.media_delete_queue'::regclass").out).toBe("t");
  });
});

describe("同時回收過期的安全事件", () => {
  it("超過保留期的安全事件被清掉,較新的保留", async () => {
    expect(sql(`insert into security_events (created_at, event_type) values (now() - interval '100 days', 'CAPACITY'), (now() - interval '1 day', 'CAPACITY')`).status).toBe(0);
    const r = await rpc("cleanup_expired", {});
    expect(r.json).toMatchObject({ complete: true, security_events_purged: 1 });
    expect(Number(one("select count(*) from security_events"))).toBe(1);
  });
});

describe("時間預算(與房間清除一致)", () => {
  it("預算耗盡且有待回收的版本:回報未完成、不動資料;之後續跑完成", async () => {
    const old = mkVersion(TS(BASE)); mkMedia(old, 1, 16); setCurrent(originalCurrent);
    const r1 = await cleanup(at(60 * DAY), { p_budget_ms: 0 });
    expect(r1.json).toMatchObject({ complete: false, versions_deleted: 0 });
    expect(versionExists(old)).toBe(true);
    expect(queued()).toEqual([]);
    const r2 = await cleanup(at(60 * DAY));
    expect(r2.json).toMatchObject({ complete: true, versions_deleted: 1 });
    expect(versionExists(old)).toBe(false);
  });

  it("分批:每批只處理 p_batch 個版本,多跑幾批結果與一次跑完相同", async () => {
    const vs = [mkVersion(TS(BASE)), mkVersion(TS(BASE)), mkVersion(TS(BASE))];
    vs.forEach((v, i) => mkMedia(v, 1, 20 + i));
    setCurrent(originalCurrent);
    const r = await cleanup(at(60 * DAY), { p_batch: 1 });
    expect(r.json).toMatchObject({ complete: true, versions_deleted: 3, media_deleted: 3, media_queued: 3 });
    vs.forEach((v) => expect(versionExists(v)).toBe(false));
  });
});
