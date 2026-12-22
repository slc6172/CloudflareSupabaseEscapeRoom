// 第 22 張:清除作業的資料庫層。S1(經 PostgREST 的 RPC,以 service_role 呼叫)。
// 切片 1:AC-CLEAN-01(無互動超過 30 天一律清除,不論狀態;剛好 30 天保留)。
// 切片 3:AC-CLEAN-05、06(冪等、無孤兒、時間預算與續跑)、AC-CLEAN-07 與 AC-SESS-09(清除後舊 session 失效、不落到別的房間)。
// 切片 2:AC-CLEAN-02、03(只有建房者且無聊天的房間,超過 72 小時清除)、AC-CLEAN-04(時間戳無效一律不清除)。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import path from "node:path";
import { rpc, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

/** 直接塞一間房,時間是 SQL 運算式;回傳房間代碼。 */
const seedRoom = (active: string, created = active) => {
  const r = sql(`insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at)
    values (public.generate_room_code(), 'demo-castle', array[gen_random_uuid()], ${created}, ${active}) returning room_code`);
  expect(r.status).toBe(0);
  return r.out.split("\n")[0];
};
const addPlayerSessionChat = (room: string) => expect(sql(`
  with p as (insert into players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params)
    values ('${room}', 'Al', 'al', repeat('1',32), repeat('2',64), 'x') returning player_id),
  s as (insert into sessions (session_hash, player_id, room_code) select md5(random()::text) || md5(random()::text), player_id, '${room}' from p)
  insert into room_events (room_code, seq, kind, content) values ('${room}', 1, 'chat', 'hi')`).status).toBe(0);
const exists = (room: string) => Number(sql(`select count(*) from rooms where room_code = '${room}'`).out) === 1;
const childCount = () => sql("select (select count(*) from players) || ',' || (select count(*) from sessions) || ',' || (select count(*) from room_events)").out;

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(() => { expect(sql("truncate rooms cascade").status).toBe(0); });

const BASE = "2026-06-01T00:00:00Z";
const at = (ms: number) => new Date(Date.parse(BASE) + ms).toISOString();
const DAY = 86_400_000;
const cleanup = (nowIso: string) => rpc("cleanup_expired", { p_now: nowIso });

describe("無互動超過 30 天清除(AC-CLEAN-01)", () => {
  it("剛好 30 天保留;超過 30 天連同玩家、工作階段、聊天全部清除", async () => {
    const old = seedRoom(`'${BASE}'`);
    const fresh = seedRoom(`'${at(10 * DAY)}'`);
    for (const r of [old, fresh]) addPlayerSessionChat(r);

    expect((await cleanup(at(30 * DAY))).status).toBe(200); // 剛好 30 天:嚴格超過才清除
    expect(exists(old)).toBe(true);
    expect(childCount()).toBe("2,2,2");

    expect((await cleanup(at(30 * DAY + 1000))).status).toBe(200);
    expect(exists(old)).toBe(false);
    expect(exists(fresh)).toBe(true);
    expect(childCount()).toBe("1,1,1");
  });
});

const HOUR = 3_600_000;
const addPlayer = (room: string, nick: string) => expect(sql(`insert into players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params)
  values ('${room}', '${nick}', '${nick.toLowerCase()}', repeat('1',32), repeat('2',64), 'x')`).status).toBe(0);
const addEvent = (room: string, kind: "chat" | "system") => expect(sql(`insert into room_events (room_code, seq, kind, content)
  values ('${room}', 1, '${kind}', 'x')`).status).toBe(0);

describe("只有建房者且沒有聊天的房間,超過 72 小時清除(AC-CLEAN-02、03)", () => {
  it("71 小時與剛好 72 小時保留;超過 72 小時清除", async () => {
    const solo = seedRoom(`'${BASE}'`); addPlayer(solo, "Al");
    await cleanup(at(71 * HOUR));
    expect(exists(solo)).toBe(true);
    await cleanup(at(72 * HOUR));
    expect(exists(solo)).toBe(true); // 剛好等於門檻視為未閒置
    await cleanup(at(72 * HOUR + 1000));
    expect(exists(solo)).toBe(false);
  });

  it("有 2 位以上玩家、或任何聊天的房間不受 72 小時規則影響(仍適用 30 天)", async () => {
    const two = seedRoom(`'${BASE}'`); addPlayer(two, "Al"); addPlayer(two, "Bo");
    const chatty = seedRoom(`'${BASE}'`); addPlayer(chatty, "Al"); addEvent(chatty, "chat");
    await cleanup(at(100 * HOUR));
    expect(exists(two)).toBe(true);
    expect(exists(chatty)).toBe(true);
    await cleanup(at(30 * DAY + 1000));
    expect(exists(two)).toBe(false);
    expect(exists(chatty)).toBe(false);
  });

  it("只有系統事件(不是聊天)的單人房間,仍適用 72 小時規則", async () => {
    const sys = seedRoom(`'${BASE}'`); addPlayer(sys, "Al"); addEvent(sys, "system");
    await cleanup(at(72 * HOUR + 1000));
    expect(exists(sys)).toBe(false);
  });
});

describe("時間戳無效的房間一律不清除(AC-CLEAN-04)", () => {
  it("活動時間是 -infinity 或 infinity:即使過了很久、單人無聊天也不清除", async () => {
    const neg = seedRoom("'-infinity'"); addPlayer(neg, "Al");
    const pos = seedRoom("'infinity'"); addPlayer(pos, "Al");
    await cleanup(at(3650 * DAY));
    expect(exists(neg)).toBe(true);
    expect(exists(pos)).toBe(true);
  });
});

const orphans = () => sql(`select
  (select count(*) from players p where not exists (select 1 from rooms r where r.room_code = p.room_code)) +
  (select count(*) from sessions x where not exists (select 1 from rooms r where r.room_code = x.room_code)) +
  (select count(*) from room_events e where not exists (select 1 from rooms r where r.room_code = e.room_code))`).out;
const run = (nowMs: number, extra: Record<string, unknown> = {}) => rpc("cleanup_expired", { p_now: at(nowMs), ...extra });

describe("冪等、無孤兒、時間預算與續跑(AC-CLEAN-05、06)", () => {
  it("重複執行無任何變動;沒有孤兒子資料", async () => {
    for (let i = 0; i < 3; i++) addPlayerSessionChat(seedRoom(`'${BASE}'`));
    const keep = seedRoom(`'${at(29 * DAY)}'`); addPlayerSessionChat(keep);
    const first = await run(31 * DAY);
    expect(first.json).toMatchObject({ complete: true, rooms_deleted: 3 });
    const second = await run(31 * DAY);
    expect(second.json).toMatchObject({ complete: true, rooms_deleted: 0 });
    expect(orphans()).toBe("0");
    expect(exists(keep)).toBe(true);
    expect(childCount()).toBe("1,1,1");
  });

  it("分批處理:每批 1 間也能一次清完", async () => {
    for (let i = 0; i < 3; i++) seedRoom(`'${BASE}'`);
    const r = await run(31 * DAY, { p_batch: 1 });
    expect(r.json).toMatchObject({ complete: true, rooms_deleted: 3 });
    expect(sql("select count(*) from rooms").out).toBe("0");
  });

  it("時間預算耗盡:不變更任何資料並回報未完成;之後續跑的結果等於一次跑完", async () => {
    const old = [seedRoom(`'${BASE}'`), seedRoom(`'${BASE}'`)];
    old.forEach(addPlayerSessionChat);
    const keep = seedRoom(`'${at(29 * DAY)}'`); addPlayerSessionChat(keep);

    const cut = await run(31 * DAY, { p_budget_ms: 0 });
    expect(cut.status).toBe(200);
    expect(cut.json).toMatchObject({ complete: false, rooms_deleted: 0 }); // 未完成不宣稱已刪除
    expect(old.every(exists)).toBe(true);
    expect(childCount()).toBe("3,3,3");

    const resumed = await run(31 * DAY);
    expect(resumed.json).toMatchObject({ complete: true, rooms_deleted: 2 });
    expect(old.some(exists)).toBe(false);
    expect(exists(keep)).toBe(true);
    expect(childCount()).toBe("1,1,1");
    expect(orphans()).toBe("0");
  });
});

describe("清除前後的其他請求(AC-CLEAN-07、AC-SESS-09)", () => {
  const hex = (n: number, ch: string) => ch.repeat(n);
  const PARAMS = "pbkdf2-sha256:600000+hmac-sha256";
  const code = (r: { json: any }) => (/app_error:([A-Z_]+)/.exec(r.json?.message ?? "") ?? [])[1];
  const create = (session: string, nick: string) => rpc("create_room", {
    p_theme_id: "demo-castle", p_nickname: nick, p_nickname_key: nick.toLowerCase(),
    p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: PARAMS, p_session_hash: session,
  });
  const chat = (session: string, room: string, content: string) =>
    rpc("post_chat", { p_session_hash: session, p_room_code: room, p_content: content });
  const SA = hex(64, "a"), SB = hex(64, "b");

  it("房間被清除後,舊 session 發聊天、同步都得 INVALID_TOKEN,且不留下孤兒訊息;存活的房間不受影響", async () => {
    const dead = (await create(SA, "Al")).json.room_code as string;
    const live = (await create(SB, "Bo")).json.room_code as string;
    expect(code(await chat(SA, dead, "before"))).toBeUndefined();
    expect((await chat(SB, live, "one")).status).toBe(200);

    expect(sql(`update rooms set last_activity_at = '${BASE}' where room_code = '${dead}'`).status).toBe(0);
    const r = await rpc("cleanup_expired", {}); // 以資料庫時間執行:dead 早已過期,live 剛活動過
    expect(r.json).toMatchObject({ complete: true, rooms_deleted: 1 });

    expect(code(await chat(SA, dead, "after"))).toBe("INVALID_TOKEN");
    expect(code(await rpc("sync_room", { p_session_hash: SA, p_room_code: dead, p_after_seq: 0 }))).toBe("INVALID_TOKEN");
    expect(sql(`select count(*) from room_events where room_code = '${dead}'`).out).toBe("0");

    await new Promise((r) => setTimeout(r, 1100)); // 避開每人每秒一則的聊天頻率限制(與清除無關)
    const ok = await chat(SB, live, "two");
    expect(ok.status).toBe(200);
    expect(ok.json.event).toMatchObject({ seq: 2, content: "two" }); // 落在正確的房間、序號接續
    expect(orphans()).toBe("0");
  });
});
