// 第 26 張:AC-CONC-04 與 AC-CONC-03(S1)。不同房間的寫入互不等待(房間列鎖,沒有全域鎖);唯讀入口不被寫入鎖擋住。
// 做法:另開一個資料庫連線,把房間 A 的列以 FOR UPDATE 鎖住 3 秒(模擬 A 房間有一個很慢的寫入),
// 期間打房間 B 的各種寫入入口必須立刻完成;打房間 A 的寫入入口則要等到解鎖才完成;A 的唯讀入口不等待。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { post, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokenOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (t: string) => ({ cookie: `__Host-session=${t}` });
interface Room { code: string; alice: string }
let A: Room, B: Room;

async function newRoom(): Promise<Room> {
  const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  return { code: (await c.json()).data.roomCode, alice: tokenOf(c) };
}

let holder: ChildProcess | null = null;
const HOLD_MS = 3000;
/** 鎖住某房間的列 HOLD_MS 毫秒;回傳「鎖已取得」時的時間點(解鎖時間 = 它 + HOLD_MS)。 */
async function lockRoom(code: string): Promise<number> {
  const q = `begin; select 1 from rooms where room_code = '${code}' for update; select pg_sleep(${HOLD_MS / 1000}); commit;`;
  holder = spawn("bash", [path.join(ROOT, "scripts/stack.sh"), "sql", q], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    const n = Number(sql(`select count(*) from pg_stat_activity where state = 'active' and query like '%pg_sleep(${HOLD_MS / 1000})%' and query not like '%pg_stat_activity%'`).out);
    if (n >= 1) return performance.now();
    await sleep(50);
  }
  throw new Error("鎖沒有取得");
}
const unlocked = async () => { if (holder) { await new Promise((r) => (holder!.exitCode !== null ? r(null) : holder!.once("exit", r))); holder = null; } };

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade").status).toBe(0);
  A = await newRoom(); B = await newRoom();
}, 60000);
afterAll(async () => { await unlocked(); });

/** 在鎖住 A 的期間執行,回傳耗時(毫秒)與狀態碼。 */
async function timed(call: () => Promise<Response>) {
  const t0 = performance.now();
  const res = await call();
  await res.text();
  return { ms: performance.now() - t0, status: res.status };
}

describe("AC-CONC-04:房間 A 的列被鎖住時,房間 B 的寫入不等待", () => {
  it("對照組:房間 A 的寫入(聊天)確實被擋住,要等到解鎖才完成", async () => {
    await sleep(1100);
    const lockedAt = await lockRoom(A.code);
    const r = await timed(() => post("/api/v1/chat", { roomCode: A.code, content: "被鎖擋住的訊息" }, as(A.alice)));
    expect(r.status).toBe(200);
    expect(performance.now() - lockedAt, "完成時間必須晚於解鎖").toBeGreaterThanOrEqual(HOLD_MS - 300);
    expect(r.ms, `被擋了 ${Math.round(r.ms)} ms`).toBeGreaterThan(HOLD_MS - 600);
    await unlocked();
  }, 30000);

  it("房間 B 的聊天、答題、加入、換關公告:都在 1 秒內完成,而且遠早於解鎖", async () => {
    await sleep(2200);
    const lockedAt = await lockRoom(A.code);
    const results = {
      chat: await timed(() => post("/api/v1/chat", { roomCode: B.code, content: "B 房的訊息" }, as(B.alice))),
      answerWrong: await timed(() => post("/api/v1/answer", { roomCode: B.code, progress: 1, answer: "不對" }, as(B.alice))),
      join: await timed(() => post("/api/v1/rooms/join", { roomCode: B.code, nickname: "Bob", pin: "73917391" })),
    };
    const stillLocked = performance.now() - lockedAt < HOLD_MS - 200;
    for (const [name, r] of Object.entries(results)) {
      expect(r.status, name).toBe(200);
      expect(r.ms, `${name} ${Math.round(r.ms)} ms`).toBeLessThan(1000);
    }
    expect(stillLocked, "這些請求都應該在 A 還被鎖住時就完成了").toBe(true);
    await unlocked();
  }, 30000);

  it("房間 B 答對換關(寫入房間、公告、進度)也不等待", async () => {
    await sleep(2300);
    const lockedAt = await lockRoom(A.code);
    const r = await timed(() => post("/api/v1/answer", { roomCode: B.code, progress: 1, answer: "12" }, as(B.alice)));
    expect(r.status).toBe(200);
    expect(r.ms, `${Math.round(r.ms)} ms`).toBeLessThan(1000);
    expect(performance.now() - lockedAt).toBeLessThan(HOLD_MS - 200);
    await unlocked();
  }, 30000);

  it("A 被鎖住時,另一個新房間 C 的寫入也不受影響", async () => {
    const C = await newRoom();
    const lockedAt = await lockRoom(A.code);
    const r = await timed(() => post("/api/v1/chat", { roomCode: C.code, content: "C 房的訊息" }, as(C.alice)));
    expect(r.status).toBe(200);
    expect(r.ms).toBeLessThan(1000);
    expect(performance.now() - lockedAt).toBeLessThan(HOLD_MS - 200);
    await unlocked();
  }, 30000);
});

describe("AC-CONC-03:唯讀入口不取得寫入鎖,不被 A 房間的寫入鎖擋住", () => {
  it("A 的列被鎖住時,A 的同步、續用、Realtime token 都立刻完成", async () => {
    const lockedAt = await lockRoom(A.code);
    const calls: Array<[string, () => Promise<Response>]> = [
      ["sync", () => post("/api/v1/sync", { roomCode: A.code, afterSeq: 0 }, as(A.alice))],
      ["resume", () => post("/api/v1/session/resume", {}, as(A.alice))],
      ["realtime-token", () => post("/api/v1/realtime-token", {}, as(A.alice))],
    ];
    for (const [name, call] of calls) {
      const r = await timed(call);
      expect(r.status, name).toBe(200);
      expect(r.ms, `${name} ${Math.round(r.ms)} ms`).toBeLessThan(1000);
    }
    expect(performance.now() - lockedAt, "都在解鎖之前完成").toBeLessThan(HOLD_MS - 200);
    await unlocked();
  }, 30000);
});

describe("沒有全域鎖:建房之間", () => {
  it("對照:建房有容量檢查(用建房鎖序列化),但不會被某個房間的列鎖擋住", async () => {
    const lockedAt = await lockRoom(A.code);
    const r = await timed(() => post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Zed", pin: "004200", turnstileToken: "valid-token" }));
    expect(r.status).toBe(200);
    expect(r.ms).toBeLessThan(1500);
    expect(performance.now() - lockedAt).toBeLessThan(HOLD_MS - 100);
    await unlocked();
  }, 30000);
});
