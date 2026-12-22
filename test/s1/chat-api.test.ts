// 第 14 張(階段 2):聊天與同步端點(Worker → RPC,不經 Edge Function)。S1。
// AC-CHAT-01~07、AC-VAL-07、AC-SYNC-01~04、AC-SEC-04(伺服端不改寫內容)。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import path from "node:path";
import http from "node:http";
import { post, sql, stopRest, startRest, startExtraWorker, restUrl } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const err = (code: string) => ({ ok: false, error: { code } });
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const chat = (token: string | null, roomCode: string, content: unknown, extra: Record<string, unknown> = {}) =>
  post("/api/v1/chat", { roomCode, content, ...extra }, token ? as(token) : {});
const sync = (token: string | null, roomCode: string, afterSeq: unknown, extra: Record<string, unknown> = {}) =>
  post("/api/v1/sync", { roomCode, afterSeq, ...extra }, token ? as(token) : {});
const events = () => sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') from security_events order by created_at, id").out.split("\n").filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function eventsSettled(n: number) { let ev = events(); for (let i = 0; i < 25 && ev.length < n; i++) { await sleep(200); ev = events(); } return ev; }
const appendSystem = (room: string, text: string) => sql(`select public.append_room_event('${room}', 'system', null, null, '${text}')`);

let room: string, alice: string, bob: string;
beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  sql("truncate security_events");
  const c = await post("/api/v1/rooms", { themeId: "demo-castle", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  alice = cookieOf(c); room = (await c.json()).data.roomCode;
  const j = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Bob", pin: "73917391" });
  expect(j.status, await j.clone().text()).toBe(200);
  bob = cookieOf(j);
});

describe("發聊天(AC-CHAT-01、AC-VAL-07)", () => {
  it("發送者由 session 決定;回傳事件(序號、類型、暱稱、內容、ISO 時間)與最後序號", async () => {
    const res = await chat(alice, room, "  大家好  ");
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { ok, data } = await res.json();
    expect(ok).toBe(true);
    expect(data).toEqual({ event: { seq: 1, type: "chat", nickname: "Alice", content: "大家好", createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) }, lastSeq: 1 });
    const b = await (await chat(bob, room, "我是 Bob")).json();
    expect(b.data.event).toMatchObject({ seq: 2, nickname: "Bob" });
  });
  it("請求不能指定發送者:多餘欄位 → 400 INVALID_INPUT,不寫入", async () => {
    for (const extra of [{ nickname: "Bob" }, { playerId: "x" }, { seq: 5 }]) {
      const res = await chat(alice, room, "hi", extra);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(err("INVALID_INPUT"));
    }
    expect(sql("select count(*) from room_events").out).toBe("0");
  });
  it("房間代碼不分大小寫、容許空白", async () => {
    expect((await chat(alice, ` ${room.toLowerCase()} `, "hi")).status).toBe(200);
  });
  it("500 字剛好接受,501 字、空白、純空白、非字串、缺欄位 → 400 INVALID_INPUT 且不儲存", async () => {
    expect((await chat(alice, room, "字".repeat(500))).status).toBe(200);
    await sleep(1100);
    for (const bad of ["字".repeat(501), "", "   ", "\n\t", 123, null, ["a"], { a: 1 }, true]) {
      const res = await chat(bob, room, bad);
      expect(res.status, JSON.stringify(bad)?.slice(0, 20)).toBe(400);
      expect(await res.json()).toEqual(err("INVALID_INPUT"));
    }
    expect((await post("/api/v1/chat", { content: "hi" }, as(alice))).status).toBe(400);
    expect(sql("select count(*) from room_events").out).toBe("1");
  }, 30000);
  it("字數以字元(code point)計:500 個表情符號接受,501 個拒絕(與資料庫計法一致)", async () => {
    expect((await chat(alice, room, "😀".repeat(500))).status).toBe(200);
    await sleep(1100);
    expect((await chat(alice, room, "😀".repeat(501))).status).toBe(400);
  }, 30000);
  it("內容原樣保存與回傳(純文字,伺服端不改寫標記字元)", async () => {
    const text = `<img src=x onerror="alert(1)"> & <b>粗</b> '"`;
    const res = await chat(alice, room, text);
    expect((await res.json()).data.event.content).toBe(text);
    expect(sql("select content from room_events").out).toBe(text);
  });
  it("回應不含玩家識別、session 雜湊、IP", async () => {
    const text = await (await chat(alice, room, "hi")).text();
    expect(text).not.toMatch(/player_id|playerId|session|ip_hash/i);
    expect(text).not.toContain(alice);
  });
});

describe("身分(AC-CHAT-06)", () => {
  it("沒有 cookie → 401 INVALID_TOKEN(重複多次也絕不是 RATE_LIMITED),不寫入;記錄 INVALID_TOKEN 事件", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await chat(null, room, "hi");
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(err("INVALID_TOKEN"));
    }
    expect(sql("select count(*) from room_events").out).toBe("0");
    expect((await eventsSettled(3)).every((e) => e.startsWith("INVALID_TOKEN|"))).toBe(true);
  });
  it("別的房間的 session、不存在的房間 → 一律 INVALID_TOKEN(無法探測房間是否存在)", async () => {
    const other = (await (await post("/api/v1/rooms", { themeId: "demo-castle", nickname: "Zed", pin: "111100", turnstileToken: "valid-token" })).json()).data.roomCode;
    for (const code of [other, "ZZZZZZZZ"]) {
      const res = await chat(alice, code, "hi");
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(err("INVALID_TOKEN"));
    }
  });
  it("被新登入取代的舊 session → INVALID_TOKEN", async () => {
    const re = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Alice", pin: "004200" });
    const fresh = cookieOf(re);
    expect(await (await chat(alice, room, "舊的")).json()).toEqual(err("INVALID_TOKEN"));
    expect((await chat(fresh, room, "新的")).status).toBe(200);
  });
});

describe("頻率限制(AC-CHAT-03~05、07)", () => {
  it("1 秒內第二則 → 429 RATE_LIMITED,不儲存;過了 1 秒就接受;並記錄 RATE_LIMITED(含房間與暱稱鍵,不含內容)", async () => {
    expect((await chat(alice, room, "第一則")).status).toBe(200);
    const res = await chat(alice, room, "機密內容不應出現在事件");
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(err("RATE_LIMITED"));
    expect(sql("select count(*) from room_events").out).toBe("1");
    const ev = await eventsSettled(1);
    expect(ev).toEqual([`RATE_LIMITED|${room}|alice`]);
    expect(sql("select * from security_events").out).not.toContain("機密內容");
    await sleep(1100);
    expect((await chat(alice, room, "第三則")).status).toBe(200);
  }, 30000);
  it("範圍是玩家 × 房間:同房另一位玩家不受影響", async () => {
    expect((await chat(alice, room, "a")).status).toBe(200);
    expect((await chat(bob, room, "b")).status).toBe(200);
  });
  it("超過 500 字 → INVALID_INPUT 且不消耗額度:緊接著的有效訊息被接受", async () => {
    expect((await chat(alice, room, "x".repeat(501))).status).toBe(400);
    expect((await chat(alice, room, "有效")).status).toBe(200);
  });
  it("成功的聊天不記錄任何安全事件", async () => {
    await chat(alice, room, "hi");
    await sleep(700);
    expect(events()).toEqual([]);
  });
});

describe("輸入檢查先於資料庫(AC-CONC-02)", () => {
  it("資料庫停止時:無效輸入立即得到 400 INVALID_INPUT(沒有碰資料庫);有效輸入得到 503 UNAVAILABLE", async () => {
    stopRest();
    try {
      for (const bad of ["x".repeat(501), "", "   ", "\n\t", 123, null, "😀".repeat(501)]) {
        const res = await chat(alice, room, bad);
        expect(res.status, JSON.stringify(bad)?.slice(0, 12)).toBe(400);
        expect(await res.json()).toEqual(err("INVALID_INPUT"));
      }
      for (const bad of [-1, 1.5, "0", null, 2 ** 60]) expect((await sync(alice, room, bad)).status, String(bad)).toBe(400);
      // 對照:首尾有空白但去除後剛好 500 字是有效輸入 → 會往下走到資料庫(503),不是 400
      expect((await chat(alice, room, `  ${"a".repeat(500)}  `)).status).toBe(503);
      expect((await chat(alice, room, "有效")).status).toBe(503);
    } finally { startRest(); }
  }, 90000);
});

describe("資料庫回報的錯誤只有明確允許的才對外", () => {
  // 一個轉送到真實資料庫的代理:可以把指定 RPC 的回應換成假的錯誤。整組只啟動一次。
  const override: Record<string, string> = {};
  let proxy: http.Server, worker: { url: string; stop: () => void };
  beforeAll(async () => {
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const fn = req.url!.split("/").pop()!;
        res.setHeader("content-type", "application/json");
        if (override[fn]) { res.statusCode = 400; res.end(JSON.stringify({ message: override[fn] })); return; }
        try {
          const r = await fetch(`${restUrl()}/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json", apikey: String(req.headers.apikey), authorization: String(req.headers.authorization) }, body: Buffer.concat(chunks) });
          res.statusCode = r.status; res.end(await r.text());
        } catch { res.statusCode = 502; res.end("{}"); }
      });
    });
    await new Promise<void>((r) => proxy.listen(18980, "127.0.0.1", r));
    worker = await startExtraWorker(8813, ["--var", "REST_URL:http://127.0.0.1:18980"]);
  }, 120000);
  afterAll(() => { worker?.stop(); proxy?.close(); });
  const send = (pathName: string, body: unknown) => fetch(worker.url + pathName, {
    method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: worker.url, cookie: `__Host-session=${alice}` }, body: JSON.stringify(body),
  });
  const reset = () => { for (const k of Object.keys(override)) delete override[k]; };

  it("聊天:INVALID_TOKEN(等鎖期間 session 被取代)→ 401;RATE_LIMITED → 429;其他任何錯誤碼 → 500 INTERNAL,不洩漏內部訊息", async () => {
    for (const [msg, status, code] of [["app_error:INVALID_TOKEN", 401, "INVALID_TOKEN"], ["app_error:RATE_LIMITED", 429, "RATE_LIMITED"], ["app_error:ROOM_FULL", 500, "INTERNAL"], ["app_error:WHATEVER", 500, "INTERNAL"], ["boom: internal detail", 500, "INTERNAL"]] as const) {
      reset(); override.post_chat = msg;
      const res = await send("/api/v1/chat", { roomCode: room, content: "hi" });
      expect(res.status, msg).toBe(status);
      const text = await res.text();
      expect(JSON.parse(text), msg).toEqual(err(code));
      expect(text).not.toMatch(/internal detail|WHATEVER/);
    }
    reset();
  }, 60000);
  it("同步:INVALID_TOKEN → 401;其他任何錯誤碼 → 500 INTERNAL", async () => {
    for (const [msg, status, code] of [["app_error:INVALID_TOKEN", 401, "INVALID_TOKEN"], ["app_error:RATE_LIMITED", 500, "INTERNAL"], ["app_error:ROOM_NOT_FOUND", 500, "INTERNAL"]] as const) {
      reset(); override.sync_room = msg;
      const res = await send("/api/v1/sync", { roomCode: room, afterSeq: 0 });
      expect(res.status, msg).toBe(status);
      expect(await res.json(), msg).toEqual(err(code));
    }
    reset();
  }, 60000);
});

describe("同步(AC-SYNC-01~04)", () => {
  it("依序號遞增回傳聊天與系統公告;房間狀態含目前題目;不含答案;no-store", async () => {
    await chat(alice, room, "一"); appendSystem(room, "公告"); await chat(bob, room, "二");
    const res = await sync(alice, room, 0);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { data } = await res.json();
    expect(data.events.map((e: any) => [e.seq, e.type, e.nickname, e.content])).toEqual([[1, "chat", "Alice", "一"], [2, "system", null, "公告"], [3, "chat", "Bob", "二"]]);
    for (const e of data.events) expect(e.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(data.lastSeq).toBe(3);
    expect(data.hasMore).toBe(false);
    expect(data.room).toMatchObject({ roomCode: room, status: "active", progress: 1, total: 5, lastSeq: 3 });
    expect(typeof data.room.question).toBe("string");
    expect(JSON.stringify(data)).not.toMatch(/answer|player_id|session/i);
  });
  it("只回序號大於 afterSeq 的事件;無新事件 → 空陣列、lastSeq 不變", async () => {
    await chat(alice, room, "一"); await chat(bob, room, "二");
    expect((await (await sync(alice, room, 1)).json()).data.events.map((e: any) => e.seq)).toEqual([2]);
    expect((await (await sync(alice, room, 2)).json()).data).toMatchObject({ events: [], lastSeq: 2, hasMore: false });
  });
  it("超過 100 則只回前 100 則並可續取", async () => {
    sql(`do $$ begin for i in 1..150 loop perform public.append_room_event('${room}', 'system', null, null, 'e' || i); end loop; end $$`);
    const p1 = (await (await sync(alice, room, 0)).json()).data;
    expect(p1.events.length).toBe(100);
    expect(p1).toMatchObject({ lastSeq: 100, hasMore: true });
    const p2 = (await (await sync(alice, room, p1.lastSeq)).json()).data;
    expect(p2.events.length).toBe(50);
    expect(p2).toMatchObject({ lastSeq: 150, hasMore: false });
  });
  it("客戶端序號大於房間序號:改為讀取確認,回報伺服端真實的最後序號", async () => {
    await chat(alice, room, "一");
    expect((await (await sync(alice, room, 999)).json()).data).toMatchObject({ events: [], lastSeq: 1 });
  });
  it("無 cookie、別的房間的 session、被取代的 session → 401 INVALID_TOKEN,回應不含任何房間資料", async () => {
    await chat(alice, room, "本房的話");
    const other = (await (await post("/api/v1/rooms", { themeId: "demo-castle", nickname: "Zed", pin: "111100", turnstileToken: "valid-token" })).json()).data.roomCode;
    for (const [t, r] of [[null, room], [alice, other], [alice, "ZZZZZZZZ"]] as const) {
      const res = await sync(t, r, 0);
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual(err("INVALID_TOKEN"));
      expect(text).not.toMatch(/本房的話|question|events/);
    }
  });
  it.each([["負數", -1], ["小數", 1.5], ["字串", "0"], ["null", null], ["太大", 2 ** 60], ["NaN 字串", "NaN"]])("afterSeq %s → 400 INVALID_INPUT", async (_n, v) => {
    const res = await sync(alice, room, v);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(err("INVALID_INPUT"));
  });
  it("多餘欄位與缺少欄位 → 400", async () => {
    expect((await sync(alice, room, 0, { limit: 5 })).status).toBe(400);
    expect((await post("/api/v1/sync", { roomCode: room }, as(alice))).status).toBe(400);
  });
  it("同步不寫入任何資料(不產生事件、不改房間)", async () => {
    await chat(alice, room, "一");
    const snap = () => sql("select last_seq || '/' || last_activity_at || '/' || (select count(*) from room_events) from rooms").out;
    const before = snap();
    for (let i = 0; i < 3; i++) await sync(bob, room, 0);
    expect(snap()).toBe(before);
    await sleep(600);
    expect(events()).toEqual([]);
  });
  it("資料庫停止 → 503 UNAVAILABLE(失敗關閉,不洩漏內部訊息)", async () => {
    stopRest();
    try {
      const res = await sync(alice, room, 0);
      expect(res.status).toBe(503); // 連 session 解析都需要資料庫:不能因為資料庫故障就把人當成「已登出」
      expect(await res.json()).toEqual(err("UNAVAILABLE"));
    } finally { startRest(); }
  }, 60000);
});
