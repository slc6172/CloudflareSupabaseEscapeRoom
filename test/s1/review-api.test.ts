// 第 16 張(階段 2):關卡回顧端點(Worker → RPC)。S1。
// AC-PROG-03(solvedStages)、AC-PROG-04、AC-PROG-05、AC-ANS-10(不含答案)、AC-CONC-03(唯讀)。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { post, sql, stopRest, startRest, startExtraWorker, restUrl } from "../support/stack";
import { resetContent, runImport, makePacks, packYaml } from "../s2/helpers";

const err = (code: string) => ({ ok: false, error: { code } });
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const review = (token: string | null, roomCode: string, stage: unknown, extra: Record<string, unknown> = {}) =>
  post("/api/v1/stage-review", { roomCode, stage, ...extra }, token ? as(token) : {});
const answer = (token: string, roomCode: string, progress: number, text: string) => post("/api/v1/answer", { roomCode, progress, answer: text }, as(token));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SECRETS = ["zebra-9917", "mango-44", "kiwi 77", "kiwi"];
const noSecrets = (text: string, label: string) => { for (const s of SECRETS) expect(text.toLowerCase(), `${label} 含 ${s}`).not.toContain(s); };

let room: string, alice: string, bob: string;
/** 討論後答對目前這關(兩位玩家的聊天要間隔 1 秒以上、答題要間隔 2 秒以上,所以直接清掉計時窗)。 */
async function solve(stage: number, text: string, chats: Array<[string, string]>) {
  for (const [token, content] of chats) {
    sql("update players set last_chat_at = null, last_answer_at = null");
    expect((await post("/api/v1/chat", { roomCode: room, content }, as(token))).status).toBe(200);
  }
  sql("update players set last_answer_at = null");
  expect((await (await answer(alice, room, stage, text)).json()).data.result).toBe("correct");
}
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
  alice = cookieOf(c); room = (await c.json()).data.roomCode;
  expect(sql(`update rooms set puzzle_version_ids = (select array_agg(id order by puzzle_id) from puzzle_versions where puzzle_id in ('p1','p2','p3')) where room_code = '${room}'`).status).toBe(0);
  bob = cookieOf(await post("/api/v1/rooms/join", { roomCode: room, nickname: "Bob", pin: "73917391" }));
});

describe("已解關卡清單(AC-PROG-03)", () => {
  it("房間狀態帶 solvedStages:建房、加入、恢復、同步、答題的回應都有;未解為空、進度 P 為 1 到 P−1、破關為全部", async () => {
    const stateOf = async (res: Response) => (await res.json()).data.room;
    expect((await stateOf(await post("/api/v1/session/resume", {}, as(alice)))).solvedStages).toEqual([]);
    await solve(1, "zebra-9917", [[alice, "討論一"]]);
    expect((await stateOf(await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(bob)))).solvedStages).toEqual([1]);
    expect((await stateOf(await post("/api/v1/session/resume", {}, as(alice)))).solvedStages).toEqual([1]);
    const joinRes = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Carol", pin: "55667788" });
    expect((await joinRes.json()).data.room.solvedStages).toEqual([1]);
    await solve(2, "mango-44", []);
    sql("update players set last_answer_at = null");
    const last = await (await answer(alice, room, 3, "kiwi 77")).json();
    expect(last.data.room).toMatchObject({ status: "solved", solvedStages: [1, 2, 3] });
    const created = await post("/api/v1/rooms", { themeId: "leak-test", nickname: "Zed", pin: "111100", turnstileToken: "valid-token" });
    expect((await created.json()).data.room.solvedStages).toEqual([]);
  }, 60000);
});

describe("回顧已解的關卡(AC-PROG-04)", () => {
  it("回傳關卡編號、該關題目、該關討論期間的聊天(只含聊天)與 truncated;no-store;事件欄位為 camelCase", async () => {
    await solve(1, "zebra-9917", [[alice, "第一關:想法一"], [bob, "第一關:想法二"]]);
    await solve(2, "mango-44", [[bob, "第二關:討論"]]);
    const res = await review(bob, room, 1);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { ok, data } = await res.json();
    expect(ok).toBe(true);
    expect(data).toEqual({
      stage: 1, question: "第一題", truncated: false,
      media: [], // 第 19 張:沒有附圖的關卡回傳空陣列(不是 null、不缺欄位)
      events: [
        { seq: 1, type: "chat", nickname: "Alice", content: "第一關:想法一", createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) },
        { seq: 2, type: "chat", nickname: "Bob", content: "第一關:想法二", createdAt: expect.any(String) },
      ],
    });
    const two = (await (await review(alice, room, 2)).json()).data;
    expect(two.question).toBe("第二題");
    expect(two.events.map((e: any) => e.content)).toEqual(["第二關:討論"]);
  });
  it("房間代碼不分大小寫、容許空白", async () => {
    await solve(1, "zebra-9917", []);
    expect((await review(alice, ` ${room.toLowerCase()} `, 1)).status).toBe(200);
  });
  it("回顧是唯讀:不寫入任何資料、不記錄任何安全事件", async () => {
    await solve(1, "zebra-9917", [[alice, "討論"]]);
    const snap = () => sql("select last_seq || '/' || last_activity_at || '/' || (select count(*) from room_events) || '/' || (select string_agg(coalesce(last_chat_at::text,'-') || coalesce(last_answer_at::text,'-'), ',' order by nickname) from players) from rooms").out;
    const before = snap();
    for (let i = 0; i < 3; i++) await review(bob, room, 1);
    expect(snap()).toBe(before);
    await sleep(700);
    expect(sql("select count(*) from security_events").out).toBe("0");
  }, 30000);
});

describe("未解的關卡與輸入(AC-PROG-05、AC-CONC-02)", () => {
  it("尚未解開的關卡 → 400 INVALID_INPUT(有有效 session);目前進行中的關也一樣", async () => {
    for (const stage of [1, 2, 3, 99]) {
      const res = await review(alice, room, stage);
      expect(res.status, String(stage)).toBe(400);
      expect(await res.json()).toEqual(err("INVALID_INPUT"));
    }
    await solve(1, "zebra-9917", []);
    expect((await review(alice, room, 2)).status).toBe(400); // 目前進行中的關
    expect((await review(alice, room, 1)).status).toBe(200);
  });
  const bad: Array<[string, Record<string, unknown>]> = [
    ["缺少房間代碼", { roomCode: undefined }], ["缺少關卡編號", { stage: undefined }], ["關卡 0", { stage: 0 }], ["關卡負數", { stage: -1 }],
    ["關卡小數", { stage: 1.5 }], ["關卡是字串", { stage: "1" }], ["關卡 null", { stage: null }], ["關卡太大", { stage: 2 ** 60 }],
    ["多餘欄位 answer", { answer: "x" }], ["多餘欄位 nickname", { nickname: "Bob" }],
  ];
  it.each(bad)("%s → 400 INVALID_INPUT", async (_n, over) => {
    const res = await post("/api/v1/stage-review", { roomCode: room, stage: 1, ...over }, as(alice));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(err("INVALID_INPUT"));
  });
  it("資料庫停止時:格式無效的輸入立即得到 400(沒有碰資料庫);格式有效的得到 503", async () => {
    stopRest();
    try {
      for (const [name, over] of bad) expect((await post("/api/v1/stage-review", { roomCode: room, stage: 1, ...over }, as(alice))).status, name).toBe(400);
      expect((await review(alice, room, 1)).status).toBe(503);
    } finally { startRest(); }
  }, 120000);
  it("沒有 cookie → 401 INVALID_TOKEN(重複也一樣),回應不含任何房間資料", async () => {
    await solve(1, "zebra-9917", [[alice, "本房的話"]]);
    for (let i = 0; i < 2; i++) {
      const res = await review(null, room, 1);
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual(err("INVALID_TOKEN"));
      expect(text).not.toMatch(/本房的話|question|events/);
    }
  });
  it("別的房間的 session、不存在的房間、被新登入取代的舊 session → INVALID_TOKEN", async () => {
    await solve(1, "zebra-9917", []);
    const other = (await (await post("/api/v1/rooms", { themeId: "leak-test", nickname: "Zed", pin: "111100", turnstileToken: "valid-token" })).json()).data.roomCode;
    for (const code of [other, "ZZZZZZZZ"]) expect(await (await review(alice, code, 1)).json()).toEqual(err("INVALID_TOKEN"));
    const fresh = cookieOf(await post("/api/v1/rooms/join", { roomCode: room, nickname: "Alice", pin: "004200" }));
    expect(await (await review(alice, room, 1)).json()).toEqual(err("INVALID_TOKEN"));
    expect((await review(fresh, room, 1)).status).toBe(200);
  });
});

describe("回顧不含答案(AC-ANS-10)", () => {
  it("逐關回顧(含破關後)與各種錯誤的回應都不含任何標準答案", async () => {
    await solve(1, "zebra-9917", [[alice, "這題好難"]]);
    await solve(2, "mango-44", [[bob, "找到線索了"]]);
    sql("update players set last_answer_at = null");
    await answer(alice, room, 3, "kiwi 77");
    const texts: Array<[string, string]> = [];
    for (const stage of [1, 2, 3, 4, 0]) texts.push([`第 ${stage} 關`, await (await review(alice, room, stage)).text()]);
    texts.push(["無 session", await (await review(null, room, 1)).text()]);
    for (const [label, text] of texts) noSecrets(text, label);
    expect(texts.length).toBe(6);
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
    await new Promise<void>((r) => proxy.listen(18982, "127.0.0.1", r));
    worker = await startExtraWorker(8815, ["--var", "REST_URL:http://127.0.0.1:18982"]);
  }, 120000);
  afterAll(() => { worker?.stop(); proxy?.close(); });
  it("INVALID_INPUT → 400;INVALID_TOKEN → 401;其他任何錯誤碼(含 INTERNAL、RATE_LIMITED)→ 500 INTERNAL,不洩漏內部訊息", async () => {
    for (const [msg, status, code] of [["app_error:INVALID_INPUT", 400, "INVALID_INPUT"], ["app_error:INVALID_TOKEN", 401, "INVALID_TOKEN"], ["app_error:INTERNAL", 500, "INTERNAL"], ["app_error:RATE_LIMITED", 500, "INTERNAL"], ["boom: internal detail", 500, "INTERNAL"]] as const) {
      for (const k of Object.keys(override)) delete override[k];
      override.get_stage_review = msg;
      const res = await fetch(`${worker.url}/api/v1/stage-review`, {
        method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: worker.url, cookie: `__Host-session=${alice}` },
        body: JSON.stringify({ roomCode: room, stage: 1 }),
      });
      expect(res.status, msg).toBe(status);
      const text = await res.text();
      expect(JSON.parse(text), msg).toEqual(err(code));
      expect(text).not.toMatch(/internal detail/);
    }
  }, 60000);
});
