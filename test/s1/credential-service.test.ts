// 第 11 張(階段 2):Credential Service(Supabase Edge Function,以真實 Deno 在本機執行)。
// 測試只透過它的 HTTP 介面與資料庫內容。AC-SEC-15、AC-JOIN-10、AC-CREATE-08(部分)、AC-VAL-01~06(部分)。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { sql, serviceJwt, dumpData, stopRest, startRest, startExtraCredential } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const PEPPER = "local-test-pin-pepper-0123456789abcdef-0123456789";
const credUrl = () => process.env.S1_CRED_URL!;
const call = (body: unknown, headers: Record<string, string | null> = {}, raw?: string) => {
  const h: Record<string, string> = { "content-type": "application/json", apikey: serviceJwt() };
  for (const [k, v] of Object.entries(headers)) { if (v === null) delete h[k]; else h[k] = v; }
  return fetch(credUrl(), { method: "POST", headers: h, body: raw ?? JSON.stringify(body) });
};
let n = 0;
const sessionHash = () => (++n + 100000).toString(16).padStart(64, "0");
const create = (over: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) =>
  call({ action: "create_room", themeId: "demo-castle", nickname: "小明", pin: "73917391", sessionHash: sessionHash(), ...over }, headers);
const counts = () => sql("select (select count(*) from rooms) || ',' || (select count(*) from players) || ',' || (select count(*) from sessions)").out;

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(() => { expect(sql("truncate rooms cascade").status).toBe(0); });

/** 參考實作:用 Node 內建的 crypto 獨立算一次 PBKDF2-SHA256 再套 HMAC pepper。 */
const reference = (pin: string, saltHex: string, pepper: string) => {
  const derived = pbkdf2Sync(Buffer.from(pin, "utf8"), Buffer.from(saltHex, "hex"), 600_000, 32, "sha256");
  return createHmac("sha256", Buffer.from(pepper, "utf8")).update(derived).digest("hex");
};

describe("雜湊函式(在 Deno 內執行,與 Node 的獨立實作交叉驗證)", () => {
  const vectors = [
    { pin: "0042", salt: "00112233445566778899aabbccddeeff", pepper: PEPPER },
    { pin: "73917391", salt: "ffeeddccbbaa99887766554433221100", pepper: PEPPER },
    { pin: "0042", salt: "ffeeddccbbaa99887766554433221100", pepper: PEPPER },
    { pin: "0042", salt: "00112233445566778899aabbccddeeff", pepper: PEPPER + "x" },
    { pin: "042", salt: "00112233445566778899aabbccddeeff", pepper: PEPPER },
  ];
  const run = () => {
    const r = spawnSync("npx", ["deno", "run", "--allow-read", path.join(ROOT, "test/deno/hash-vectors.ts"), JSON.stringify(vectors)], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout.trim().split("\n").pop()!);
  };

  it("輸出等於獨立實作的 HMAC-SHA256(pepper, PBKDF2-SHA256(PIN, 鹽, 600000 次))", () => {
    const out = run();
    expect(out.params).toBe("pbkdf2-sha256:600000+hmac-sha256");
    for (const r of out.results) {
      expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.hash).toBe(reference(r.pin, r.salt, r.pepper));
    }
  });

  it("同一輸入結果相同(決定性);任何一項不同(PIN、鹽、pepper、前導零)結果都不同", () => {
    const a = run(), b = run();
    expect(a.results.map((r: any) => r.hash)).toEqual(b.results.map((r: any) => r.hash));
    expect(new Set(a.results.map((r: any) => r.hash)).size).toBe(vectors.length);
  });
});

describe("呼叫者驗證:只接受具名的 worker secret key", () => {
  const body = () => ({ action: "create_room", themeId: "demo-castle", nickname: "小明", pin: "73917391", sessionHash: sessionHash() });
  it("沒有 apikey → 401 INVALID_TOKEN,資料庫不變", async () => {
    const res = await call(body(), { apikey: null });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_TOKEN" } });
    expect(counts()).toBe("0,0,0");
  });
  for (const [name, key] of [["publishable key(anon)", "anon-placeholder"], ["隨便一個值", "sb_secret_not_the_real_one"], ["空字串", ""]] as const) {
    it(`${name} → 401,資料庫不變`, async () => {
      const k = name.startsWith("publishable") ? process.env.S1_ANON_JWT! : key;
      const res = await call(body(), { apikey: k });
      expect(res.status).toBe(401);
      expect(counts()).toBe("0,0,0");
    });
  }
  it("只有 Authorization: Bearer、沒有 apikey 也被拒絕", async () => {
    const res = await call(body(), { apikey: null, authorization: `Bearer ${serviceJwt()}` });
    expect(res.status).toBe(401);
  });
  it("驗證失敗的回應不含任何細節(例如期望的金鑰名稱)", async () => {
    const res = await call(body(), { apikey: "wrong" });
    expect(await res.text()).not.toMatch(/worker|SUPABASE_SECRET_KEYS|pepper/i);
  });
});

describe("建房:PIN 雜湊與儲存(AC-SEC-15、AC-JOIN-10)", () => {
  it("成功:回傳房間狀態;資料庫的雜湊 = 用 pepper 處理的 PBKDF2(可用資料庫裡的鹽重算)", async () => {
    const res = await create();
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.room_code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(body.data.total).toBe(5);
    const row = sql("select pin_salt || '|' || pin_hash || '|' || pin_params from players").out.split("|");
    expect(row[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(row[1]).toBe(reference("73917391", row[0], PEPPER));
    expect(row[2]).toBe("pbkdf2-sha256:600000+hmac-sha256");
  });

  it("同一個 PIN 在兩位玩家得到不同的鹽與不同的雜湊", async () => {
    expect((await create({ nickname: "甲", pin: "73917391" })).status).toBe(200);
    expect((await create({ nickname: "乙", pin: "73917391" })).status).toBe(200);
    const rows = sql("select pin_salt || '|' || pin_hash from players order by nickname").out.split("\n").map((r) => r.split("|"));
    expect(rows.length).toBe(2);
    expect(rows[0][0]).not.toBe(rows[1][0]);
    expect(rows[0][1]).not.toBe(rows[1][1]);
  });

  it("資料庫任何地方都沒有明文 PIN,也沒有 pepper(資料與函式定義都檢查)", async () => {
    const pin = "73917391";
    expect((await create({ pin })).status).toBe(200);
    const dump = dumpData();
    expect(dump).not.toContain(pin);
    expect(dump).not.toContain(PEPPER);
    expect(sql(`select count(*) from pg_proc where prosrc like '%${PEPPER}%'`).out).toBe("0");
    expect(sql("select count(*) from pg_settings where setting like '%local-test-pin-pepper%'").out).toBe("0");
  });

  it("暱稱鍵由服務自己計算(NFKC + 小寫):全形暱稱與半形暱稱得到同一個鍵", async () => {
    expect((await create({ nickname: "ＡＬＩＣＥ" })).status).toBe(200);
    expect(sql("select nickname || '|' || nickname_key from players").out).toBe("ＡＬＩＣＥ|alice");
  });

  it("呼叫者不能自己指定暱稱鍵或其他欄位(未知欄位一律拒絕)", async () => {
    const res = await create({ nicknameKey: "evil", pinHash: "x".repeat(64) });
    expect(res.status).toBe(400);
    expect(counts()).toBe("0,0,0");
  });
});

describe("輸入檢查(第二道關):無效輸入直接拒絕,不做雜湊、不寫資料", () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["暱稱為空", { nickname: "" }], ["暱稱只有空白", { nickname: "   " }], ["暱稱含空白", { nickname: "a b" }],
    ["暱稱含符號", { nickname: "a!b" }], ["暱稱過長(超過信封上限 32)", { nickname: "a".repeat(33) }],
    ["暱稱不是字串", { nickname: 123 }], ["保留字 admin", { nickname: "Admin" }], ["保留字 系統", { nickname: "系統" }],
    ["全形保留字", { nickname: "ＳＹＳＴＥＭ" }], ["PIN 含字母", { pin: "12ab" }], ["PIN 太短", { pin: "123" }],
    ["PIN 太長(超過信封上限 16)", { pin: "1".repeat(17) }], ["PIN 不是字串", { pin: 1234 }], ["PIN 為空", { pin: "" }],
    ["工作階段雜湊格式不對", { sessionHash: "abc" }], ["題庫 ID 格式不對", { themeId: "Bad Theme!" }],
    ["缺少 action", { action: undefined }], ["未知的 action", { action: "drop_database" }],
  ];
  for (const [name, over] of bad) {
    it(`${name} → 400 INVALID_INPUT,資料庫不變`, async () => {
      const res = await create(over);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(counts()).toBe("0,0,0");
    });
  }

  it("無效輸入很快就被拒絕(沒有做 PBKDF2),有效輸入才花時間雜湊", async () => {
    const t0 = Date.now(); await create({ pin: "ab" }); const rejected = Date.now() - t0;
    const t1 = Date.now(); expect((await create()).status).toBe(200); const accepted = Date.now() - t1;
    expect(rejected).toBeLessThan(accepted);
  });

  it("不是 JSON、非 POST、錯誤的 Content-Type", async () => {
    expect((await call(null, {}, "not json")).status).toBe(400);
    expect((await fetch(credUrl(), { method: "GET", headers: { apikey: serviceJwt() } })).status).toBe(405);
    expect((await call({}, { "content-type": "text/plain" })).status).toBe(400);
    expect(counts()).toBe("0,0,0");
  });

  it("題庫不存在或題數不足:資料庫的錯誤碼原樣對映為 INVALID_INPUT", async () => {
    const res = await create({ themeId: "no-such-theme" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
  });

  it("資料庫不可用 → 503 UNAVAILABLE(不洩漏技術細節)", async () => {
    stopRest();
    try {
      const res = await create();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    } finally { startRest(); }
  });
});

describe("日誌:不含 PIN、雜湊、pepper", () => {
  it("處理過成功與失敗的請求之後,服務的輸出沒有任何敏感值", async () => {
    await create({ pin: "73917391", nickname: "日誌測試" });
    await create({ pin: "ab" });
    await create({ pin: "55556666", themeId: "no-such-theme" });
    await new Promise((r) => setTimeout(r, 500));
    const log = readFileSync(process.env.S1_CRED_LOG!, "utf8");
    for (const secret of ["73917391", "55556666", PEPPER]) expect(log, secret).not.toContain(secret);
    expect(log).not.toMatch(/[0-9a-f]{64}/); // 任何 64 位十六進位(雜湊、工作階段雜湊)都不該出現
  });
});

describe("pepper 缺少或太短 → 失敗關閉(絕不退回成沒有 pepper 的雜湊)", () => {
  const body = () => ({ action: "create_room", themeId: "demo-castle", nickname: "小明", pin: "73917391", sessionHash: sessionHash() });
  for (const [name, env] of [["完全沒有設定", {}], ["太短(31 個字元)", { PIN_PEPPER: "x".repeat(31) }], ["空字串", { PIN_PEPPER: "" }]] as const) {
    it(`${name} → 500 INTERNAL,資料庫不變`, async () => {
      const svc = await startExtraCredential(8791, env as Record<string, string>);
      try {
        const res = await fetch(svc.url, { method: "POST", headers: { "content-type": "application/json", apikey: serviceJwt() }, body: JSON.stringify(body()) });
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ ok: false, error: { code: "INTERNAL" } });
        expect(counts()).toBe("0,0,0");
      } finally { svc.stop(); }
    }, 30000);
  }
  it("恰好 32 個字元的 pepper 可以運作", async () => {
    const svc = await startExtraCredential(8791, { PIN_PEPPER: "p".repeat(32) });
    try {
      const res = await fetch(svc.url, { method: "POST", headers: { "content-type": "application/json", apikey: serviceJwt() }, body: JSON.stringify(body()) });
      expect(res.status).toBe(200);
    } finally { svc.stop(); }
  }, 30000);
});
