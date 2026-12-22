// 第 21 張(階段 2):容量與聊天上限在 Worker 端點的行為。S1。
// AC-CAP-02(對外 503 CAPACITY、不發 cookie、不寫入)、AC-CAP-04(CAPACITY 事件不含房間代碼;ROOM_FULL 事件仍分開記錄)、
// AC-CHAT-10(聊天額滿 → 503 CAPACITY)、完成定義(把 max_active_rooms 調成 1,第二個建房 CAPACITY;調回後恢復)。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { post, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const GOOD = { themeId: "demo-castle", nickname: "小明", pin: "73917391", turnstileToken: "valid-token" };
const createRoom = (over: Record<string, unknown> = {}) => post("/api/v1/rooms", { ...GOOD, ...over });
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const CAP = { ok: false, error: { code: "CAPACITY" } };
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions) || ',' || (select count(*) from room_events)").out;
const events = () => sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') from security_events order by created_at, id").out.split("\n").filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function eventsSettled(n: number) { let ev = events(); for (let i = 0; i < 25 && ev.length < n; i++) { await sleep(200); ev = events(); } return ev; }
const DEFAULTS: Record<string, number> = { max_active_rooms: 40, max_room_creations_per_hour: 60 };
const setCfg = (name: string, v: number) => expect(sql(`update app_config set value = '${v}'::jsonb where name = '${name}'`).status).toBe(0);

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(() => { expect(sql("truncate rooms cascade").status).toBe(0); sql("truncate security_events"); });
afterEach(() => { for (const [k, v] of Object.entries(DEFAULTS)) setCfg(k, v); });

describe("建房額滿(AC-CAP-02、AC-CAP-04)", () => {
  it("額滿 → 503 CAPACITY、沒有 cookie、不寫入任何資料;記錄一筆 CAPACITY 事件且不含房間代碼", async () => {
    expect((await createRoom()).status).toBe(200);
    setCfg("max_room_creations_per_hour", 1);
    const before = counts();
    sql("truncate security_events");
    const res = await createRoom({ nickname: "小華" });
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(CAP);
    expect(counts()).toBe(before);
    const ev = await eventsSettled(1);
    expect(ev).toEqual(["CAPACITY||"]); // 沒有房間代碼、也沒有暱稱鍵
  });
  it("完成定義:max_active_rooms 調成 1,第二個建房 CAPACITY;調回後立即恢復", async () => {
    setCfg("max_active_rooms", 1);
    expect((await createRoom()).status).toBe(200);
    expect(await (await createRoom({ nickname: "小華" })).json()).toEqual(CAP);
    setCfg("max_active_rooms", 40);
    expect((await createRoom({ nickname: "小華" })).status).toBe(200);
  });
  it("房間人數已滿的拒絕仍記錄為 ROOM_FULL(與 CAPACITY 分開)", async () => {
    const c = await createRoom();
    const room = (await c.json()).data.roomCode;
    for (let i = 2; i <= 8; i++) expect((await post("/api/v1/rooms/join", { roomCode: room, nickname: `P${i}`, pin: "73917391" })).status).toBe(200);
    sql("truncate security_events");
    const res = await post("/api/v1/rooms/join", { roomCode: room, nickname: "第九位", pin: "73917391" });
    expect(await res.json()).toEqual({ ok: false, error: { code: "ROOM_FULL" } });
    const ev = await eventsSettled(1);
    expect(ev.length).toBe(1);
    expect(ev[0].startsWith(`ROOM_FULL|${room}|`)).toBe(true);
  }, 60000);
});

describe("聊天額滿(AC-CHAT-10)", () => {
  it("房間聊天事件達上限 → 503 CAPACITY、不寫入;別的房間不受影響", async () => {
    const a = await createRoom();
    const room = (await a.json()).data.roomCode; const alice = cookieOf(a);
    const b = await createRoom({ nickname: "Zed" });
    const room2 = (await b.json()).data.roomCode; const zed = cookieOf(b);
    sql(`update rooms set chat_event_count = 2000 where room_code = '${room}'`);
    const before = counts();
    const res = await post("/api/v1/chat", { roomCode: room, content: "太多了" }, as(alice));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(CAP);
    expect(counts()).toBe(before);
    expect((await post("/api/v1/chat", { roomCode: room2, content: "別的房間" }, as(zed))).status).toBe(200);
  });
});
