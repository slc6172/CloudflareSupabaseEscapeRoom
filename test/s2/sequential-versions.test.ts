// 第 18 張(S2):sequential 模式的驗證、題目版本不可變、封存。
// AC-CONTENT-04(sequential 部分)、AC-CONTENT-05、AC-CONTENT-09(匯入端)。
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql, rpc } from "../support/stack";
import { packYaml, makePacks, runImport, runThemes, resetContent, counts, listThemes } from "./helpers";

beforeEach(resetContent);

/** sequential 題庫:每題的 serial 由 extra 帶入。 */
const seq = (id: string, serial: number | string | null, over: { q?: string; a?: string } = {}) => ({
  id, q: over.q, a: over.a, extra: serial === null ? undefined : `    serial: ${serial}`,
});
const seqPack = (puzzles: ReturnType<typeof seq>[], o: { id?: string; extra?: string } = {}) =>
  packYaml({ id: o.id ?? "s1", mode: "sequential", pick: null, puzzles, themeExtra: o.extra });
const importPack = (text: string) => runImport(makePacks({ s1: text }));
const versionsOf = (pid: string) => Number(sql(`select count(*) from puzzle_versions where puzzle_id = '${pid}'`).out);
const currentQuestion = (pid: string) =>
  sql(`select v.question from puzzles p join puzzle_versions v on v.id = p.current_version_id where p.puzzle_id = '${pid}'`).out;
const currentSerial = (pid: string) =>
  sql(`select coalesce(v.serial::text, 'null') from puzzles p join puzzle_versions v on v.id = p.current_version_id where p.puzzle_id = '${pid}'`).out;

describe("sequential 題庫可以匯入(AC-CONTENT-04 的正向對照)", () => {
  it("有 serial、可不連續、不必依序書寫 → 匯入成功,清單顯示題數", async () => {
    const r = importPack(seqPack([seq("s-c", 30), seq("s-a", 10), seq("s-b", 20)]));
    expect(r.status, r.stderr).toBe(0);
    const t = (await listThemes()).find((x) => x.theme_id === "s1");
    expect(t).toEqual({ theme_id: "s1", name: "測試題庫", description: "給測試用的題庫", mode: "sequential", count: 3 });
    expect(currentSerial("s-a")).toBe("10");
  });

  it("themes.json 的 sequential 題庫帶 count、沒有 pick,也不含題目與答案", () => {
    expect(importPack(seqPack([seq("s-a", 10, { a: '"secret-ans-1"' }), seq("s-b", 20)])).status).toBe(0);
    const f = path.join(mkdtempSync(path.join(tmpdir(), "th-")), "themes.json");
    expect(runThemes(f).status).toBe(0);
    const text = readFileSync(f, "utf8");
    expect(JSON.parse(text)).toEqual([{ theme_id: "s1", name: "測試題庫", description: "給測試用的題庫", mode: "sequential", count: 2 }]);
    expect(text).not.toContain("secret-ans-1");
  });

  it("random 題庫的 serial 可省略,有填也接受", () => {
    const text = packYaml({ id: "r1", pick: 1, puzzles: [{ id: "r-a" }, { id: "r-b", extra: "    serial: 5" }] });
    expect(runImport(makePacks({ r1: text })).status).toBe(0);
  });
});

describe("sequential 驗證失敗:指出原因、資料庫不變(AC-CONTENT-04)", () => {
  const sixtyOne = Array.from({ length: 61 }, (_, i) => seq(`s-${i}`, i + 1));
  const cases: Array<[string, string, RegExp]> = [
    ["缺少 serial", seqPack([seq("s-a", 10), seq("s-b", null)]), /s-b.*serial|serial.*s-b/],
    ["serial 重複", seqPack([seq("s-a", 10), seq("s-b", 10)]), /serial.*10|10.*serial/],
    ["serial 為 0", seqPack([seq("s-a", 0)]), /s-a.*serial|serial.*s-a/],
    ["serial 為負數", seqPack([seq("s-a", -3)]), /s-a.*serial|serial.*s-a/],
    ["serial 不是整數", seqPack([seq("s-a", "1.5")]), /s-a.*serial|serial.*s-a/],
    ["serial 超過 int 上限(2147483648)", seqPack([seq("s-a", 2147483648)]), /s-a.*serial|serial.*s-a/],
    ["serial 是字串", seqPack([seq("s-a", '"10"')]), /s-a.*serial|serial.*s-a/],
    ["題數超過 max_sequential_puzzles(60)", seqPack(sixtyOne), /max_sequential_puzzles|60/],
    ["sequential 題庫不可有 pick", seqPack([seq("s-a", 1)], { extra: "  pick: 1" }), /pick/],
  ];
  for (const [name, text, re] of cases) {
    it(`${name} → 拒絕並指出原因,資料庫不變`, () => {
      const before = counts();
      const r = importPack(text);
      expect(r.status, r.stdout).toBe(1);
      expect(r.stderr).toMatch(re);
      expect(counts()).toBe(before);
    });
    it(`${name} → 離線就被擋下(資料庫連不上也一樣)`, () => {
      const r = runImport(makePacks({ s1: text }), [], { REST_URL: "http://127.0.0.1:1" });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(re);
      expect(r.stderr).toContain("離線驗證未通過");
    });
  }

  it("serial 可以是 int 上限 2147483647", () => {
    expect(importPack(seqPack([seq("s-a", 2147483647)])).status).toBe(0);
  });

  it("恰好 60 題(上限)可以匯入", () => {
    const sixty = Array.from({ length: 60 }, (_, i) => seq(`s-${i}`, i + 1));
    expect(importPack(seqPack(sixty)).status).toBe(0);
  });

  it("離線檢查模式(--check)也套用 sequential 規則", () => {
    const r = runImport(makePacks({ s1: seqPack([seq("s-a", 10), seq("s-b", 10)]) }), ["--check"], { REST_URL: "http://127.0.0.1:1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/serial/);
  });
});

describe("資料庫是第二道關:sequential(直接呼叫 RPC)", () => {
  const pack = (puzzles: any[], theme: any = {}) => ({ p_packs: [{ theme: { id: "s1", name: "n", description: "d", mode: "sequential", ...theme }, puzzles }] });
  const pz = (id: string, serial?: unknown) => ({ id, question: "q", answer: "a", ...(serial === undefined ? {} : { serial }) });

  it("合法 payload 可匯入", async () => {
    const r = await rpc("import_content", pack([pz("s-a", 10), pz("s-b", 20)]));
    expect(r.status, r.text).toBe(200);
  });
  const bad: Array<[string, any]> = [
    ["缺少 serial", pack([pz("s-a", 10), pz("s-b")])],
    ["serial 重複", pack([pz("s-a", 10), pz("s-b", 10)])],
    ["serial 為 0", pack([pz("s-a", 0)])],
    ["serial 是字串", pack([pz("s-a", "10")])],
    ["serial 超過 int 上限(2147483648)", pack([pz("s-a", 2147483648)])],
    ["serial 位數過多(99999999999)", pack([pz("s-a", 99999999999)])],
    ["serial 大到超過 bigint(1e20,必須是 content_invalid 而不是資料庫的原始轉型錯誤)", pack([pz("s-a", 1e20)])],
    ["題數超過上限", pack(Array.from({ length: 61 }, (_, i) => pz(`s-${i}`, i + 1)))],
    ["sequential 帶 pick", pack([pz("s-a", 1)], { pick: 1 })],
  ];
  for (const [name, body] of bad) {
    it(`${name} → 400 content_invalid,資料庫不變`, async () => {
      const r = await rpc("import_content", body);
      expect(r.status).toBe(400);
      expect(r.text).toContain("content_invalid");
      expect(counts()).toBe("0,0,0");
    });
  }
});

describe("題目版本不可變:內容或 serial 變動 → 新版本(AC-CONTENT-05)", () => {
  const base = () => seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 30)]);

  it("改題目文字 → 新增一個版本,舊版本一字不動,目前版本指向新的", () => {
    expect(importPack(base()).status).toBe(0);
    const oldRow = sql("select id || '|' || question || '|' || answer || '|' || serial from puzzle_versions where puzzle_id = 's-c'").out;
    const r = importPack(seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 30, { q: '"改過的題目"' })]));
    expect(r.status, r.stderr).toBe(0);
    expect(versionsOf("s-c")).toBe(2);
    expect(currentQuestion("s-c")).toBe("改過的題目");
    expect(sql(`select count(*) from puzzle_versions where puzzle_id = 's-c' and id || '|' || question || '|' || answer || '|' || serial = '${oldRow}'`).out).toBe("1");
    expect(versionsOf("s-a")).toBe(1);
    expect(versionsOf("s-b")).toBe(1);
  });

  it("改答案 → 新版本", () => {
    expect(importPack(base()).status).toBe(0);
    expect(importPack(seqPack([seq("s-a", 10, { a: '"另一個答案"' }), seq("s-b", 20), seq("s-c", 30)])).status).toBe(0);
    expect(versionsOf("s-a")).toBe(2);
  });

  it("只改 serial(題目與答案都沒動)→ 新版本,目前 serial 是新的", () => {
    expect(importPack(base()).status).toBe(0);
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 15)])).status).toBe(0);
    expect(versionsOf("s-c")).toBe(2);
    expect(currentSerial("s-c")).toBe("15");
  });

  it("完全相同的內容重複匯入 → 不產生新版本,筆數不變", () => {
    expect(importPack(base()).status).toBe(0);
    const before = counts();
    const r = importPack(base());
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("沒有變動");
    expect(counts()).toBe(before);
  });

  it("匯入回報新增了幾個版本", () => {
    expect(importPack(base()).status).toBe(0);
    const r = importPack(seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 30, { q: '"改過"' })]));
    expect(r.stdout).toMatch(/新版本\s*1|1\s*個新版本/);
  });

  it("改回舊內容(A→B→A)→ 重用舊版本、不產生第三個版本,目前版本指回舊的", () => {
    expect(importPack(base()).status).toBe(0);
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 30, { q: '"B"' })])).status).toBe(0);
    const r = importPack(base());
    expect(r.status, r.stderr).toBe(0);
    expect(versionsOf("s-c")).toBe(2);
    expect(currentQuestion("s-c")).toBe("題目 s-c");
  });

  it("random 題庫改內容同樣產生新版本(兩種模式相同)", () => {
    const mk = (q: string) => packYaml({ id: "r1", pick: 1, puzzles: [{ id: "r-a", q: `"${q}"` }, { id: "r-b" }] });
    expect(runImport(makePacks({ r1: mk("舊") })).status).toBe(0);
    expect(runImport(makePacks({ r1: mk("新") })).status).toBe(0);
    expect(versionsOf("r-a")).toBe(2);
    expect(currentQuestion("r-a")).toBe("新");
  });

  it("版本列仍然不可改、不可刪(資料庫層)", () => {
    expect(importPack(base()).status).toBe(0);
    expect(sql("update puzzle_versions set question = 'x' where puzzle_id = 's-a'").status).not.toBe(0);
    expect(sql("delete from puzzle_versions where puzzle_id = 's-a'").status).not.toBe(0);
  });
});

describe("封存:從匯入包移除題目就是下架,不是刪除(AC-CONTENT-09 匯入端)", () => {
  it("題目從匯入包拿掉 → 封存,版本與資料列都還在", () => {
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 30)])).status).toBe(0);
    const before = versionsOf("s-b");
    const r = importPack(seqPack([seq("s-a", 10), seq("s-c", 30)]));
    expect(r.status, r.stderr).toBe(0);
    expect(sql("select archived from puzzles where puzzle_id = 's-b'").out).toBe("t");
    expect(sql("select archived from puzzles where puzzle_id = 's-a'").out).toBe("f");
    expect(versionsOf("s-b")).toBe(before);
  });

  it("封存後題庫清單的題數變少", async () => {
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20), seq("s-c", 30)])).status).toBe(0);
    expect(importPack(seqPack([seq("s-a", 10), seq("s-c", 30)])).status).toBe(0);
    expect((await listThemes()).find((t) => t.theme_id === "s1").count).toBe(2);
  });

  it("封存的題目又加回匯入包、內容相同 → 解除封存,不產生新版本", () => {
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20)])).status).toBe(0);
    expect(importPack(seqPack([seq("s-a", 10)])).status).toBe(0);
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20)])).status).toBe(0);
    expect(sql("select archived from puzzles where puzzle_id = 's-b'").out).toBe("f");
    expect(versionsOf("s-b")).toBe(1);
  });

  it("封存的 serial 可以讓給新題目使用", () => {
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20)])).status).toBe(0);
    const r = importPack(seqPack([seq("s-a", 10), seq("s-new", 20)]));
    expect(r.status, r.stderr).toBe(0);
  });

  it("random 題庫移除題目同樣封存,pick 仍可用", async () => {
    const mk = (pick: number, ids: string[]) => packYaml({ id: "r1", pick, puzzles: ids.map((id) => ({ id })) });
    expect(runImport(makePacks({ r1: mk(2, ["r-a", "r-b", "r-c"]) })).status).toBe(0);
    expect(runImport(makePacks({ r1: mk(1, ["r-a"]) })).status).toBe(0);
    expect(sql("select count(*) from puzzles where archived").out).toBe("2");
    expect((await listThemes()).find((t) => t.theme_id === "r1").pick).toBe(1);
  });

  it("只影響這份匯入包的題庫:其他題庫的題目不會被封存", () => {
    const r1 = packYaml({ id: "ta", pick: 1, puzzles: [{ id: "ta-1" }] });
    const r2 = packYaml({ id: "tb", pick: 1, puzzles: [{ id: "tb-1" }] });
    expect(runImport(makePacks({ a: r1, b: r2 })).status).toBe(0);
    expect(runImport(makePacks({ a: r1 })).status).toBe(0); // 只匯入 a
    expect(sql("select count(*) from puzzles where archived").out).toBe("0");
  });

  it("封存與新版本在同一次失敗的匯入中一起回滾", () => {
    expect(importPack(seqPack([seq("s-a", 10), seq("s-b", 20)])).status).toBe(0);
    const before = counts();
    const archivedBefore = sql("select count(*) from puzzles where archived").out;
    // 第二個題庫會被資料庫這一關擋下(題目 ID 屬於別的題庫)
    expect(runImport(makePacks({
      s1: seqPack([seq("s-a", 10, { q: '"改"' })]),
      s2: packYaml({ id: "other", pick: 1, puzzles: [{ id: "s-b" }] }),
    })).status).toBe(1);
    expect(counts()).toBe(before);
    expect(sql("select count(*) from puzzles where archived").out).toBe(archivedBefore);
  });
});
