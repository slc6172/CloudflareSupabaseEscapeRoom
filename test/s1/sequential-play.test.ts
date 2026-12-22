// 第 18 張(S1):sequential 出題順序、房間快照不受後續匯入影響、封存。
// AC-PROG-07、AC-CREATE-04(sequential)、AC-CONTENT-05(進行中房間)、AC-CONTENT-09、回顧使用快照版本。
import { describe, it, expect, beforeEach } from "vitest";
import { post, sql } from "../support/stack";
import { resetContent, runImport, makePacks, packYaml } from "../s2/helpers";

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const clearRates = () => sql("update players set last_answer_at = null, last_chat_at = null");

type P = { id: string; serial?: number; q: string; a: string };
const packText = (puzzles: P[], theme = "seq-castle") =>
  packYaml({
    id: theme, mode: "sequential", pick: null,
    puzzles: puzzles.map((p) => ({ id: p.id, q: `"${p.q}"`, a: `"${p.a}"`, extra: p.serial === undefined ? undefined : `    serial: ${p.serial}` })),
  });
const importSeq = (puzzles: P[], theme = "seq-castle") => {
  const r = runImport(makePacks({ [theme]: packText(puzzles, theme) }));
  expect(r.status, r.stderr + r.stdout).toBe(0);
};
// 書寫順序與題目 ID 的字母順序都故意與 serial 順序不同(排序若誤用其他欄位會被抓到)。
const BASE: P[] = [
  { id: "sq-d3", serial: 30, q: "第三題", a: "ans-three" },
  { id: "sq-q1", serial: 10, q: "第一題", a: "ans-one" },
  { id: "sq-m2", serial: 20, q: "第二題", a: "ans-two" },
];

async function newRoom(nick = "Alice", theme = "seq-castle") {
  const c = await post("/api/v1/rooms", { themeId: theme, nickname: nick, pin: "004200", turnstileToken: "valid-token" });
  const text = await c.text();
  expect(c.status, text).toBe(200);
  const data = JSON.parse(text).data;
  return { token: cookieOf(c), code: data.roomCode as string, body: data };
}
const answer = async (token: string, code: string, progress: number, text: string) => {
  clearRates();
  return (await (await post("/api/v1/answer", { roomCode: code, progress, answer: text }, as(token))).json()).data;
};
const review = async (token: string, code: string, stage: number) =>
  (await (await post("/api/v1/stage-review", { roomCode: code, stage }, as(token))).json()).data;
const questionOf = async (token: string, code: string) =>
  (await (await post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, as(token))).json()).data.room;

beforeEach(() => {
  resetContent();
  expect(sql("truncate rooms cascade").status).toBe(0);
  importSeq(BASE);
});

describe("依 serial 由小到大出題(AC-PROG-07)", () => {
  it("serial 10、20、30 依序是第 1、2、3 關,進度為「第 N / M 關」的 N 與 M;書寫順序不影響", async () => {
    const { token, code, body } = await newRoom();
    expect(body.room).toMatchObject({ status: "active", progress: 1, total: 3, question: "第一題" });
    let r = await answer(token, code, 1, "ans-one");
    expect(r.result).toBe("correct");
    expect(r.room).toMatchObject({ progress: 2, total: 3, question: "第二題" });
    expect(r.event.content).toBe("Alice 答對了,進入第 2 關");
    r = await answer(token, code, 2, "ans-two");
    expect(r.room).toMatchObject({ progress: 3, total: 3, question: "第三題" });
    r = await answer(token, code, 3, "ans-three");
    expect(r.room).toMatchObject({ status: "solved", progress: 4, total: 3, question: null });
    expect(r.event.content).toBe("Alice 答對了,全部關卡完成!");
  });

  it("全部題目都要玩:快照的長度等於題庫題數,每次建房順序都相同(不是隨機)", async () => {
    const orders = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const { code } = await newRoom(`P${i}`);
      expect(sql(`select cardinality(puzzle_version_ids) from rooms where room_code = '${code}'`).out).toBe("3");
      orders.add(sql(`select string_agg(v.serial::text, ',' order by u.ord) from rooms r, unnest(r.puzzle_version_ids) with ordinality u(id, ord) join puzzle_versions v on v.id = u.id where r.room_code = '${code}'`).out);
    }
    expect([...orders]).toEqual(["10,20,30"]);
  });

  it("serial 不連續、中間插入新題:新房間依新的排序(10、15、20、30)", async () => {
    importSeq([...BASE, { id: "sq-new", serial: 15, q: "插入的題", a: "ans-new" }]);
    const { token, code, body } = await newRoom();
    expect(body.room).toMatchObject({ total: 4, question: "第一題" });
    const r = await answer(token, code, 1, "ans-one");
    expect(r.room).toMatchObject({ progress: 2, total: 4, question: "插入的題" });
  });
});

describe("進行中的房間使用建房當下的版本(AC-CONTENT-05、AC-CREATE-04)", () => {
  it("玩到第 2 關後改第 3 題並重新匯入:進行中房間仍是舊題目與舊答案;新房間得到新版本", async () => {
    const { token, code } = await newRoom();
    expect((await answer(token, code, 1, "ans-one")).result).toBe("correct");
    importSeq(BASE.map((p) => (p.id === "sq-d3" ? { ...p, q: "改過的第三題", a: "new-three" } : p)));

    expect((await answer(token, code, 2, "ans-two")).room).toMatchObject({ progress: 3, question: "第三題" });
    expect((await answer(token, code, 3, "new-three")).result).toBe("wrong");
    expect((await answer(token, code, 3, "ans-three")).result).toBe("correct");

    const fresh = await newRoom("Bob");
    await answer(fresh.token, fresh.code, 1, "ans-one");
    expect((await answer(fresh.token, fresh.code, 2, "ans-two")).room).toMatchObject({ progress: 3, question: "改過的第三題" });
    expect((await answer(fresh.token, fresh.code, 3, "ans-three")).result).toBe("wrong");
    expect((await answer(fresh.token, fresh.code, 3, "new-three")).result).toBe("correct");
  });

  it("改 serial(重新排序)只影響新房間;進行中的房間順序不變", async () => {
    const { token, code } = await newRoom();
    importSeq(BASE.map((p) => (p.id === "sq-q1" ? { ...p, serial: 99 } : p))); // 原本第 1 題改排最後
    expect((await questionOf(token, code))).toMatchObject({ progress: 1, question: "第一題", total: 3 });
    const fresh = await newRoom("Bob");
    expect(fresh.body.room.question).toBe("第二題");
    expect((await answer(fresh.token, fresh.code, 1, "ans-two")).room.question).toBe("第三題");
    expect((await answer(fresh.token, fresh.code, 2, "ans-three")).room.question).toBe("第一題");
  });

  it("完全相同的內容重新匯入:新房間與舊房間用的是同一組版本(沒有新版本)", async () => {
    const a = await newRoom("A");
    importSeq(BASE);
    const b = await newRoom("B");
    const ids = (c: string) => sql(`select array_to_string(puzzle_version_ids, ',') from rooms where room_code = '${c}'`).out;
    expect(ids(b.code)).toBe(ids(a.code));
  });

  it("改回舊內容後建立的房間,使用的是原本的舊版本", async () => {
    const a = await newRoom("A");
    importSeq(BASE.map((p) => (p.id === "sq-m2" ? { ...p, q: "暫時的第二題" } : p)));
    importSeq(BASE);
    const b = await newRoom("B");
    const ids = (c: string) => sql(`select array_to_string(puzzle_version_ids, ',') from rooms where room_code = '${c}'`).out;
    expect(ids(b.code)).toBe(ids(a.code));
  });

  it("random 題庫也一樣:房間建立後改題目,進行中的房間不受影響,新房間用新版本", async () => {
    const mk = (q1: string) => packYaml({ id: "rnd", pick: 1, puzzles: [{ id: "rn-1", q: `"${q1}"`, a: '"rnd-ans"' }] });
    expect(runImport(makePacks({ rnd: mk("舊題目") })).status).toBe(0);
    const old = await newRoom("A", "rnd");
    expect(runImport(makePacks({ rnd: mk("新題目") })).status).toBe(0);
    expect(old.body.room.question).toBe("舊題目");
    expect((await questionOf(old.token, old.code)).question).toBe("舊題目");
    expect((await newRoom("B", "rnd")).body.room.question).toBe("新題目");
  });
});

describe("關卡回顧使用快照中的版本(第 16 張回歸)", () => {
  it("解開第 1 關後題目被修改並重新匯入:回顧仍顯示當時的題目", async () => {
    const { token, code } = await newRoom();
    expect((await answer(token, code, 1, "ans-one")).result).toBe("correct");
    importSeq(BASE.map((p) => (p.id === "sq-q1" ? { ...p, q: "改過的第一題", a: "new-one" } : p)));
    expect((await review(token, code, 1)).question).toBe("第一題");
  });
  it("第 1 關的題目被封存後回顧仍可讀", async () => {
    const { token, code } = await newRoom();
    expect((await answer(token, code, 1, "ans-one")).result).toBe("correct");
    importSeq(BASE.filter((p) => p.id !== "sq-q1"));
    expect((await review(token, code, 1)).question).toBe("第一題");
  });
});

describe("封存:進行中房間不受影響,新房間不再抽到(AC-CONTENT-09)", () => {
  it("封存第 2 題:進行中房間照常玩完,題目、答案、總關數都不變", async () => {
    const { token, code } = await newRoom();
    importSeq(BASE.filter((p) => p.id !== "sq-m2"));
    expect((await questionOf(token, code))).toMatchObject({ progress: 1, total: 3 });
    const r = await answer(token, code, 1, "ans-one");
    expect(r.room).toMatchObject({ progress: 2, total: 3, question: "第二題" });
    expect((await answer(token, code, 2, "ans-two")).result).toBe("correct");
  });

  it("封存後新房間只有剩下的題目,總關數變少、順序仍依 serial", async () => {
    importSeq(BASE.filter((p) => p.id !== "sq-m2"));
    const { token, code, body } = await newRoom("Bob");
    expect(body.room).toMatchObject({ progress: 1, total: 2, question: "第一題" });
    expect((await answer(token, code, 1, "ans-one")).room).toMatchObject({ progress: 2, question: "第三題" });
  });

  it("封存的題目解除封存(加回匯入包)後,新房間又會出現它", async () => {
    importSeq(BASE.filter((p) => p.id !== "sq-m2"));
    importSeq(BASE);
    expect((await newRoom("Bob")).body.room.total).toBe(3);
  });

  it("random 題庫:封存的題目不會再被抽到(連續建多個房間驗證)", async () => {
    const all = ["rr-1", "rr-2", "rr-3", "rr-4"];
    const mk = (ids: string[], pick: number) => packYaml({ id: "rnd", pick, puzzles: ids.map((id) => ({ id, q: `"Q-${id}"`, a: `"A-${id}"` })) });
    expect(runImport(makePacks({ rnd: mk(all, 2) })).status).toBe(0);
    expect(runImport(makePacks({ rnd: mk(["rr-1", "rr-2", "rr-3"], 2) })).status).toBe(0); // rr-4 封存
    for (let i = 0; i < 12; i++) {
      const { code } = await newRoom(`P${i}`, "rnd");
      const used = sql(`select string_agg(v.puzzle_id, ',') from rooms r, unnest(r.puzzle_version_ids) u(id) join puzzle_versions v on v.id = u.id where r.room_code = '${code}'`).out;
      expect(used).not.toContain("rr-4");
    }
  });

  it("random 題庫封存到題數不足 pick(用資料庫直接封存模擬)→ 建房 INVALID_INPUT,不建立房間", async () => {
    const mk = packYaml({ id: "rnd", pick: 2, puzzles: [{ id: "rr-1" }, { id: "rr-2" }] });
    expect(runImport(makePacks({ rnd: mk })).status).toBe(0);
    expect(sql("update puzzles set archived = true where puzzle_id = 'rr-2'").status).toBe(0);
    const res = await post("/api/v1/rooms", { themeId: "rnd", nickname: "Z", pin: "004200", turnstileToken: "valid-token" });
    expect(res.status).toBe(400);
    expect(sql("select count(*) from rooms where theme_id = 'rnd'").out).toBe("0");
  });

  it("封存的 sequential 題庫(整個題庫封存)不能建房", async () => {
    expect(sql("update themes set archived = true where theme_id = 'seq-castle'").status).toBe(0);
    const res = await post("/api/v1/rooms", { themeId: "seq-castle", nickname: "Z", pin: "004200", turnstileToken: "valid-token" });
    expect(res.status).toBe(400);
  });
});

describe("資料不一致時不建出壞房間", () => {
  it("sequential 題目的目前版本沒有 serial(繞過匯入直接寫入)→ 建房失敗(INTERNAL),沒有房間、沒有 cookie", async () => {
    expect(sql("insert into puzzle_versions(puzzle_id, content_hash, question, answer, serial) values ('sq-q1', 'raw-hash', 'q', 'a', null)").status).toBe(0);
    const res = await post("/api/v1/rooms", { themeId: "seq-castle", nickname: "Z", pin: "004200", turnstileToken: "valid-token" });
    expect(res.status).toBe(500);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(sql("select count(*) from rooms").out).toBe("0");
  });
});

describe("答案不外洩(sequential)", () => {
  it("建房、同步、回顧的回應都不含任何答案", async () => {
    const { token, code, body } = await newRoom();
    const texts = [JSON.stringify(body), JSON.stringify(await questionOf(token, code))];
    await answer(token, code, 1, "ans-one");
    texts.push(JSON.stringify(await review(token, code, 1)));
    for (const t of texts) for (const s of ["ans-one", "ans-two", "ans-three"]) expect(t).not.toContain(s);
  });
});
