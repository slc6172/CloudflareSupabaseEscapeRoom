// AC-NEW-04(S1):設定在 CI 驗證與資料庫兩處都會拒絕不合法的值;安全下限不可降低;緊急改 SQL 也受約束。
import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rpc, sql, restUrl, serviceJwt } from "../support/stack";

const ROOT = path.resolve(__dirname, "../..");
const gitConfig = () => JSON.parse(readFileSync(path.join(ROOT, "config/limits.json"), "utf8"));
const tmpConfig = (mutate: (c: any) => void) => {
  const c = gitConfig(); mutate(c);
  const f = path.join(mkdtempSync(path.join(tmpdir(), "cfg-")), "limits.json");
  writeFileSync(f, JSON.stringify(c));
  return f;
};
const run = (script: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync("node", [path.join(ROOT, "scripts/config", script), ...args], {
    cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH!, ...env },
  });
const syncEnv = () => ({ REST_URL: restUrl(), CI_IMPORT_KEY: serviceJwt() });
/** 與資料庫 RPC 同形的 payload:{名稱:{value,min,max}}。 */
const payload = (mutate?: (items: any) => void) => {
  const items = gitConfig().limits; if (mutate) mutate(items); return { p_items: items };
};

beforeEach(() => {
  // 每個測試前把資料庫還原成 git 版本。
  const r = run("sync.mjs", [], syncEnv());
  if (r.status !== 0) throw new Error("前置同步失敗:" + r.stderr + r.stdout);
});

describe("離線驗證(CI 第一道關)", () => {
  it("目前 git 裡的設定通過驗證", () => {
    const r = run("validate.mjs", []);
    expect(r.status, r.stderr).toBe(0);
  });

  const bad: Array<[string, (c: any) => void, RegExp]> = [
    ["值超出界線", (c) => { c.limits.message_max.value = 5000; }, /message_max/],
    ["值低於界線", (c) => { c.limits.pin_min.value = 3; }, /pin_min/],
    ["整數欄位給小數", (c) => { c.limits.message_max.value = 500.5; }, /message_max/],
    ["整數欄位給字串", (c) => { c.limits.message_max.value = "500"; }, /message_max/],
    ["缺少變數", (c) => { delete c.limits.chat_min_interval_ms; }, /chat_min_interval_ms/],
    ["多出未知變數", (c) => { c.limits.surprise = { value: 1, min: 1, max: 2 }; }, /surprise/],
    ["登入鎖定基準大於上限", (c) => { c.limits.login_lock_base_seconds.value = 300; c.limits.login_lock_max_seconds.value = 60; }, /login_lock/],
    ["集合含不允許的成員(SVG)", (c) => { c.limits.media_allowed_mimes.value = ["image/svg+xml"]; }, /media_allowed_mimes/],
    ["列舉值不在允許清單", (c) => { c.limits.media_delivery.value = "cdn"; }, /media_delivery/],
    ["界線 min 大於 max", (c) => { c.limits.message_max.min = 3000; }, /message_max/],
  ];
  for (const [name, mutate, re] of bad) {
    it(`${name} → 拒絕並指出是哪個變數`, () => {
      const r = run("validate.mjs", [tmpConfig(mutate)]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(re);
    });
  }
});

describe("資料庫約束(CI 與緊急修改的第二道關)", () => {
  it("同步 git 設定成功,資料庫內容與 git 一致", async () => {
    const full = (await rpc("get_config_full")).json;
    for (const [name, item] of Object.entries<any>(gitConfig().limits)) {
      const { value, min, max } = item; // 集合與列舉的 allowed 只存在於信封與離線驗證
      expect(full[name], name).toEqual(JSON.parse(JSON.stringify({ value, min, max })));
    }
  });

  it("值超出界線 → 資料庫拒絕,且完全沒有寫入(原子)", async () => {
    const before = (await rpc("get_config")).json;
    const res = await rpc("sync_config", payload((i) => { i.nickname_max.value = 20; i.message_max.value = 99999; i.message_max.max = 99999; }));
    expect(res.status).toBe(400);
    expect(res.text).toContain("message_max");
    expect((await rpc("get_config")).json).toEqual(before);
  });

  it("值超出自己的界線 → 拒絕", async () => {
    const res = await rpc("sync_config", payload((i) => { i.message_max.value = 1500; i.message_max.max = 1000; }));
    expect(res.status).toBe(400);
    expect(res.text).toContain("message_max");
  });

  const floors: Array<[string, (i: any) => void]> = [
    ["PIN 最小位數下限(4)被降低", (i) => { i.pin_min.min = 1; i.pin_min.value = 2; }],
    ["登入失敗鎖定次數被設成 0(關閉節流)", (i) => { i.login_lock_after_failures.min = 0; i.login_lock_after_failures.value = 0; }],
    ["房間代碼長度下限(8)被降低", (i) => { i.room_code_length.min = 4; i.room_code_length.value = 4; }],
    ["聊天間隔下限被降低到 0", (i) => { i.chat_min_interval_ms.min = 0; i.chat_min_interval_ms.value = 0; }],
    ["人機驗證門檻上限被放大到實質關閉", (i) => { i.turnstile_after_aggregate_failures.max = 100000; i.turnstile_after_aggregate_failures.value = 100000; }],
  ];
  for (const [name, mutate] of floors) {
    it(`安全下限:${name} → 資料庫拒絕`, async () => {
      const res = await rpc("sync_config", payload(mutate));
      expect(res.status).toBe(400);
      expect(res.text).toContain("config_invalid");
    });
  }

  it("缺少變數、未知變數 → 拒絕", async () => {
    const missing = await rpc("sync_config", payload((i) => { delete i.message_max; }));
    expect(missing.status).toBe(400); expect(missing.text).toContain("message_max");
    const unknown = await rpc("sync_config", payload((i) => { i.surprise = { value: 1, min: 1, max: 2 }; }));
    expect(unknown.status).toBe(400); expect(unknown.text).toContain("surprise");
  });

  it("集合與列舉:不允許的成員(SVG、未知來源)→ 拒絕", async () => {
    const svg = await rpc("sync_config", payload((i) => { i.media_allowed_mimes.value = ["image/png", "image/svg+xml"]; }));
    expect(svg.status).toBe(400);
    const deliv = await rpc("sync_config", payload((i) => { i.media_delivery.value = "cdn"; }));
    expect(deliv.status).toBe(400);
  });

  it("登入鎖定基準秒數大於上限秒數 → 提交時被拒絕(跨變數條件)", async () => {
    const res = await rpc("sync_config", payload((i) => { i.login_lock_base_seconds.value = 300; i.login_lock_max_seconds.value = 60; }));
    expect(res.status).toBe(400);
    expect(res.text).toContain("login_lock");
  });

  it("緊急修改:直接改 SQL 也受約束(超界拒絕、合法接受)", () => {
    const bad = sql("update app_config set value = '99999'::jsonb where name = 'message_max'");
    expect(bad.status).not.toBe(0);
    expect(bad.err).toContain("config_invalid");
    const ok = sql("update app_config set value = '300'::jsonb where name = 'message_max'");
    expect(ok.status, ok.err).toBe(0);
  });

  it("設定表與信封表不對外開放:anon 與 authenticated 讀不到、service_role 也不能直接寫表", async () => {
    for (const role of ["anon", "authenticated"]) {
      const r = sql(`set role ${role}; select count(*) from app_config`);
      expect(r.status, role).not.toBe(0);
    }
    const direct = await fetch(`${restUrl()}/app_config`, { headers: { apikey: serviceJwt(), authorization: `Bearer ${serviceJwt()}` } });
    expect([401, 403, 404]).toContain(direct.status);
  });

  it("RPC 只授權給 service_role:anon 以正確參數呼叫仍被拒絕(401/403)", async () => {
    const items = gitConfig().limits;
    const calls: Array<[string, unknown]> = [
      ["get_config", {}], ["get_config_full", {}], ["get_config_envelope", {}],
      ["cfg_int", { p_name: "message_max" }], ["cfg_json", { p_name: "media_delivery" }],
      ["sync_config", { p_items: items }],
    ];
    for (const [fn, body] of calls) {
      const res = await fetch(`${restUrl()}/rpc/${fn}`, {
        method: "POST", headers: { "content-type": "application/json", apikey: process.env.S1_ANON_JWT!, authorization: `Bearer ${process.env.S1_ANON_JWT}` }, body: JSON.stringify(body),
      });
      expect([401, 403], fn).toContain(res.status);
    }
  });
});

describe("git 與資料庫不一致時,同步前先輸出差異(AC-NEW-04)", () => {
  it("緊急改了資料庫 → 下一次同步輸出差異並以 git 版本覆蓋", async () => {
    expect(sql("update app_config set value = '300'::jsonb where name = 'message_max'").status).toBe(0);
    const r = run("sync.mjs", [], syncEnv());
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("message_max");
    expect(r.stdout).toMatch(/300/);
    expect(r.stdout).toMatch(/500/);
    expect(((await rpc("get_config")).json as any).message_max).toBe(500);
  });

  it("沒有差異時明確說沒有差異", () => {
    const r = run("sync.mjs", [], syncEnv());
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/沒有差異/);
  });

  it("離線驗證不通過時不會碰資料庫", async () => {
    const before = (await rpc("get_config")).json;
    const f = tmpConfig((c) => { c.limits.message_max.value = 5000; });
    const r = run("sync.mjs", ["--config", f], syncEnv());
    expect(r.status).toBe(1);
    expect((await rpc("get_config")).json).toEqual(before);
  });

  it("缺少金鑰時中止且不輸出金鑰值", () => {
    const r = run("sync.mjs", [], { REST_URL: restUrl() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CI_IMPORT_KEY");
  });
});
