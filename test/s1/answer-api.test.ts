// 第 15 張(階段 2):答題端點(Worker → RPC)。S1。
// AC-ANS-01~10(端點層)、AC-VAL(答案輸入)、AC-JOIN-06(破關後加入)、AC-SEC-04(答案不離開資料庫)。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { post, sql, stopRest, startRest, startExtraWorker, restUrl } from "../support/stack";
import { resetContent, runImport, makePacks, packYaml } from "../s2/helpers";

const err = (code: string) => ({ ok: false, error: { code } });
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const answer = (token: string | null, roomCode: string, progress: unknown, text: unknown, extra: Record<string, unknown> = {}) =>
  post("/api/v1/answer", { roomCode, progress, answer: text, ...extra }, token ? as(token) : {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const events = () => sql("select event_type || '|' || coalesce(room_code,'') || '|' || coalesce(nickname_key,'') from security_events order by created_at, id").out.split("\n").filter(Boolean);
async function eventsSettled(n: number) { let ev = events(); for (let i = 0; i < 25 && ev.length < n; i++) { await sleep(200); ev = events(); } return ev; }
const roomRow = (room: string) => sql(`select progress || '/' || last_seq from rooms where room_code = '${room}'`).out;
const SECRETS = ["zebra-9917", "mango-44", "kiwi 77", "kiwi"];
const noSecrets = (text: string, label: string) => { for (const s of SECRETS) expect(text.toLowerCase(), `${label} 含 ${s}`).not.toContain(s); };

let room: string, alice: string, bob: string;
beforeAll(() => {
  resetContent();
  const dir = makePacks({ "leak-test": packYaml({ id: "leak-test", mode: "random", pick: 3, puzzles: [
    { id: "p1", q: '"第一題"', a: '"zebra-9917"' }, { id: "p2", q: '"第二題"', a: '"mango-44"' }, { id: "p3", q: '"第三題"', a: '"kiwi 77"' },
  ] }) });
  expect(runImport(dir).status).toBe(0);
});
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  sql("truncate security_events");
  const c = await post("/api/v1/rooms", { themeId: "leak-test", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  alice = cookieOf(c); room = (await c.json()).data.roomCode;
  expect(sql(`update rooms set puzzle_version_ids = (select array_agg(id order by puzzle_id) from puzzle_versions where puzzle_id in ('p1','p2','p3')) where room_code = '${room}'`).status).toBe(0);
  const j = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Bob", pin: "73917391" });
  bob = cookieOf(j);
});

describe("答對(AC-ANS-02、08、09)", () => {
  it("進度加 1,公告由 session 解析暱稱;回應含 result、新房間狀態(新一關題目)、公告事件與最後序號;no-store", async () => {
    const res = await answer(bob, room, 1, "zebra-9917");
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { ok, data } = await res.json();
    expect(ok).toBe(true);
    expect(data.result).toBe("correct");
    expect(data.room).toMatchObject({ roomCode: room, status: "active", progress: 2, total: 3, question: "第二題", lastSeq: 1 });
    expect(data.event).toEqual({ seq: 1, type: "system", nickname: null, content: "Bob 答對了,進入第 2 關", createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) });
    expect(data.lastSeq).toBe(1);
  });
  it("房間代碼不分大小寫、容許空白;答案經正規化(全形、大小寫、空白)", async () => {
    const res = await answer(alice, ` ${room.toLowerCase()} `, 1, "  ＺＥＢＲＡ-９９１７ ");
    expect((await res.json()).data.result).toBe("correct");
  });
  it("答對最後一題:房間破關(進度超過題目總數、沒有目前題目);之後加入者立即看到破關狀態", async () => {
    sql(`update rooms set progress = 3 where room_code = '${room}'`);
    const res = await answer(alice, room, 3, "kiwi 77");
    const { data } = await res.json();
    expect(data.room).toMatchObject({ status: "solved", progress: 4, total: 3, question: null });
    expect(data.event.content).toBe("Alice 答對了,全部關卡完成!");
    const late = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Carol", pin: "55667788" });
    expect((await late.json()).data.room).toMatchObject({ status: "solved", progress: 4, question: null });
  });
  it("換關後同步看得到公告(序號與房間最後序號一致)", async () => {
    await answer(alice, room, 1, "zebra-9917");
    const sync = (await (await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(bob))).json()).data;
    expect(sync.events.map((e: any) => [e.seq, e.type, e.content])).toEqual([[1, "system", "Alice 答對了,進入第 2 關"]]);
    expect(sync.room).toMatchObject({ progress: 2, lastSeq: 1 });
    expect(sync.lastSeq).toBe(1);
  });
});

describe("答錯與過期(AC-ANS-03、04)", () => {
  it("答錯:result 為 wrong,進度與序號不變,沒有公告事件", async () => {
    const res = await answer(alice, room, 1, "完全不對");
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.result).toBe("wrong");
    expect(data.event).toBeUndefined();
    expect(data.room).toMatchObject({ progress: 1, lastSeq: 0 });
    expect(roomRow(room)).toBe("1/0");
    expect(sql("select count(*) from room_events").out).toBe("0");
  });
  it("提交時所見進度已落後:result 為 stale,回目前房間狀態,不評分、不改變任何東西(即使答案是新題目的答案)", async () => {
    await answer(alice, room, 1, "zebra-9917");
    const before = roomRow(room);
    const res = await answer(bob, room, 1, "mango-44");
    const { data } = await res.json();
    expect(data.result).toBe("stale");
    expect(data.room).toMatchObject({ progress: 2, question: "第二題" });
    expect(roomRow(room)).toBe(before);
  });
});

describe("並行(AC-ANS-05)", () => {
  it("兩位玩家同時送出正確答案:只前進一關(一個 correct、一個 stale),只有一則公告", async () => {
    const rs = await Promise.all([answer(alice, room, 1, "zebra-9917"), answer(bob, room, 1, "zebra-9917")]);
    const results = (await Promise.all(rs.map((r) => r.json()))).map((j) => j.data.result).sort();
    expect(results).toEqual(["correct", "stale"]);
    expect(roomRow(room)).toBe("2/1");
    expect(sql("select count(*) from room_events where kind = 'system'").out).toBe("1");
  }, 30000);
});

describe("頻率限制(AC-ANS-06)", () => {
  it("2 秒內第二次提交 → 429 RATE_LIMITED,即使正確也不評分;記錄 RATE_LIMITED(含房間與暱稱鍵,不含答案);過了 2 秒就接受", async () => {
    expect((await (await answer(alice, room, 1, "錯誤一")).json()).data.result).toBe("wrong");
    const res = await answer(alice, room, 1, "zebra-9917");
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual(err("RATE_LIMITED"));
    expect(roomRow(room)).toBe("1/0");
    expect(await eventsSettled(1)).toEqual([`RATE_LIMITED|${room}|alice`]);
    noSecrets(sql("select * from security_events").out, "security_events");
    await sleep(2100);
    expect((await (await answer(alice, room, 1, "zebra-9917")).json()).data.result).toBe("correct");
  }, 30000);
  it("答題與聊天的限制各自獨立", async () => {
    expect((await post("/api/v1/chat", { roomCode: room, content: "hi" }, as(alice))).status).toBe(200);
    expect((await answer(alice, room, 1, "錯")).status).toBe(200);
  });
  it("無效輸入不消耗額度:空答案之後緊接著的有效提交被接受", async () => {
    expect((await answer(alice, room, 1, "   ")).status).toBe(400);
    expect((await answer(alice, room, 1, "zebra-9917")).status).toBe(200);
  });
  it("成功的答題與答錯都不記錄安全事件", async () => {
    await answer(alice, room, 1, "錯");
    await answer(bob, room, 1, "zebra-9917");
    await sleep(700);
    expect(events()).toEqual([]);
  });
});

describe("輸入檢查(AC-ANS-07、AC-CONC-02)", () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["缺少房間代碼", { roomCode: undefined }], ["進度 0", { progress: 0 }], ["進度負數", { progress: -1 }], ["進度小數", { progress: 1.5 }],
    ["進度是字串", { progress: "1" }], ["進度 null", { progress: null }], ["進度太大", { progress: 2 ** 60 }],
    ["答案空字串", { answer: "" }], ["答案純空白", { answer: "  \n\t " }], ["答案超過 200 字", { answer: "字".repeat(201) }],
    ["答案不是字串", { answer: 40 }], ["答案是陣列", { answer: ["40"] }], ["答案 null", { answer: null }],
    ["多餘欄位 nickname", { nickname: "Bob" }], ["多餘欄位 seq", { seq: 1 }],
  ];
  const body = (over: Record<string, unknown>) => ({ roomCode: room, progress: 1, answer: "zebra-9917", ...over });
  it.each(bad)("%s → 400 INVALID_INPUT,進度不變", async (_n, over) => {
    const res = await post("/api/v1/answer", body(over), as(alice));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(err("INVALID_INPUT"));
    expect(roomRow(room)).toBe("1/0");
  });
  it("答案剛好 200 字可以送出(評分為答錯);200 個表情符號也算 200 字", async () => {
    expect((await (await answer(alice, room, 1, "字".repeat(200))).json()).data.result).toBe("wrong");
    await sleep(2100);
    expect((await (await answer(alice, room, 1, "😀".repeat(200))).json()).data.result).toBe("wrong");
    await sleep(2100);
    expect((await answer(alice, room, 1, "😀".repeat(201))).status).toBe(400);
  }, 30000);
  it("資料庫停止時:無效輸入立即得到 400(沒有碰資料庫);有效輸入得到 503", async () => {
    stopRest();
    try {
      for (const [name, over] of bad) expect((await post("/api/v1/answer", body(over), as(alice))).status, name).toBe(400);
      expect((await answer(alice, room, 1, `  ${"a".repeat(200)}  `)).status).toBe(503); // 去空白後剛好 200 字:有效
      expect((await answer(alice, room, 1, "zebra-9917")).status).toBe(503);
    } finally { startRest(); }
  }, 120000);
});

describe("身分(AC-ANS-07)", () => {
  it("沒有 cookie → 401 INVALID_TOKEN(重複也絕不是 RATE_LIMITED),進度不變", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await answer(null, room, 1, "zebra-9917");
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(err("INVALID_TOKEN"));
    }
    expect(roomRow(room)).toBe("1/0");
  });
  it("別的房間的 session、不存在的房間 → INVALID_TOKEN;被新登入取代的舊 session → INVALID_TOKEN", async () => {
    const other = (await (await post("/api/v1/rooms", { themeId: "leak-test", nickname: "Zed", pin: "111100", turnstileToken: "valid-token" })).json()).data.roomCode;
    for (const code of [other, "ZZZZZZZZ"]) expect(await (await answer(alice, code, 1, "zebra-9917")).json()).toEqual(err("INVALID_TOKEN"));
    const fresh = cookieOf(await post("/api/v1/rooms/join", { roomCode: room, nickname: "Alice", pin: "004200" }));
    expect(await (await answer(alice, room, 1, "zebra-9917")).json()).toEqual(err("INVALID_TOKEN"));
    expect((await answer(fresh, room, 1, "zebra-9917")).status).toBe(200);
  });
});

describe("答案從不離開資料庫(AC-ANS-10)", () => {
  it("答對、答錯、過期、被限制、各種錯誤、同步、加入的回應都不含任何標準答案", async () => {
    const texts: Array<[string, string]> = [];
    const keep = async (label: string, r: Response) => texts.push([label, await r.text()]);
    await keep("答錯", await answer(alice, room, 1, "錯誤的答案"));
    await keep("被限制", await answer(alice, room, 1, "zebra-9917"));
    await sleep(2100);
    await keep("答對", await answer(alice, room, 1, "zebra-9917"));
    await keep("過期", await answer(bob, room, 1, "mango-44"));
    await keep("無 session", await answer(null, room, 1, "zebra-9917"));
    await keep("空答案", await answer(alice, room, 2, ""));
    await keep("同步", await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(bob)));
    sql(`update rooms set progress = 3 where room_code = '${room}'`);
    await keep("破關", await answer(bob, room, 3, "kiwi 77"));
    await keep("破關後再提交", await answer(bob, room, 4, "kiwi 77"));
    await keep("加入", await post("/api/v1/rooms/join", { roomCode: room, nickname: "Dave", pin: "99998888" }));
    for (const [label, text] of texts) noSecrets(text, label);
    noSecrets(sql("select coalesce(string_agg(t::text,'|'),'') from room_events t").out, "room_events");
    expect(texts.length).toBe(10);
  }, 60000);
});

describe("資料庫回報的錯誤只有明確允許的才對外", () => {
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
    await new Promise<void>((r) => proxy.listen(18981, "127.0.0.1", r));
    worker = await startExtraWorker(8814, ["--var", "REST_URL:http://127.0.0.1:18981"]);
  }, 120000);
  afterAll(() => { worker?.stop(); proxy?.close(); });
  it("INVALID_TOKEN → 401;RATE_LIMITED → 429;INVALID_INPUT → 400;其他任何錯誤碼 → 500 INTERNAL,不洩漏內部訊息", async () => {
    for (const [msg, status, code] of [["app_error:INVALID_TOKEN", 401, "INVALID_TOKEN"], ["app_error:RATE_LIMITED", 429, "RATE_LIMITED"], ["app_error:INVALID_INPUT", 400, "INVALID_INPUT"], ["app_error:ROOM_FULL", 500, "INTERNAL"], ["app_error:WHATEVER", 500, "INTERNAL"], ["boom: internal detail zebra-9917", 500, "INTERNAL"]] as const) {
      for (const k of Object.keys(override)) delete override[k];
      override.submit_answer = msg;
      const res = await fetch(`${worker.url}/api/v1/answer`, {
        method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: worker.url, cookie: `__Host-session=${alice}` },
        body: JSON.stringify({ roomCode: room, progress: 1, answer: "x" }),
      });
      expect(res.status, msg).toBe(status);
      const text = await res.text();
      expect(JSON.parse(text), msg).toEqual(err(code));
      expect(text).not.toMatch(/internal detail|WHATEVER|zebra/);
    }
  }, 60000);
});
