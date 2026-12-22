// 第 11 張(階段 1):房間、玩家、工作階段的資料庫層。AC-CREATE-01~05、07、CONC-01、SESS-02、SESS-04、PROG-01、02、SEC-15、JOIN-10。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { rpc, sql, restUrl } from "../support/stack";
import { ROOT, runImport, resetContent, packYaml, makePacks } from "../s2/helpers";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // SPEC §3:32 字元,去除 0 O 1 I
const hex = (n: number, ch = "a") => ch.repeat(n);
const createArgs = (over: Record<string, unknown> = {}) => ({
  p_theme_id: "demo-castle", p_nickname: "小明", p_nickname_key: "小明",
  p_pin_salt: hex(32, "1"), p_pin_hash: hex(64, "2"), p_pin_params: "pbkdf2-sha256:600000+hmac-sha256",
  p_session_hash: hex(64, "3"), ...over,
});
const create = (over: Record<string, unknown> = {}) => rpc("create_room", createArgs(over));
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions)").out;
let sessionN = 0;
const freshSession = () => (++sessionN).toString(16).padStart(64, "0");

beforeAll(() => {
  resetContent();
  expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  // 第二個題庫:讓「只來自該題庫」的檢查能偵測抽題跨題庫。
  const other = makePacks({ other: packYaml({ id: "other-theme", name: "另一個題庫", pick: 3, puzzles: Array.from({ length: 12 }, (_, i) => ({ id: `other-${i}` })) }) });
  expect(runImport(other).status).toBe(0);
});
beforeEach(() => { expect(sql("truncate rooms cascade").status).toBe(0); });

describe("房間代碼(AC-CREATE-01、02)", () => {
  it("恰為設定的長度(預設 8 碼),字元全部來自 32 字元字集", async () => {
    for (let i = 0; i < 50; i++) {
      const code = (await rpc("generate_room_code")).json as string;
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      for (const ch of code) expect(ALPHABET).toContain(ch);
    }
    expect(ALPHABET.length).toBe(32);
    for (const bad of "01OI") expect(ALPHABET).not.toContain(bad);
  });

  it("大量產生:每個位置都用到全部 32 個字元且沒有明顯偏差,代碼互不相同", async () => {
    const N = 4000;
    const codes: string[] = [];
    for (let i = 0; i < N; i += 200) {
      const batch = await Promise.all(Array.from({ length: 200 }, () => rpc("generate_room_code")));
      for (const r of batch) codes.push(r.json as string);
    }
    expect(new Set(codes).size).toBe(N);
    for (let pos = 0; pos < 8; pos++) {
      const freq = new Map<string, number>();
      for (const c of codes) freq.set(c[pos], (freq.get(c[pos]) ?? 0) + 1);
      expect(freq.size, `位置 ${pos} 沒有用到全部字元`).toBe(32);
      const expected = N / 32; // 125
      for (const [ch, n] of freq) expect(n, `位置 ${pos} 的 ${ch}`).toBeGreaterThan(expected * 0.45), expect(n).toBeLessThan(expected * 1.6);
    }
  });

  it("使用密碼學安全亂數:原始碼不呼叫 random(),也不使用 setseed", () => {
    const def = sql("select pg_get_functiondef('public.generate_room_code'::regproc)").out;
    expect(def).toContain("gen_random_uuid");
    expect(def).not.toMatch(/\brandom\s*\(/i);
    expect(def).not.toMatch(/setseed/i);
  });

  it("代碼長度跟著設定(room_code_length)", async () => {
    expect(sql("update app_config set value = '10'::jsonb where name = 'room_code_length'").status).toBe(0);
    try {
      expect(((await rpc("generate_room_code")).json as string).length).toBe(10);
    } finally { sql("update app_config set value = '8'::jsonb where name = 'room_code_length'"); }
  });
});

describe("建房(AC-CREATE-04、09、NEW-01、PROG-01)", () => {
  it("成功:快照 pick 個不重複、只來自該題庫的題目版本;進度為第 1 關;建房者是玩家並有工作階段", async () => {
    const res = await create({ p_session_hash: freshSession() });
    expect(res.status, res.text).toBe(200);
    const state = res.json;
    expect(state.room_code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(state.status).toBe("active");
    expect(state.progress).toBe(1);
    expect(state.total).toBe(5); // demo-castle 的 pick
    expect(state.theme).toEqual({ theme_id: "demo-castle", name: "示範:古堡驚魂" });
    expect(typeof state.question).toBe("string");
    expect(state.question.length).toBeGreaterThan(0);

    const n = sql(`select cardinality(puzzle_version_ids) from rooms where room_code = '${state.room_code}'`).out;
    expect(n).toBe("5");
    const distinct = sql(`select count(distinct x) from rooms, unnest(puzzle_version_ids) x where room_code = '${state.room_code}'`).out;
    expect(distinct).toBe("5");
    const fromTheme = sql(`select count(*) from rooms r, unnest(r.puzzle_version_ids) x join puzzle_versions v on v.id = x join puzzles p on p.puzzle_id = v.puzzle_id where r.room_code = '${state.room_code}' and p.theme_id = 'demo-castle'`).out;
    expect(fromTheme).toBe("5");
    expect(counts()).toBe("1,1,1");
    expect(sql(`select p.nickname || '|' || p.nickname_key from players p where room_code = '${state.room_code}'`).out).toBe("小明|小明");
  });

  it("多次建房:每個房間的每一題都只來自所選題庫(不會混進另一個題庫的題目)", async () => {
    for (let i = 0; i < 12; i++) {
      const state = (await create({ p_session_hash: freshSession(), p_nickname: `q${i}`, p_nickname_key: `q${i}` })).json;
      const foreign = sql(`select count(*) from rooms r, unnest(r.puzzle_version_ids) x join puzzle_versions v on v.id = x join puzzles p on p.puzzle_id = v.puzzle_id where r.room_code = '${state.room_code}' and p.theme_id <> 'demo-castle'`).out;
      expect(foreign, `房間 ${state.room_code}`).toBe("0");
    }
    const other = (await create({ p_theme_id: "other-theme", p_session_hash: freshSession(), p_nickname: "o", p_nickname_key: "o" })).json;
    expect(other.total).toBe(3);
  });

  it("順序即遊玩順序,第一關就是目前的題目;多次建房的抽題與順序不全相同", async () => {
    const orders = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const state = (await create({ p_session_hash: freshSession(), p_nickname: `p${i}`, p_nickname_key: `p${i}` })).json;
      const first = sql(`select v.question from rooms r join puzzle_versions v on v.id = r.puzzle_version_ids[1] where room_code = '${state.room_code}'`).out;
      expect(state.question).toBe(first);
      orders.add(sql(`select array_to_string(puzzle_version_ids, ',') from rooms where room_code = '${state.room_code}'`).out);
    }
    expect(orders.size).toBeGreaterThan(1);
  });

  it("狀態不含答案、PIN 雜湊、鹽、工作階段雜湊", async () => {
    const res = await create({ p_session_hash: freshSession(), p_pin_hash: hex(64, "e"), p_pin_salt: hex(32, "d") });
    const text = JSON.stringify(res.json);
    expect(text).not.toMatch(/answer/i);
    expect(text).not.toContain(hex(64, "e"));
    expect(text).not.toContain(hex(32, "d"));
    const answers = sql("select answer from puzzle_versions").out.split("\n");
    const q = res.json.question as string;
    for (const a of answers) if (a.length >= 3) expect(q.includes(a) ? "題目文字本身可含數字" : text.includes(`"${a}"`)).not.toBe(true);
  });

  it("進度超過題目總數 → 沒有目前題目,狀態為已破關(AC-PROG-02)", async () => {
    const state = (await create({ p_session_hash: freshSession() })).json;
    expect(sql(`update rooms set progress = 6 where room_code = '${state.room_code}'`).status).toBe(0);
    const after = (await rpc("get_room_state", { p_room_code: state.room_code })).json;
    expect(after.question).toBeNull();
    expect(after.status).toBe("solved");
    expect(after.progress).toBe(6);
    expect(after.total).toBe(5);
  });

  it("不存在的房間 → ROOM_NOT_FOUND 的內部錯誤碼", async () => {
    const res = await rpc("get_room_state", { p_room_code: "ABCDEFGH" });
    expect(res.status).toBe(400);
    expect(res.text).toContain("app_error:ROOM_NOT_FOUND");
  });
});

describe("拒絕的建房:INVALID_INPUT,而且不寫入任何資料(AC-CREATE-05、07、CONC-01)", () => {
  const invalid: Array<[string, Record<string, unknown>]> = [
    ["未知題庫", { p_theme_id: "no-such-theme" }],
    ["題庫 ID 格式不對", { p_theme_id: "Bad Theme!" }],
    ["暱稱為空", { p_nickname: "", p_nickname_key: "" }],
    ["暱稱超過設定的長度", { p_nickname: "a".repeat(21), p_nickname_key: "a".repeat(21) }],
    ["暱稱鍵為空", { p_nickname_key: "" }],
    ["鹽的格式不對", { p_pin_salt: "not-hex" }],
    ["雜湊的格式不對", { p_pin_hash: "abc" }],
    ["工作階段雜湊格式不對", { p_session_hash: "abc" }],
  ];
  for (const [name, over] of invalid) {
    it(`${name} → 內部錯誤碼 INVALID_INPUT,資料庫不變`, async () => {
      const res = await create({ p_session_hash: freshSession(), ...over });
      expect(res.status).toBe(400);
      expect(res.text).toContain("app_error:INVALID_INPUT");
      expect(counts()).toBe("0,0,0");
    });
  }

  it("題庫題數少於所需 → INVALID_INPUT,不寫入任何資料", async () => {
    const ins = sql(`
      insert into themes(theme_id, name, description, mode, pick) values ('thin', '題數不足', 'd', 'random', 5);
      insert into puzzles(puzzle_id, theme_id) values ('thin-1', 'thin'), ('thin-2', 'thin');
      insert into puzzle_versions(puzzle_id, content_hash, question, answer) values ('thin-1', 'h1', 'q', 'a'), ('thin-2', 'h2', 'q', 'a');`);
    expect(ins.status, ins.err).toBe(0);
    const res = await create({ p_theme_id: "thin", p_session_hash: freshSession() });
    expect(res.status).toBe(400);
    expect(res.text).toContain("app_error:INVALID_INPUT");
    expect(counts()).toBe("0,0,0");
  });

  it("封存的題庫不能建房", async () => {
    expect(sql("update themes set archived = true where theme_id = 'demo-castle'").status).toBe(0);
    try {
      const res = await create({ p_session_hash: freshSession() });
      expect(res.status).toBe(400);
      expect(counts()).toBe("0,0,0");
    } finally { sql("update themes set archived = false where theme_id = 'demo-castle'"); }
  });

  it("中途任一步失敗沒有半成品:工作階段雜湊重複 → 整個交易回滾(沒有房間、沒有玩家)", async () => {
    const dup = freshSession();
    expect((await create({ p_session_hash: dup })).status).toBe(200);
    expect(counts()).toBe("1,1,1");
    const res = await create({ p_session_hash: dup, p_nickname: "另一位", p_nickname_key: "另一位" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(counts()).toBe("1,1,1"); // 沒有「有房間沒玩家」或「有玩家沒工作階段」
  });
});

describe("房間代碼衝突(AC-CREATE-03)", () => {
  const original = () => sql("select pg_get_functiondef('public.generate_room_code'::regproc)").out;
  const stub = (codes: string[]) => `
    create sequence if not exists public._stub_code_seq;
    select setval('public._stub_code_seq', 1, false);
    create or replace function public.generate_room_code() returns text language plpgsql volatile security definer set search_path = '' as $f$
    declare n bigint := nextval('public._stub_code_seq'); fixed text[] := array[${codes.map((c) => `'${c}'`).join(",")}];
    begin
      if n <= array_length(fixed, 1) then return fixed[n]; end if;
      return 'ZZZZ' || lpad(n::text, 4, '2');
    end $f$;`;

  it("兩個建房請求並行產生同一個候選代碼 → 後者在交易內發現衝突並重抽,兩人都成功", async () => {
    const saved = original();
    expect(sql(stub(["ABCDEFGH", "ABCDEFGH"])).status).toBe(0);
    try {
      const [a, b] = await Promise.all([
        create({ p_session_hash: freshSession(), p_nickname: "甲", p_nickname_key: "甲" }),
        create({ p_session_hash: freshSession(), p_nickname: "乙", p_nickname_key: "乙" }),
      ]);
      expect(a.status, a.text).toBe(200);
      expect(b.status, b.text).toBe(200);
      const codes = [a.json.room_code, b.json.room_code];
      expect(new Set(codes).size).toBe(2);
      expect(codes).toContain("ABCDEFGH");
      expect(counts()).toBe("2,2,2");
    } finally { sql(saved); sql("drop sequence if exists public._stub_code_seq"); }
  });

  it("連續多次衝突仍會重抽直到成功", async () => {
    const saved = original();
    expect(sql(stub(["AAAAAAAA", "AAAAAAAA", "AAAAAAAA", "AAAAAAAA"])).status).toBe(0);
    try {
      const first = await create({ p_session_hash: freshSession(), p_nickname: "甲", p_nickname_key: "甲" });
      expect(first.json.room_code).toBe("AAAAAAAA");
      const second = await create({ p_session_hash: freshSession(), p_nickname: "乙", p_nickname_key: "乙" });
      expect(second.status, second.text).toBe(200);
      expect(second.json.room_code).not.toBe("AAAAAAAA");
    } finally { sql(saved); sql("drop sequence if exists public._stub_code_seq"); }
  });

  it("還原後的函式仍是密碼學安全亂數版本(測試沒有污染資料庫)", () => {
    expect(original()).toContain("gen_random_uuid");
  });
});

describe("工作階段(AC-SESS-02、SESS-04)", () => {
  it("resolve_session 解析出該房間的該玩家;未知的雜湊 → null", async () => {
    const hash = freshSession();
    const state = (await create({ p_session_hash: hash })).json;
    const ok = (await rpc("resolve_session", { p_session_hash: hash })).json;
    expect(ok.room_code).toBe(state.room_code);
    expect(ok.nickname).toBe("小明");
    expect(ok.player_id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await rpc("resolve_session", { p_session_hash: freshSession() })).json).toBeNull();
    expect((await rpc("resolve_session", { p_session_hash: "not-a-hash" })).json).toBeNull();
  });

  it("每位玩家同時只有一個有效工作階段(資料表層級保證)", async () => {
    const state = (await create({ p_session_hash: freshSession() })).json;
    const pid = sql(`select player_id from players where room_code = '${state.room_code}'`).out;
    const second = sql(`insert into sessions(session_hash, player_id, room_code) values ('${freshSession()}', '${pid}', '${state.room_code}')`);
    expect(second.status).not.toBe(0);
  });

  it("房間被刪除時,玩家與工作階段一併消失(清除作業的前提)", async () => {
    const hash = freshSession();
    const state = (await create({ p_session_hash: hash })).json;
    expect(sql(`delete from rooms where room_code = '${state.room_code}'`).status).toBe(0);
    expect(counts()).toBe("0,0,0");
    expect((await rpc("resolve_session", { p_session_hash: hash })).json).toBeNull();
  });
});

describe("權限:資料表與 RPC 只給 service_role", () => {
  it("anon 不能呼叫任何新 RPC、也讀不到資料表", async () => {
    const jwt = process.env.S1_ANON_JWT!;
    // 用正確的參數呼叫:參數不符時 PostgREST 會回 404,那樣就測不到權限。
    const calls: Array<[string, unknown]> = [
      ["create_room", createArgs({ p_session_hash: freshSession() })],
      ["generate_room_code", {}],
      ["get_room_state", { p_room_code: "ABCDEFGH" }],
      ["resolve_session", { p_session_hash: freshSession() }],
    ];
    for (const [fn, body] of calls) {
      const res = await fetch(`${restUrl()}/rpc/${fn}`, { method: "POST", headers: { "content-type": "application/json", apikey: jwt, authorization: `Bearer ${jwt}` }, body: JSON.stringify(body) });
      expect([401, 403], fn).toContain(res.status);
    }
    expect(counts()).toBe("0,0,0");
    for (const t of ["rooms", "players", "sessions"]) {
      const res = await fetch(`${restUrl()}/${t}`, { headers: { apikey: jwt, authorization: `Bearer ${jwt}` } });
      expect([401, 403, 404], t).toContain(res.status);
      expect(sql(`set role anon; select count(*) from ${t}`).status, t).not.toBe(0);
    }
  });
});
