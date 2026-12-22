// AC-NEW-05(S1):新設定值同步後 60 秒內被 Worker 與 RPC 採用,不需改程式碼。
import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { baseUrl, post, rpc, sql, restUrl, serviceJwt, stopRest, startRest, startExtraWorker } from "../support/stack";
import { KNOWN_NAMES } from "../../scripts/config/lib.mjs";
import { LIMITS, MESSAGE_MAX } from "../../shared/limits";

const ROOT = path.resolve(__dirname, "../..");
const gitConfig = () => JSON.parse(readFileSync(path.join(ROOT, "config/limits.json"), "utf8"));
const syncWith = (mutate?: (c: any) => void) => {
  const c = gitConfig(); if (mutate) mutate(c);
  const f = path.join(mkdtempSync(path.join(tmpdir(), "cfg-")), "limits.json");
  writeFileSync(f, JSON.stringify(c));
  const r = spawnSync("node", [path.join(ROOT, "scripts/config/sync.mjs"), "--config", f], {
    cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH!, REST_URL: restUrl(), CI_IMPORT_KEY: serviceJwt() },
  });
  if (r.status !== 0) throw new Error("同步失敗:" + r.stderr + r.stdout);
};
const workerConfig = async (base = baseUrl()) => {
  const res = await fetch(`${base}/api/v1/_test/config`);
  return { status: res.status, json: (await res.json()) as any };
};
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number, step = 250): Promise<T> {
  const end = Date.now() + ms; let last = await fn();
  while (!ok(last) && Date.now() < end) { await new Promise((r) => setTimeout(r, step)); last = await fn(); }
  return last;
}

beforeEach(() => syncWith()); // 還原成 git 版本

describe("Worker 讀取設定", () => {
  it("回報的值等於 git 設定(message_max 與 chat_min_interval_ms)", async () => {
    const { status, json } = await workerConfig();
    expect(status).toBe(200);
    expect(json.data).toEqual({ message_max: gitConfig().limits.message_max.value, chat_min_interval_ms: gitConfig().limits.chat_min_interval_ms.value });
  });

  it("新值同步後被採用:行為真的改變,不需改程式碼", async () => {
    expect((await post("/api/v1/_test/echo", { text: "a".repeat(301) })).status).toBe(200);
    syncWith((c) => { c.limits.message_max.value = 300; });
    const seen = await until(workerConfig, (r) => r.json.data?.message_max === 300, 8000);
    expect(seen.json.data.message_max).toBe(300);
    expect((await post("/api/v1/_test/echo", { text: "a".repeat(300) })).status).toBe(200);
    const over = await post("/api/v1/_test/echo", { text: "a".repeat(301) });
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
  });

  it("chat_min_interval_ms 也能改(第二個真實變數)", async () => {
    syncWith((c) => { c.limits.chat_min_interval_ms.value = 2500; });
    const seen = await until(workerConfig, (r) => r.json.data?.chat_min_interval_ms === 2500, 8000);
    expect(seen.json.data.chat_min_interval_ms).toBe(2500);
  });

  it("緊急直接改 SQL 的值,Worker 也會採用", async () => {
    expect(sql("update app_config set value = '250'::jsonb where name = 'message_max'").status).toBe(0);
    const seen = await until(workerConfig, (r) => r.json.data?.message_max === 250, 8000);
    expect(seen.json.data.message_max).toBe(250);
  });
});

describe("RPC 讀取設定", () => {
  it("cfg_int 與 cfg_json 立即讀到新值(同步一提交即生效)", async () => {
    syncWith((c) => { c.limits.message_max.value = 321; c.limits.media_delivery.value = "storage"; });
    expect((await rpc("cfg_int", { p_name: "message_max" })).json).toBe(321);
    expect((await rpc("cfg_json", { p_name: "media_delivery" })).json).toBe("storage");
  });

  it("讀取不存在的設定 → 明確錯誤", async () => {
    const r = await rpc("cfg_int", { p_name: "no_such_setting" });
    expect(r.status).toBe(400);
    expect(r.text).toContain("config_invalid");
  });
});

describe("預設 60 秒快取(獨立的 Worker,不覆寫快取時間)", () => {
  it("資料庫不可用且沒有快取時 → UNAVAILABLE;恢復後可用;新值在 60 秒內被採用且有快取", async () => {
    const w = await startExtraWorker(8803);
    try {
      // 1) 沒有快取、資料庫不可用 → 503 UNAVAILABLE
      stopRest();
      try {
        const down = await workerConfig(w.url);
        expect(down.status).toBe(503);
        expect(down.json).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
      } finally { startRest(); }

      // 2) 恢復後可用,並建立快取
      const first = await until(() => workerConfig(w.url), (r) => r.status === 200, 8000);
      expect(first.json.data.message_max).toBe(500);

      // 3) 資料庫改了新值:立刻查詢仍是舊值(證明有快取),60 秒內必須換成新值
      syncWith((c) => { c.limits.message_max.value = 300; });
      const t0 = Date.now();
      expect((await workerConfig(w.url)).json.data.message_max).toBe(500);
      const adopted = await until(() => workerConfig(w.url), (r) => r.json.data?.message_max === 300, 66_000, 1000);
      const seconds = (Date.now() - t0) / 1000;
      expect(adopted.json.data.message_max).toBe(300);
      expect(seconds, `採用新值花了 ${seconds} 秒`).toBeLessThanOrEqual(61);

    } finally { w.stop(); }
  }, 120_000);

  it("快取過期之後資料庫又不可用 → 沿用最後一次成功的值(降級而不是失敗),恢復後更新", async () => {
    const w = await startExtraWorker(8804, ["--var", "CONFIG_CACHE_TTL_MS:500"]);
    try {
      const first = await until(() => workerConfig(w.url), (r) => r.status === 200, 8000);
      expect(first.json.data.message_max).toBe(500);
      syncWith((c) => { c.limits.message_max.value = 300; });
      await new Promise((r) => setTimeout(r, 1200)); // 讓快取過期
      stopRest();
      try {
        const stale = await workerConfig(w.url);
        expect(stale.status).toBe(200);
        expect(stale.json.data.message_max).toBe(500); // 資料庫已是 300,但讀不到,沿用舊值
      } finally { startRest(); }
      const fresh = await until(() => workerConfig(w.url), (r) => r.json.data?.message_max === 300, 8000);
      expect(fresh.json.data.message_max).toBe(300);
    } finally { w.stop(); }
  }, 60_000);
});

describe("單一來源:前後端共用的產生檔與資料庫信封不漂移", () => {
  it("離線驗證的變數名單與資料庫信封完全一致", async () => {
    const env = (await rpc("get_config_envelope")).json as Record<string, any>;
    expect(Object.keys(env).sort()).toEqual([...KNOWN_NAMES].sort());
  });

  it("git 設定的數字界線都在資料庫信封之內(只能收緊,不能放寬)", async () => {
    const env = (await rpc("get_config_envelope")).json as Record<string, any>;
    for (const [name, item] of Object.entries<any>(gitConfig().limits)) {
      if (env[name].kind !== "int") continue;
      expect(item.min, name).toBeGreaterThanOrEqual(env[name].min);
      expect(item.max, name).toBeLessThanOrEqual(env[name].max);
    }
  });

  it("產生檔沒有過期(config:check)", () => {
    const r = spawnSync("node", [path.join(ROOT, "scripts/config/gen-shared.mjs"), "--check"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  it("前端與 Worker 共用的上限等於 git 設定的值", () => {
    for (const [name, item] of Object.entries<any>(gitConfig().limits)) expect((LIMITS as any)[name], name).toEqual(item.value);
    expect(MESSAGE_MAX).toBe(gitConfig().limits.message_max.value);
  });
});
