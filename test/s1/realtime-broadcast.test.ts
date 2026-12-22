// 第 17 張(S1,資料庫端):事件由 RPC 在交易內經 realtime.send 廣播,完整 payload;訂閱政策。
// AC-CHAT-11、AC-ANS-11、AC-NEW-02(資料庫端)、AC-SEC-11(政策)、事件 payload 不含祕密。
// 說明:本機沒有 Realtime 伺服器,測試用 scripts/test-stubs.sql 的替身 realtime.send(把訊息寫進 realtime.messages,
// 失敗只發警告);「訊息確實遞送給 WebSocket 訂閱者」由第 01 張 P1 實測與 staging 驗證涵蓋。
import { describe, it, expect, beforeEach } from "vitest";
import { post, sql } from "../support/stack";
import { resetContent, runImport, makePacks, packYaml } from "../s2/helpers";

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const clearRates = () => sql("update players set last_answer_at = null, last_chat_at = null");

const PUZZLES = [
  { id: "rt-a", serial: 10, q: "第一題", a: "ans-one" },
  { id: "rt-b", serial: 20, q: "第二題", a: "ans-two" },
];
beforeEach(() => {
  resetContent();
  const text = packYaml({ id: "rt-demo", mode: "sequential", pick: null, puzzles: PUZZLES.map((p) => ({ id: p.id, q: `"${p.q}"`, a: `"${p.a}"`, extra: `    serial: ${p.serial}` })) });
  expect(runImport(makePacks({ rt: text })).status).toBe(0);
  expect(sql("truncate rooms cascade").status).toBe(0);
  expect(sql("truncate realtime.messages").status).toBe(0);
});

async function newRoom(nick = "Alice", pin = "004200") {
  const c = await post("/api/v1/rooms", { themeId: "rt-demo", nickname: nick, pin, turnstileToken: "valid-token" });
  const text = await c.text();
  expect(c.status, text).toBe(200);
  const code = JSON.parse(text).data.roomCode as string;
  return { token: cookieOf(c), code, roomId: sql(`select room_id from rooms where room_code = '${code}'`).out };
}
const join = async (code: string, nick: string, pin: string) => {
  const j = await post("/api/v1/rooms/join", { roomCode: code, nickname: nick, pin });
  expect(j.status, await j.clone().text()).toBe(200);
  return cookieOf(j);
};
const chat = async (token: string, code: string, content: string) => { clearRates(); return post("/api/v1/chat", { roomCode: code, content }, as(token)); };
const answer = async (token: string, code: string, progress: number, text: string) => { clearRates(); return (await (await post("/api/v1/answer", { roomCode: code, progress, answer: text }, as(token))).json()).data; };
const messages = (): Array<{ topic: string; event: string; private: boolean; extension: string; payload: any }> =>
  JSON.parse(sql("select coalesce(json_agg(m), '[]') from (select topic, event, private, extension, payload from realtime.messages order by inserted_at, id) m").out);

describe("聊天廣播(AC-CHAT-11 的資料庫端)", () => {
  it("送出聊天 → 在同一個交易內廣播一則 chat:私有、broadcast 擴充、topic 為 room:<內部 ID>、payload 與同步事件同形", async () => {
    const { token, code, roomId } = await newRoom();
    const res = await chat(token, code, "你好");
    expect(res.status).toBe(200);
    const m = messages();
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ topic: `room:${roomId}`, event: "chat", private: true, extension: "broadcast" });
    expect(Object.keys(m[0].payload).sort()).toEqual(["content", "created_at", "nickname", "seq", "type"]);
    expect(m[0].payload).toMatchObject({ seq: 1, type: "chat", nickname: "Alice", content: "你好" });
    expect(m[0].payload.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const sync = await (await post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, as(token))).json();
    expect(sync.data.events).toHaveLength(1);
    expect(sync.data.events[0]).toMatchObject({ seq: 1, type: "chat", content: "你好" });
  });

  it("topic 使用內部房間 ID,不是對玩家公開的房間代碼", async () => {
    const { token, code, roomId } = await newRoom();
    await chat(token, code, "hi");
    const topic = messages()[0].topic;
    expect(topic).toBe(`room:${roomId}`);
    expect(topic).not.toContain(code);
    expect(roomId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("被拒絕的聊天(空白、過長、頻率限制、無效 session)都不廣播", async () => {
    const { token, code } = await newRoom();
    expect((await chat(token, code, "   ")).status).toBe(400);
    expect((await chat(token, code, "x".repeat(501))).status).toBe(400);
    expect((await chat("0".repeat(64), code, "hi")).status).toBe(401);
    expect(messages()).toHaveLength(0);
    expect((await chat(token, code, "第一則")).status).toBe(200);
    const rateLimited = await post("/api/v1/chat", { roomCode: code, content: "太快了" }, as(token));
    expect(rateLimited.status).toBe(429);
    expect(messages()).toHaveLength(1);
  });

  it("不同房間的訊息 topic 不同(互相隔離)", async () => {
    const a = await newRoom("Alice");
    const b = await newRoom("Bob");
    await chat(a.token, a.code, "A 房");
    await chat(b.token, b.code, "B 房");
    const topics = messages().map((m) => m.topic);
    expect(new Set(topics).size).toBe(2);
    expect(topics).toEqual([`room:${a.roomId}`, `room:${b.roomId}`]);
  });

  it("廣播失敗不影響請求:事件照常寫入、回應成功(廣播是盡力而為,序號才是權威)", async () => {
    const { token, code } = await newRoom();
    expect(sql("alter function realtime.send(jsonb, text, text, boolean) rename to send_broken").status).toBe(0);
    try {
      const res = await chat(token, code, "廣播壞掉也要成功");
      expect(res.status).toBe(200);
      const sync = await (await post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, as(token))).json();
      expect(sync.data.events.map((e: any) => e.content)).toEqual(["廣播壞掉也要成功"]);
    } finally {
      expect(sql("alter function realtime.send_broken(jsonb, text, text, boolean) rename to send").status).toBe(0);
    }
    expect(messages()).toHaveLength(0);
  });
});

describe("換關廣播(AC-ANS-11 的資料庫端)", () => {
  it("答錯不廣播;答對廣播一則 stage_solved:公告事件、新進度與房間狀態、新一關題目、剛解開的關卡", async () => {
    const { token, code } = await newRoom();
    expect((await answer(token, code, 1, "wrong")).result).toBe("wrong");
    expect(messages()).toHaveLength(0);
    expect((await answer(token, code, 1, "ans-one")).result).toBe("correct");
    const m = messages();
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ event: "stage_solved", private: true, extension: "broadcast" });
    expect(Object.keys(m[0].payload).sort()).toEqual(["event", "room", "solved_stage"]);
    expect(m[0].payload.event).toMatchObject({ seq: 1, type: "system", content: "Alice 答對了,進入第 2 關" });
    expect(m[0].payload.room).toMatchObject({ status: "active", progress: 2, total: 2, question: "第二題", last_seq: 1 });
    expect(m[0].payload.solved_stage).toBe(1);
  });

  it("破關:狀態為 solved、沒有題目、公告為全部完成", async () => {
    const { token, code } = await newRoom();
    await answer(token, code, 1, "ans-one");
    await answer(token, code, 2, "ans-two");
    const last = messages().at(-1)!;
    expect(last.event).toBe("stage_solved");
    expect(last.payload.room).toMatchObject({ status: "solved", progress: 3, question: null });
    expect(last.payload.event.content).toBe("Alice 答對了,全部關卡完成!");
    expect(last.payload.solved_stage).toBe(2);
  });

  it("頻率限制的提交不廣播(即使答案正確),過期答案(進度已前進)也不廣播", async () => {
    const { token, code } = await newRoom();
    expect((await answer(token, code, 1, "ans-one")).result).toBe("correct");
    expect(messages()).toHaveLength(1);
    // 緊接著再答(沒有清除計時窗):被限制,不評分,不廣播
    const limited = await post("/api/v1/answer", { roomCode: code, progress: 2, answer: "ans-two" }, as(token));
    expect(limited.status).toBe(429);
    expect(messages()).toHaveLength(1);
    // 進度已前進後還用舊進度提交:stale,不廣播
    expect((await answer(token, code, 1, "ans-one")).result).toBe("stale");
    expect(messages()).toHaveLength(1);
  });
});

describe("序號連續、事件不含祕密", () => {
  it("聊天與換關混合:廣播的序號與資料庫事件序號一致且連續", async () => {
    const { token, code } = await newRoom();
    await chat(token, code, "一");
    await answer(token, code, 1, "ans-one");
    await chat(token, code, "二");
    await answer(token, code, 2, "ans-two");
    const seqs = messages().map((m) => (m.event === "stage_solved" ? m.payload.event.seq : m.payload.seq));
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(sql(`select string_agg(seq::text, ',' order by seq) from room_events where room_code = '${code}'`).out).toBe("1,2,3,4");
  });

  it("所有廣播的 payload 不含答案、PIN、PIN 雜湊、鹽、session 雜湊或 session 值", async () => {
    const { token, code } = await newRoom("Alice", "004200");
    await chat(token, code, "你好");
    await answer(token, code, 1, "ans-one");
    await answer(token, code, 2, "ans-two");
    await join(code, "Alice", "004200");
    const text = JSON.stringify(messages());
    const secrets = ["ans-one", "ans-two", token, sql(`select pin_hash from players where room_code = '${code}'`).out, sql(`select pin_salt from players where room_code = '${code}'`).out,
      sql(`select session_hash from sessions limit 1`).out];
    for (const s of secrets) expect(text, s).not.toContain(s);
    expect(text).not.toMatch(/pin_hash|pin_salt|session_hash|puzzle_version/);
  });
});

describe("被新登入取代:session_replaced(AC-NEW-02 的資料庫端)", () => {
  it("同暱稱在別處重新登入(舊 session 仍有效)→ 事件 session_replaced 取得序號、廣播,帶新的世代(generation 2)", async () => {
    const { token, code, roomId } = await newRoom();
    await chat(token, code, "先說一句");
    const fresh = await join(code, "Alice", "004200");
    const m = messages();
    expect(m.map((x) => x.event)).toEqual(["chat", "session_replaced"]);
    expect(m[1]).toMatchObject({ topic: `room:${roomId}`, private: true });
    expect(m[1].payload).toMatchObject({ seq: 2, type: "session_replaced", nickname: "Alice", generation: 2 });
    // 舊 session 立即失效
    expect((await chat(token, code, "舊的")).status).toBe(401);
    // 新 session 的同步看得到這個事件(補洞用),世代與廣播相同
    const sync = await (await post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, as(fresh))).json();
    expect(sync.data.events.map((e: any) => e.type)).toEqual(["chat", "session_replaced"]);
    expect(sync.data.events[1]).toMatchObject({ seq: 2, generation: 2, nickname: "Alice" });
  });

  it("再次取代 → 世代 3;不同玩家各自計數", async () => {
    const { code } = await newRoom("Alice");
    await join(code, "Bob", "73917391");
    await join(code, "Alice", "004200");
    await join(code, "Alice", "004200");
    await join(code, "Bob", "73917391");
    const replaced = messages().filter((m) => m.event === "session_replaced").map((m) => [m.payload.nickname, m.payload.generation]);
    expect(replaced).toEqual([["Alice", 2], ["Alice", 3], ["Bob", 2]]);
  });

  it("新加入的玩家、或舊 session 早已失效(登出、過期)後再登入 → 沒有取代事件、不佔序號", async () => {
    const { token, code } = await newRoom("Alice");
    await join(code, "Bob", "73917391");
    expect(messages()).toHaveLength(0);
    expect((await post("/api/v1/session/logout", {}, as(token))).status).toBe(200);
    await join(code, "Alice", "004200");
    expect(messages()).toHaveLength(0);
    expect(sql(`select last_seq from rooms where room_code = '${code}'`).out).toBe("0");
    // 過期:Bob 的工作階段閒置超過期限後再登入,同樣不算被取代
    expect(sql(`update sessions set last_seen_at = now() - interval '13 hours' where player_id = (select player_id from players where room_code = '${code}' and nickname_key = 'bob')`).status).toBe(0);
    await join(code, "Bob", "73917391");
    expect(messages()).toHaveLength(0);
  });

  it("密碼錯誤的登入不會取代既有 session、不廣播", async () => {
    const { token, code } = await newRoom("Alice");
    const bad = await post("/api/v1/rooms/join", { roomCode: code, nickname: "Alice", pin: "999900" });
    expect(bad.status).toBe(401);
    expect(messages()).toHaveLength(0);
    expect((await chat(token, code, "我還在")).status).toBe(200);
  });

  it("session_replaced 事件不影響關卡回顧的聊天紀錄", async () => {
    const { token, code } = await newRoom();
    await chat(token, code, "第一關的討論");
    const fresh = await join(code, "Alice", "004200");
    expect((await answer(fresh, code, 1, "ans-one")).result).toBe("correct");
    const review = (await (await post("/api/v1/stage-review", { roomCode: code, stage: 1 }, as(fresh))).json()).data;
    expect(JSON.stringify(review)).toContain("第一關的討論");
    expect(JSON.stringify(review)).not.toContain("session_replaced");
  });
});

describe("訂閱政策(AC-SEC-11 的資料庫端):只讀、只放行所屬房間", () => {
  const asRole = (role: string, claims: Record<string, unknown>, topic: string | null, stmt: string) =>
    sql(`begin; set local role ${role}; select set_config('request.jwt.claims', '${JSON.stringify(claims)}', true); ${topic ? `select set_config('realtime.topic', '${topic}', true);` : ""} ${stmt}; commit`);

  it("claims 的 room_id 與連線 topic 相符 → 可以讀訊息", async () => {
    const { token, code, roomId } = await newRoom();
    await chat(token, code, "hi");
    const r = asRole("authenticated", { role: "authenticated", room_id: roomId }, `room:${roomId}`, "select count(*) from realtime.messages");
    expect(r.status, r.err).toBe(0);
    expect(r.out.split("\n").filter(Boolean).at(-1)).toBe("1");
  });

  it("claims 的 room_id 與連線 topic 不符(他房)→ 讀不到", async () => {
    const a = await newRoom("Alice");
    const b = await newRoom("Bob");
    await chat(a.token, a.code, "hi");
    const r = asRole("authenticated", { role: "authenticated", room_id: a.roomId }, `room:${b.roomId}`, "select count(*) from realtime.messages");
    expect(r.out.split("\n").filter(Boolean).at(-1)).toBe("0");
  });

  it("缺少 room_id claim、或角色是 anon → 讀不到", async () => {
    const { token, code, roomId } = await newRoom();
    await chat(token, code, "hi");
    expect(asRole("authenticated", { role: "authenticated" }, `room:${roomId}`, "select count(*) from realtime.messages").out.split("\n").filter(Boolean).at(-1)).toBe("0");
    const anon = asRole("anon", { role: "anon", room_id: roomId }, `room:${roomId}`, "select count(*) from realtime.messages");
    expect(anon.status === 0 ? anon.out.split("\n").filter(Boolean).at(-1) : "0").toBe("0");
  });

  it("沒有任何客戶端寫入政策:authenticated 不能 INSERT(報錯),UPDATE 與 DELETE 影響 0 列(資料不變)", async () => {
    const { token, code, roomId } = await newRoom();
    await chat(token, code, "hi");
    const claims = { role: "authenticated", room_id: roomId };
    const ins = asRole("authenticated", claims, `room:${roomId}`, `insert into realtime.messages (topic, extension, payload, event, private) values ('room:${roomId}', 'broadcast', '{}', 'chat', true)`);
    expect(ins.status).not.toBe(0);
    expect(ins.err).toMatch(/row-level security/);
    asRole("authenticated", claims, `room:${roomId}`, "update realtime.messages set event = 'forged'");
    asRole("authenticated", claims, `room:${roomId}`, "delete from realtime.messages");
    expect(sql("select count(*) || ',' || min(event) from realtime.messages").out).toBe("1,chat");
  });

  it("authenticated 對所有應用程式資料表仍然全拒絕(訂閱政策是唯一例外,且只在 realtime.messages)", async () => {
    const { roomId } = await newRoom();
    for (const t of ["rooms", "players", "sessions", "room_events", "puzzle_versions"]) {
      const r = asRole("authenticated", { role: "authenticated", room_id: roomId }, null, `select count(*) from public.${t}`);
      expect(r.status, t).not.toBe(0);
    }
  });
});
