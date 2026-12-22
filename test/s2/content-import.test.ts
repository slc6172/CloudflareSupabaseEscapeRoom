// AC-CONTENT-01、03、04(random)、07 與 AC-CREATE-06(S2;sequential 與版本在 sequential-versions.test.ts):內容匯入管線的輸入(匯入包)與輸出(資料庫與 themes.json)。
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql, rpc } from "../support/stack";
import { ROOT, packYaml, makePacks, runImport, runThemes, resetContent, counts, listThemes } from "./helpers";

beforeEach(resetContent);

const p = (id: string, extra: Partial<{ q: string; a: string; extra: string }> = {}) => ({ id, ...extra });

describe("內建示範匯入包(AC-CONTENT-01)", () => {
  it("匯入後至少有一個題庫足以開房,每題有必要欄位,題目 ID 唯一", async () => {
    const r = runImport(path.join(ROOT, "content/packs"));
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const themes = await listThemes();
    expect(themes.length).toBeGreaterThanOrEqual(1);
    const demo = themes.find((t) => t.theme_id === "demo-castle")!;
    expect(demo.mode).toBe("random");
    expect(demo.pick).toBeGreaterThanOrEqual(1);
    const total = Number(sql("select count(*) from puzzles where theme_id = 'demo-castle'").out);
    expect(total).toBeGreaterThanOrEqual(demo.pick); // 足以開房
    expect(sql("select count(*) from puzzle_versions where btrim(question) = '' or btrim(answer) = ''").out).toBe("0");
    expect(sql("select count(*) - count(distinct puzzle_id) from puzzle_versions").out).toBe("0");
  });

  it("重複匯入不產生重複資料,也不產生多餘版本", () => {
    const dir = path.join(ROOT, "content/packs");
    expect(runImport(dir).status).toBe(0);
    const first = counts();
    const again = runImport(dir);
    expect(again.status, again.stderr).toBe(0);
    expect(counts()).toBe(first);
    expect(again.stdout).toMatch(/沒有變動|unchanged/);
  });

  it("舊版示範題的答案保持字串(例如 40、64),沒有被轉型", () => {
    expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
    expect(sql("select answer from puzzle_versions where puzzle_id = 'demo-01'").out).toBe("40");
  });
});

describe("答案轉型檢查(AC-CONTENT-03)", () => {
  const coerced: Array<[string, string]> = [
    ["007", "被轉成數字 7、失去前導零"],
    ["1e3", "科學記號,會被轉成 1000"],
    ["true", "布林"],
    ["false", "布林"],
    ["null", "null"],
    ["~", "null"],
    ["2024-01-01", "日期"],
    ["0x1F", "十六進位數字"],
    ["12", "數字"],
    ["-3", "負數"],
    ["3.14", "小數"],
    ["yes", "YAML 1.1 的布林"],
    ["No", "YAML 1.1 的布林"],
    ["on", "YAML 1.1 的布林"],
    ["", "空值(null)"],
  ];
  for (const [raw, why] of coerced) {
    it(`未加引號的答案 ${JSON.stringify(raw)}(${why})→ 拒絕,指出是哪一題,資料庫不變`, () => {
      const dir = makePacks({ t1: packYaml({ puzzles: [p("t1-a"), p("bad-one", { a: raw }), p("t1-c")] }) });
      const before = counts();
      const r = runImport(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("bad-one");
      expect(r.stderr).toContain("答案");
      expect(counts()).toBe(before);
    });
  }

  it("加引號的 \"007\" 被接受,前導零保留", () => {
    const dir = makePacks({ t1: packYaml({ puzzles: [p("t1-a", { a: '"007"' }), p("t1-b", { a: "'1e3'" }), p("t1-c", { a: "plain text" })] }) });
    const r = runImport(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(sql("select answer from puzzle_versions where puzzle_id = 't1-a'").out).toBe("007");
    expect(sql("select answer from puzzle_versions where puzzle_id = 't1-b'").out).toBe("1e3");
    expect(sql("select answer from puzzle_versions where puzzle_id = 't1-c'").out).toBe("plain text");
  });

  it("答案是清單或物件 → 拒絕", () => {
    for (const raw of ["[a, b]", "{x: 1}"]) {
      const dir = makePacks({ t1: packYaml({ puzzles: [p("t1-a"), p("bad-one", { a: raw })] }) });
      const r = runImport(dir);
      expect(r.status, raw).toBe(1);
      expect(r.stderr).toContain("bad-one");
    }
  });
});

describe("驗證失敗:指出原因、資料庫不變(AC-CONTENT-04 random 部分與其他)", () => {
  const cases: Array<[string, () => Record<string, string>, RegExp]> = [
    ["pick 大於題數", () => ({ t1: packYaml({ pick: 5, puzzles: [p("t1-a"), p("t1-b")] }) }), /pick/],
    ["pick 為 0(低於全域下限)", () => ({ t1: packYaml({ pick: 0, puzzles: [p("t1-a"), p("t1-b")] }) }), /pick/],
    ["pick 超過全域上限", () => ({ t1: packYaml({ pick: 101, puzzles: Array.from({ length: 101 }, (_, i) => p(`t1-${i}`)) }) }), /pick/],
    ["pick 不是整數", () => ({ t1: packYaml({ pick: "2.5", puzzles: [p("t1-a"), p("t1-b"), p("t1-c")] }) }), /pick/],
    ["random 缺少 pick", () => ({ t1: packYaml({ pick: null, puzzles: [p("t1-a"), p("t1-b")] }) }), /pick/],
    ["模式不合法", () => ({ t1: packYaml({ mode: "chaos", puzzles: [p("t1-a")] }) }), /mode/],
    ["同一份匯入包內題目 ID 重複", () => ({ t1: packYaml({ pick: 1, puzzles: [p("dup"), p("dup")] }) }), /dup/],
    ["題目 ID 格式不合法(大寫)", () => ({ t1: packYaml({ pick: 1, puzzles: [p("Bad-Id")] }) }), /Bad-Id/],
    ["題目 ID 格式不合法(底線與空白)", () => ({ t1: packYaml({ pick: 1, puzzles: [{ id: '"a b_c"', q: '"x"', a: '"y"' }] }) }), /a b_c/],
    ["題庫 ID 格式不合法", () => ({ t1: packYaml({ id: "Bad_Theme", pick: 1, puzzles: [p("t1-a")] }) }), /theme/],
    ["兩份匯入包使用同一個題庫 ID", () => ({ a: packYaml({ id: "same", pick: 1, puzzles: [p("a-1")] }), b: packYaml({ id: "same", pick: 1, puzzles: [p("b-1")] }) }), /same/],
    ["兩份匯入包有相同的題目 ID(全站唯一)", () => ({ a: packYaml({ id: "ta", pick: 1, puzzles: [p("shared")] }), b: packYaml({ id: "tb", pick: 1, puzzles: [p("shared")] }) }), /shared/],
    ["缺少題目文字", () => ({ t1: packYaml({ pick: 1, puzzles: [{ id: "t1-a", q: '""' }] }) }), /t1-a/],
    ["題目過長", () => ({ t1: packYaml({ pick: 1, puzzles: [{ id: "t1-a", q: `"${"長".repeat(1001)}"` }] }) }), /t1-a/],
    ["答案過長", () => ({ t1: packYaml({ pick: 1, puzzles: [{ id: "t1-a", a: `"${"x".repeat(101)}"` }] }) }), /t1-a/],
    ["答案只有空白", () => ({ t1: packYaml({ pick: 1, puzzles: [{ id: "t1-a", a: '"   "' }] }) }), /t1-a/],
    ["缺少答案欄位(例如拼成 answr)", () => ({ t1: packYaml({ pick: 1, puzzles: [{ id: "t1-a", a: undefined, extra: "    answr: x" }] }).replace('    answer: "ans-t1-a"\n', "") }), /t1-a/],
    ["題目有未知欄位", () => ({ t1: packYaml({ pick: 1, puzzles: [p("t1-a", { extra: "    hint: 提示" })] }) }), /hint/],
    ["題庫有未知欄位", () => ({ t1: packYaml({ pick: 1, puzzles: [p("t1-a")], themeExtra: "  secret: x" }) }), /secret/],
    ["附檔尚未支援(不可悄悄忽略)", () => ({ t1: packYaml({ pick: 1, puzzles: [p("t1-a", { extra: "    media:\n      - kind: image\n        file: a.png\n        alt: 說明" })] }) }), /media/],
    ["題庫簡介過長", () => ({ t1: packYaml({ pick: 1, description: `"${"字".repeat(201)}"`, puzzles: [p("t1-a")] }) }), /description/],
    ["題庫名稱缺少", () => ({ t1: packYaml({ pick: 1, name: '""', puzzles: [p("t1-a")] }) }), /name/],
    ["YAML 語法錯誤", () => ({ t1: "theme: [unclosed\npuzzles: ::: \n" }), /pack\.yaml/],
    ["YAML 有重複的鍵", () => ({ t1: packYaml({ pick: 1, puzzles: [p("t1-a")] }).replace("  mode: random", "  mode: random\n  mode: random") }), /mode|重複|duplicate/i],
    ["沒有任何題目", () => ({ t1: "theme:\n  id: t1\n  name: x\n  description: y\n  mode: random\n  pick: 1\npuzzles: []\n" }), /puzzles|題目/],
  ];
  for (const [name, build, re] of cases) {
    it(`${name} → 拒絕並指出原因,資料庫不變`, () => {
      const dir = makePacks(build());
      const before = counts();
      const r = runImport(dir);
      expect(r.status, r.stdout).toBe(1);
      expect(r.stderr).toMatch(re);
      expect(counts()).toBe(before);
    });
  }

  for (const [name, build, re] of cases) {
    it(`${name} → 離線就被擋下(資料庫連不上也一樣,證明不是靠資料庫那一關)`, () => {
      const r = runImport(makePacks(build()), [], { REST_URL: "http://127.0.0.1:1" });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(re);
      expect(r.stderr).toContain("離線驗證未通過");
      expect(r.stderr).not.toContain("無法連線資料庫");
    });
  }

  it("多份匯入包中有一份不合法 → 全部不匯入(原子)", () => {
    const dir = makePacks({
      good: packYaml({ id: "good", pick: 1, puzzles: [p("good-1"), p("good-2")] }),
      bad: packYaml({ id: "bad", pick: 9, puzzles: [p("bad-1")] }),
    });
    const r = runImport(dir);
    expect(r.status).toBe(1);
    expect(counts()).toBe("0,0,0");
  });

  it("題目 ID 已屬於資料庫裡另一個題庫 → 拒絕,資料庫不變", () => {
    expect(runImport(makePacks({ a: packYaml({ id: "ta", pick: 1, puzzles: [p("shared")] }) })).status).toBe(0);
    const before = counts();
    const r = runImport(makePacks({ b: packYaml({ id: "tb", pick: 1, puzzles: [p("shared")] }) }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("shared");
    expect(counts()).toBe(before);
  });

  it("題庫的名稱、簡介、pick 可以更新(中繼資料不是版本化內容)", async () => {
    expect(runImport(makePacks({ t1: packYaml({ pick: 1, name: "舊名稱", puzzles: [p("t1-a"), p("t1-b")] }) })).status).toBe(0);
    const r = runImport(makePacks({ t1: packYaml({ pick: 2, name: "新名稱", puzzles: [p("t1-a"), p("t1-b")] }) }));
    expect(r.status, r.stderr).toBe(0);
    const t = (await listThemes()).find((x) => x.theme_id === "t1");
    expect(t.name).toBe("新名稱");
    expect(t.pick).toBe(2);
  });
});

describe("題目版本不可變(資料庫層)", () => {
  it("直接改或刪版本內容都被拒絕", () => {
    expect(runImport(makePacks({ t1: packYaml({ pick: 1, puzzles: [p("t1-a")] }) })).status).toBe(0);
    expect(sql("update puzzle_versions set answer = 'hacked' where puzzle_id = 't1-a'").status).not.toBe(0);
    expect(sql("delete from puzzle_versions where puzzle_id = 't1-a'").status).not.toBe(0);
    expect(sql("select answer from puzzle_versions where puzzle_id = 't1-a'").out).toBe("ans-t1-a");
  });
});

describe("資料庫是第二道關(直接呼叫 RPC 也會檢查)", () => {
  const pack = (over: any = {}) => ({ p_packs: [{ theme: { id: "t1", name: "n", description: "d", mode: "random", pick: 1, ...over.theme }, puzzles: over.puzzles ?? [{ id: "t1-a", question: "q", answer: "a" }] }] });
  it("合法 payload 可匯入", async () => {
    const r = await rpc("import_content", pack());
    expect(r.status, r.text).toBe(200);
  });
  it("pick 大於題數 → 拒絕", async () => {
    const r = await rpc("import_content", pack({ theme: { pick: 3 } }));
    expect(r.status).toBe(400);
    expect(r.text).toContain("content_invalid");
  });
  it("pick 超出資料庫設定的全域界線 → 拒絕", async () => {
    const r = await rpc("import_content", pack({ theme: { pick: 0 } }));
    expect(r.status).toBe(400);
  });
  it("答案不是字串(例如被轉成數字)→ 拒絕", async () => {
    const r = await rpc("import_content", pack({ puzzles: [{ id: "t1-a", question: "q", answer: 7 }] }));
    expect(r.status).toBe(400);
  });
  it("題目 ID 格式不合法 → 拒絕", async () => {
    const r = await rpc("import_content", pack({ puzzles: [{ id: "Bad ID", question: "q", answer: "a" }] }));
    expect(r.status).toBe(400);
  });
  it("失敗時資料庫沒有任何變動", async () => {
    await rpc("import_content", pack({ theme: { pick: 3 } }));
    expect(counts()).toBe("0,0,0");
  });
  it("anon 不能呼叫匯入或讀取題庫表", async () => {
    // 用正確的參數呼叫(參數不符時 PostgREST 回 404,會讓測試誤以為已被拒絕)。
    const calls: Array<[string, unknown]> = [
      ["rpc/import_content", { p_packs: [{ theme: { id: "x", name: "n", description: "d", mode: "random", pick: 1 }, puzzles: [{ id: "x-1", question: "q", answer: "a" }] }] }],
      ["rpc/list_themes", {}],
    ];
    for (const [path, body] of calls) {
      const res = await fetch(`${process.env.S1_REST_URL}/${path}`, { method: "POST", headers: { "content-type": "application/json", apikey: process.env.S1_ANON_JWT!, authorization: `Bearer ${process.env.S1_ANON_JWT}` }, body: JSON.stringify(body) });
      expect([401, 403], path).toContain(res.status);
    }
    expect(counts()).toBe("0,0,0");
    for (const t of ["themes", "puzzles", "puzzle_versions"]) {
      const res = await fetch(`${process.env.S1_REST_URL}/${t}`, { headers: { apikey: process.env.S1_ANON_JWT!, authorization: `Bearer ${process.env.S1_ANON_JWT}` } });
      expect([401, 403, 404], t).toContain(res.status);
    }
  });
});

describe("題庫清單與 themes.json(AC-CONTENT-07、AC-CREATE-06)", () => {
  const out = () => path.join(mkdtempSync(path.join(tmpdir(), "themes-")), "themes.json");

  it("只含公開欄位:不含答案、題目文字或題庫總題數", () => {
    expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
    const f = out();
    const r = runThemes(f);
    expect(r.status, r.stderr).toBe(0);
    const raw = readFileSync(f, "utf8");
    const list = JSON.parse(raw);
    expect(list.length).toBeGreaterThanOrEqual(1);
    for (const t of list) {
      // random 只公開 pick(不公開總題數);sequential 公開題數 count(全部都要玩,不是祕密)。
      expect(Object.keys(t).sort()).toEqual(t.mode === "random" ? ["description", "mode", "name", "pick", "theme_id"] : ["count", "description", "mode", "name", "theme_id"]);
    }
    const secrets = sql("select question || chr(10) || answer from puzzle_versions").out.split("\n").filter((x) => x.length >= 2);
    for (const s of new Set(secrets)) if (s.length >= 3) expect(raw, `不應含有 ${s}`).not.toContain(s);
    expect(raw).not.toMatch(/answer|question/);
  });

  it("清單依 theme_id 穩定排序", async () => {
    expect(runImport(makePacks({
      c: packYaml({ id: "c-theme", pick: 1, puzzles: [p("c-1")] }),
      a: packYaml({ id: "a-theme", pick: 1, puzzles: [p("a-1")] }),
      b: packYaml({ id: "b-theme", pick: 1, puzzles: [p("b-1")] }),
    })).status).toBe(0);
    expect((await listThemes()).map((t) => t.theme_id)).toEqual(["a-theme", "b-theme", "c-theme"]);
  });

  it("題數不足的題庫不出現在清單(例如日後有題目被封存)", async () => {
    expect(runImport(makePacks({ t1: packYaml({ id: "ok-theme", pick: 1, puzzles: [p("ok-1")] }) })).status).toBe(0);
    const ins = sql(`
      insert into themes(theme_id, name, description, mode, pick) values ('thin', '題數不足', 'd', 'random', 5);
      insert into puzzles(puzzle_id, theme_id) values ('thin-1', 'thin'), ('thin-2', 'thin');
      insert into puzzle_versions(puzzle_id, content_hash, question, answer) values ('thin-1', 'h1', 'q', 'a'), ('thin-2', 'h2', 'q', 'a');`);
    expect(ins.status, ins.err).toBe(0);
    const ids = (await listThemes()).map((t) => t.theme_id);
    expect(ids).toContain("ok-theme");
    expect(ids).not.toContain("thin");
  });

  it("沒有任何題庫時產生空清單(不是錯誤)", () => {
    const f = out();
    const r = runThemes(f);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual([]);
  });
});

describe("離線檢查模式(--check):CI 的 verify 工作用,不需要資料庫與金鑰", () => {
  const check = (dir: string) => {
    const { spawnSync } = require("node:child_process");
    return spawnSync("node", [path.join(ROOT, "scripts/content/import.mjs"), "--check", "--packs", dir], { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH! } });
  };
  it("內建示範匯入包通過", () => {
    const r = check(path.join(ROOT, "content/packs"));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("通過");
  });
  it("不合法的匯入包被擋下,並指出是哪一題", () => {
    const r = check(makePacks({ t1: packYaml({ pick: 1, puzzles: [{ id: "bad-one", a: "007" }] }) }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("bad-one");
  });
  it("跨匯入包的重複 ID 也會被擋下", () => {
    const r = check(makePacks({ a: packYaml({ id: "ta", pick: 1, puzzles: [{ id: "shared" }] }), b: packYaml({ id: "tb", pick: 1, puzzles: [{ id: "shared" }] }) }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("shared");
  });
});
