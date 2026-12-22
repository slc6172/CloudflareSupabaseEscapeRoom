// 第 19 張(階段 3):AC-CONTENT-08(S1)。玩家尚未抵達某關時,任何入口與事件都不回傳該關的圖片發佈路徑;抵達或解開後才回傳。
// 入口:建房、加入、續用(resume)、同步(sync)、聊天、答題(錯、對)、關卡回顧、Realtime 廣播、題庫清單。
// 做法:一個三關的循序題庫,每關一張圖(各自的隨機路徑)。每個回應都收進「看過的所有文字」,
// 每一步都檢查「尚未抵達的關卡」的路徑從沒出現過。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { post, rpc, sql } from "../support/stack";
import { resetContent } from "../s2/helpers";

const hex = (n: number) => randomBytes(n / 2).toString("hex");
const mk = (alt: string) => ({
  kind: "image", source_sha256: hex(64), sha256: hex(64), mime: "image/png", bytes: 999, width: 40, height: 30, alt,
  storage_path: `images/${hex(32)}.png`, publish_path: `/media/${hex(32)}.png`,
});
const IMG = [mk("第一關的圖"), mk("第二關的圖"), mk("第三關的圖")];
const P = IMG.map((m) => m.publish_path);
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let seen: string[] = [];
async function take(res: Response): Promise<any> { const t = await res.text(); seen.push(t); try { return JSON.parse(t); } catch { return null; } }
/** 目前「還沒抵達」的關卡(從 0 起算)的路徑,不能出現在任何看過的文字。 */
const bus = () => sql("select coalesce(string_agg(payload::text, E'\\n'), '') from realtime.messages").out;
function assertNoFuture(arrivedStage: number) {
  // Realtime 廣播也算「看過的文字」:換關廣播帶的是剛抵達的那一關(所有人同時抵達),不會有更後面的。
  const all = seen.join("\n") + "\n" + bus();
  for (let i = arrivedStage; i < 3; i++) expect(all.includes(P[i]), `第 ${i + 1} 關的圖片路徑在抵達第 ${arrivedStage} 關之前出現了`).toBe(false);
  expect(all.includes(IMG[1].storage_path) || all.includes(IMG[0].storage_path) || all.includes(IMG[2].storage_path), "儲存路徑(正本)不能出現在任何回應").toBe(false);
}

beforeAll(() => { resetContent(); });
beforeEach(async () => {
  resetContent(); seen = []; sql("truncate rooms cascade"); sql("truncate realtime.messages");
  const r = await rpc("import_content", { p_packs: [{
    theme: { id: "seq-img", name: "帶圖循序", description: "d", mode: "sequential" },
    puzzles: [1, 2, 3].map((n) => ({ id: `s${n}`, serial: n, question: `第 ${n} 關`, answer: `ans${n}`, media: [IMG[n - 1]] })),
  }] });
  expect(r.status, r.text).toBe(200);
});

const GOOD = { themeId: "seq-img", pin: "73917391", turnstileToken: "valid-token" };
const answer = (token: string, room: string, progress: number, text: string) => post("/api/v1/answer", { roomCode: room, progress, answer: text }, as(token));

describe("AC-CONTENT-08:抵達才回傳圖片路徑", () => {
  it("每個入口都只回傳目前這一關的圖片;答對進到下一關後才看到下一關的;破關後沒有目前關的圖,回顧可看已解開的", async () => {
    // 建房 → 第 1 關
    const created = await post("/api/v1/rooms", { ...GOOD, nickname: "Alice" });
    const cj = await take(created);
    const alice = cookieOf(created), room = cj.data.roomCode;
    expect(cj.data.room.media).toEqual([{ kind: "image", path: P[0], alt: "第一關的圖", width: 40, height: 30 }]);
    assertNoFuture(1);

    // 加入、續用、同步(含聊天事件)
    const joined = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Bob", pin: "73917391", turnstileToken: "valid-token" });
    const jj = await take(joined);
    const bob = cookieOf(joined);
    expect(jj.data.room.media.map((m: any) => m.path)).toEqual([P[0]]);
    const joinedC = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Carol", pin: "73917391", turnstileToken: "valid-token" });
    await take(joinedC);
    const carol = cookieOf(joinedC);
    expect((await take(await post("/api/v1/session/resume", {}, as(alice)))).data.room.media.map((m: any) => m.path)).toEqual([P[0]]);
    expect((await take(await post("/api/v1/chat", { roomCode: room, content: "大家好" }, as(alice)))).ok).toBe(true);
    const sync = await take(await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(bob)));
    expect(sync.data.room.media.map((m: any) => m.path)).toEqual([P[0]]);
    assertNoFuture(1);

    // 尚未解開的關卡不能回顧(也就看不到它的圖)
    for (const stage of [1, 2, 3]) { const r = await post("/api/v1/stage-review", { roomCode: room, stage }, as(alice)); expect((await take(r)).ok).toBe(false); }
    assertNoFuture(1);

    // 答錯:回應帶的房間狀態仍是第 1 關
    const wrong = await take(await answer(carol, room, 1, "錯誤的答案"));
    expect(wrong.data.result).toBe("wrong");
    expect(wrong.data.room.media.map((m: any) => m.path)).toEqual([P[0]]);
    assertNoFuture(1);

    // 答對第 1 關 → 抵達第 2 關:現在才看到第 2 關的圖,第 3 關仍沒有
    const ok1 = await take(await answer(alice, room, 1, "ans1"));
    expect(ok1.data.result).toBe("correct");
    expect(ok1.data.room.media.map((m: any) => m.path)).toEqual([P[1]]);
    assertNoFuture(2);
    expect((await take(await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(carol)))).data.room.media.map((m: any) => m.path)).toEqual([P[1]]);
    // 回顧第 1 關(已解開)只有第 1 關的圖;第 2、3 關仍拒絕
    const rev1 = await take(await post("/api/v1/stage-review", { roomCode: room, stage: 1 }, as(bob)));
    expect(rev1.data.media).toEqual([{ kind: "image", path: P[0], alt: "第一關的圖", width: 40, height: 30 }]);
    for (const stage of [2, 3]) expect((await take(await post("/api/v1/stage-review", { roomCode: room, stage }, as(bob)))).ok).toBe(false);
    assertNoFuture(2);

    // 答對第 2 關 → 第 3 關
    const ok2 = await take(await answer(bob, room, 2, "ans2"));
    expect(ok2.data.room.media.map((m: any) => m.path)).toEqual([P[2]]);
    assertNoFuture(3);

    // 答對第 3 關 → 破關:沒有目前這一關,圖片清單是空的;三關都能回顧
    await sleep(2100); // 同一位玩家的答題間隔
    const ok3 = await take(await answer(alice, room, 3, "ans3"));
    expect(ok3.data.room.status).toBe("solved");
    expect(ok3.data.room.media).toEqual([]);
    for (const [i, stage] of [1, 2, 3].entries()) {
      const r = await take(await post("/api/v1/stage-review", { roomCode: room, stage }, as(carol)));
      expect(r.data.media.map((m: any) => m.path)).toEqual([P[i]]);
    }
  }, 60000);

  it("Realtime 廣播只含「已抵達」關卡的圖片(換關廣播帶新的一關),不含更後面的;題庫清單(themes)沒有任何路徑", async () => {
    const created = await post("/api/v1/rooms", { ...GOOD, nickname: "Alice" });
    const alice = cookieOf(created), room = (await take(created)).data.roomCode;
    await take(await post("/api/v1/chat", { roomCode: room, content: "你好" }, as(alice)));
    await take(await answer(alice, room, 1, "ans1")); // 換關公告
    const b = bus();
    expect(b).toContain(P[1]); // 換關廣播:第 2 關是剛抵達的
    expect(b).not.toContain(P[0]);
    expect(b).not.toContain(P[2]); // 第 3 關還沒到
    expect(b).not.toContain("images/");
    assertNoFuture(2);
    const themes = JSON.stringify((await rpc("list_themes")).json);
    expect(themes).not.toContain("/media/");
    expect(themes).not.toContain("images/");
  }, 30000);

  it("沒有附圖的題目:media 是空陣列(不是 null、不缺欄位),前端不會出現破圖", async () => {
    await rpc("import_content", { p_packs: [{ theme: { id: "plain", name: "無圖", description: "d", mode: "sequential" }, puzzles: [{ id: "pl1", serial: 1, question: "沒有圖的題目", answer: "x" }] }] });
    const created = await post("/api/v1/rooms", { themeId: "plain", nickname: "Alice", pin: "73917391", turnstileToken: "valid-token" });
    const j = await take(created);
    expect(j.data.room.media).toEqual([]);
  });
});
