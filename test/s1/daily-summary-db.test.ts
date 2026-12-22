// 第 23 張:每日彙總的資料庫層。S1(經 PostgREST 的 RPC,以 service_role 呼叫)。
// AC-NEW-08(用量超過門檻 → alerts)、彙總不含 PIN/session/完整 IP/聊天內容、只授權 secret key。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { rpc, sql, anonJwt, restUrl } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const TYPES = ["LOGIN_FAILED", "LOGIN_THROTTLED", "INVALID_TOKEN", "RATE_LIMITED", "CAPACITY", "CAPTCHA_FAILED", "ROOM_FULL"];
const NOW = "2026-06-15T03:00:00Z"; // 彙總的是「前一個 UTC 日曆日」:2026-06-14
const summary = async (extra: Record<string, unknown> = {}) => {
  const r = await rpc("daily_summary", { p_now: NOW, ...extra });
  expect(r.status, r.text).toBe(200);
  return r.json as any;
};
const ev = (type: string, ts: string, extra = "null, null, null") =>
  expect(sql(`insert into security_events (event_type, created_at, room_code, nickname_key, ip_hash) values ('${type}', '${ts}', ${extra})`).status).toBe(0);
const seedRoom = (code: string, created: string) =>
  expect(sql(`insert into rooms (room_code, theme_id, puzzle_version_ids, created_at, last_activity_at)
    values ('${code}', 'demo-castle', array[gen_random_uuid()], '${created}', '${created}')`).status).toBe(0);
const addPlayer = (room: string, nick: string, created: string) =>
  expect(sql(`insert into players (room_code, nickname, nickname_key, pin_salt, pin_hash, pin_params, created_at)
    values ('${room}', '${nick}', '${nick.toLowerCase()}', repeat('1',32), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'x', '${created}')`).status).toBe(0);
const addEvents = (room: string, from: number, n: number, ts: string, kind = "chat", content = "x") =>
  expect(sql(`insert into room_events (room_code, seq, kind, content, created_at)
    select '${room}', g, '${kind}', '${content}', '${ts}' from generate_series(${from}, ${from + n - 1}) g`).status).toBe(0);

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(() => { expect(sql("truncate rooms cascade; truncate security_events").status).toBe(0); });
afterEach(() => { sql("update app_config set value = to_jsonb(70) where name = 'usage_alert_percent'"); });

describe("彙總的內容(前一個 UTC 日曆日)", () => {
  it("每種安全事件都有次數(沒有發生是 0);只算前一日,前後一刻都不算", async () => {
    ev("LOGIN_FAILED", "2026-06-14T00:00:00Z"); // 剛好日界(含)
    ev("LOGIN_FAILED", "2026-06-14T23:59:59Z");
    ev("LOGIN_FAILED", "2026-06-13T23:59:59Z"); // 前一日(不算)
    ev("LOGIN_FAILED", "2026-06-15T00:00:00Z"); // 隔日界(不含)
    ev("ROOM_FULL", "2026-06-14T12:00:00Z");
    const s = await summary();
    expect(s.day).toBe("2026-06-14");
    expect(Object.keys(s.events).sort()).toEqual([...TYPES].sort());
    expect(s.events.LOGIN_FAILED).toBe(2);
    expect(s.events.ROOM_FULL).toBe(1);
    expect(s.events.CAPACITY).toBe(0);
  });

  it("建房數、加入玩家數、聊天則數(不含系統公告)只算前一日;並回報目前房間總數", async () => {
    seedRoom("AAAAAAAA", "2026-06-14T10:00:00Z");
    seedRoom("BBBBBBBB", "2026-06-13T10:00:00Z");
    addPlayer("AAAAAAAA", "Al", "2026-06-14T10:00:00Z");
    addPlayer("BBBBBBBB", "Bo", "2026-06-13T10:00:00Z");
    addEvents("AAAAAAAA", 1, 3, "2026-06-14T11:00:00Z", "chat");
    addEvents("AAAAAAAA", 4, 2, "2026-06-14T11:00:00Z", "system");
    addEvents("BBBBBBBB", 1, 4, "2026-06-13T11:00:00Z", "chat");
    const s = await summary();
    expect(s.rooms.created).toBe(1);
    expect(s.rooms.total).toBe(2);
    expect(s.players_joined).toBe(1);
    expect(s.chat_events).toBe(3);
  });

  it("資料庫容量與 Storage 容量是數字(位元組)", async () => {
    const s = await summary();
    expect(typeof s.db_bytes).toBe("number");
    expect(s.db_bytes).toBeGreaterThan(0);
    expect(s.storage_bytes).toBe(0);
  });
});

describe("隱私:彙總不含 PIN、session、完整 IP、聊天內容、房間代碼、暱稱", () => {
  it("種入各種敏感字串後,整份輸出都找不到", async () => {
    const IP = "abcdef0123456789";
    ev("LOGIN_FAILED", "2026-06-14T01:00:00Z", `'CCCCCCCC', 'nickkey-zzz', '${IP}'`);
    seedRoom("CCCCCCCC", "2026-06-14T10:00:00Z");
    addPlayer("CCCCCCCC", "Nicky", "2026-06-14T10:00:00Z");
    expect(sql(`insert into sessions (session_hash, player_id, room_code)
      select 'deadbeef' || repeat('0', 56), player_id, 'CCCCCCCC' from players`).status).toBe(0);
    addEvents("CCCCCCCC", 1, 1, "2026-06-14T11:00:00Z", "chat", "chat-content-marker-qq");
    const text = JSON.stringify(await summary());
    for (const secret of [IP, "CCCCCCCC", "nickkey-zzz", "Nicky", "nicky", "deadbeef", "e3b0c442", "chat-content-marker-qq", "pin_hash", "session"])
      expect(text, `不應含 ${secret}`).not.toContain(secret);
  });
});

describe("只授權 secret key", () => {
  it("匿名金鑰與沒有金鑰都被拒絕(401/403),且拿不到任何資料", async () => {
    for (const headers of [{ apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` } as Record<string, string>, {} as Record<string, string>]) {
      const res = await fetch(`${restUrl()}/rpc/daily_summary`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ p_now: NOW }) });
      expect([401, 403]).toContain(res.status);
      expect(await res.text()).not.toContain("events");
    }
  });
});

describe("告警(AC-NEW-08):超過門檻才出現", () => {
  const keys = (s: any) => s.alerts.map((a: any) => a.key).sort();

  it("平靜的一天沒有告警", async () => {
    expect((await summary()).alerts).toEqual([]);
  });

  it("有建房因額滿被拒(CAPACITY 事件)哪怕只有一次也告警,帶次數", async () => {
    ev("CAPACITY", "2026-06-14T09:00:00Z"); // 只有一次也要告警
    let a = (await summary()).alerts.find((x: any) => x.key === "capacity_rejections");
    expect(a).toMatchObject({ key: "capacity_rejections", value: 1 });
    ev("CAPACITY", "2026-06-14T09:01:00Z");
    a = (await summary()).alerts.find((x: any) => x.key === "capacity_rejections");
    expect(a).toMatchObject({ value: 2 });
  });

  it("Worker 請求估計:嚴格超過「上限 × 門檻百分比」才告警(門檻 50%、上限 100 → 50 不告警、51 告警)", async () => {
    expect(sql("update app_config set value = to_jsonb(50) where name = 'usage_alert_percent'").status).toBe(0);
    seedRoom("AAAAAAAA", "2026-06-10T10:00:00Z");
    addEvents("AAAAAAAA", 1, 50, "2026-06-14T11:00:00Z");
    const at50 = await summary({ p_worker_limit: 100 });
    expect(at50.worker_requests_est).toBe(50);
    expect(keys(at50)).not.toContain("worker_requests");
    addEvents("AAAAAAAA", 51, 1, "2026-06-14T11:00:00Z");
    const at51 = await summary({ p_worker_limit: 100 });
    expect(at51.alerts.find((x: any) => x.key === "worker_requests")).toMatchObject({ value: 51, limit: 100, percent: 50 });
  });

  it("百分比取自設定:同樣 60 則,門檻 70% 不告警、50% 告警", async () => {
    seedRoom("AAAAAAAA", "2026-06-10T10:00:00Z");
    addEvents("AAAAAAAA", 1, 60, "2026-06-14T11:00:00Z");
    expect(keys(await summary({ p_worker_limit: 100 }))).not.toContain("worker_requests");
    expect(sql("update app_config set value = to_jsonb(50) where name = 'usage_alert_percent'").status).toBe(0);
    expect(keys(await summary({ p_worker_limit: 100 }))).toContain("worker_requests");
  });

  it("Worker 請求估計 = 前一日的加入玩家 + 聊天 + 答對換關 + 被拒的請求(安全事件);前後日的都不算", async () => {
    seedRoom("AAAAAAAA", "2026-06-10T10:00:00Z");
    addPlayer("AAAAAAAA", "Al", "2026-06-14T10:00:00Z");   // +1
    addPlayer("AAAAAAAA", "Bo", "2026-06-13T10:00:00Z");   // 前一日之前:不算
    addEvents("AAAAAAAA", 1, 2, "2026-06-14T11:00:00Z");   // +2 聊天
    addEvents("AAAAAAAA", 3, 4, "2026-06-14T11:00:00Z", "system"); // 公告不算(聊天才算)
    expect(sql(`insert into room_stages (room_code, stage, start_seq, solved_seq, solved_at) values
      ('AAAAAAAA', 1, 1, 2, '2026-06-14T12:00:00Z'), ('AAAAAAAA', 2, 3, 4, '2026-06-13T12:00:00Z'), ('AAAAAAAA', 3, 5, 6, '2026-06-15T00:00:00Z')`).status).toBe(0); // +1
    ev("LOGIN_FAILED", "2026-06-14T01:00:00Z"); ev("RATE_LIMITED", "2026-06-14T02:00:00Z"); ev("CAPACITY", "2026-06-14T03:00:00Z"); // +3
    ev("ROOM_FULL", "2026-06-15T00:00:00Z"); // 隔日:不算
    expect((await summary()).worker_requests_est).toBe(7);
  });

  it("Storage 容量:同一個儲存路徑被多個版本共用時只算一次", async () => {
    const ins = (n: number) => sql(`insert into puzzle_media (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path)
      select id, ${n}, 'image', 'image/png', 600, repeat('a',64), repeat('b',64), 10, 10, 'alt', 'images/' || repeat('d',32) || '.png', '/media/' || repeat('d',32) || '.png'
      from (select id from puzzle_versions order by id limit 1) v`);
    expect(ins(1).status).toBe(0);
    expect(ins(2).status).toBe(0); // 同一版本的第 2 個排序、同一路徑
    const s = await summary();
    expect(sql("alter table puzzle_media disable trigger user; delete from puzzle_media where storage_path = 'images/' || repeat('d',32) || '.png'; alter table puzzle_media enable trigger user").status).toBe(0);
    expect(s.storage_bytes).toBe(600);
  });

  it("Realtime 訊息估計 = 當月累計、每則事件 × (1 + 房內玩家數);上月與隔日的事件不算", async () => {
    seedRoom("AAAAAAAA", "2026-05-20T10:00:00Z");
    addPlayer("AAAAAAAA", "Al", "2026-05-20T10:00:00Z");
    addPlayer("AAAAAAAA", "Bo", "2026-05-20T10:00:00Z");
    addEvents("AAAAAAAA", 1, 2, "2026-06-02T10:00:00Z");
    addEvents("AAAAAAAA", 3, 1, "2026-06-14T10:00:00Z", "system");
    addEvents("AAAAAAAA", 4, 5, "2026-05-31T23:59:59Z"); // 上個月
    addEvents("AAAAAAAA", 9, 5, "2026-06-15T00:00:00Z"); // 隔日(不含)
    const s = await summary();
    expect(s.realtime_messages_est).toBe(9); // 3 則事件 × (1 + 2 位玩家)
  });

  it("Realtime、資料庫、Storage 各自超過門檻就各自告警(用較小的上限驗證)", async () => {
    expect(sql("update app_config set value = to_jsonb(50) where name = 'usage_alert_percent'").status).toBe(0);
    seedRoom("AAAAAAAA", "2026-06-10T10:00:00Z");
    addEvents("AAAAAAAA", 1, 10, "2026-06-14T10:00:00Z");
    const s = await summary({ p_realtime_limit: 10, p_db_limit_bytes: 1000, p_storage_limit_bytes: 1000 });
    expect(keys(s)).toEqual(expect.arrayContaining(["realtime_messages", "db_size"]));
    expect(keys(s)).not.toContain("storage_size"); // 沒有媒體
    expect(sql(`insert into puzzle_media (puzzle_version_id, sort_order, kind, mime, bytes, sha256, source_sha256, width, height, alt_text, storage_path, publish_path)
      select id, 1, 'image', 'image/png', 600, repeat('a',64), repeat('b',64), 10, 10, 'alt', 'images/' || repeat('c',32) || '.png', '/media/' || repeat('c',32) || '.png' from puzzle_versions limit 1`).status).toBe(0);
    const s2 = await summary({ p_storage_limit_bytes: 1000 });
    expect(s2.storage_bytes).toBe(600);
    expect(s2.alerts.find((x: any) => x.key === "storage_size")).toMatchObject({ value: 600, limit: 1000 });
    expect(sql("alter table puzzle_media disable trigger user; delete from puzzle_media where storage_path = 'images/' || repeat('c',32) || '.png'; alter table puzzle_media enable trigger user").status).toBe(0);
  });
});
