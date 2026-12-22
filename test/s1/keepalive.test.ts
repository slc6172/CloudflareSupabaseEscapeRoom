// 第 22 張切片 6:保活 Cron Trigger(SPEC §17、D51)。S1。
// 保活 = 每日一次排程呼叫,只碰一次資料庫(複用 /api/health 的邏輯:health_ping),不呼叫清除、不依賴 pg_cron。
// 排程處理常式以 `wrangler dev --test-scheduled` 的手動觸發端點驗證(雲端的 Cron 是否真的每日觸發,要靠部署後在儀表板確認)。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { restUrl, startExtraWorker, stopRest, startRest } from "../support/stack";
import { ROOT } from "../s2/helpers";

/** 轉送到真實 PostgREST 並記錄請求路徑的代理。 */
let proxy: http.Server; let proxyPort = 0; const seen: string[] = [];
let worker: { url: string; stop: () => void };
const trigger = () => fetch(`${worker.url}/cdn-cgi/handler/scheduled?cron=*`);

beforeAll(async () => {
  proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const target = new URL(restUrl());
    const up = http.request({ host: target.hostname, port: target.port, path: (target.pathname.replace(/\/$/, "") + (req.url ?? "").replace(/^\/rest\/v1/, "")), method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res);
    });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  proxyPort = (proxy.address() as { port: number }).port;
  worker = await startExtraWorker(8931, ["--var", `REST_URL:http://127.0.0.1:${proxyPort}`], ["--test-scheduled"]);
});
afterAll(() => { worker?.stop(); proxy?.close(); });
beforeEach(() => { seen.length = 0; });

describe("保活排程處理常式", () => {
  it("觸發一次:只呼叫一次 health_ping(碰資料庫一次),沒有任何其他請求", async () => {
    const res = await trigger();
    expect(res.status).toBe(200);
    expect(seen.length).toBe(1);
    expect(seen[0]).toMatch(/^POST .*\/rpc\/health_ping$/);
  });

  it("不呼叫清除(D51):請求中沒有 cleanup_expired,也沒有任何 media 佇列 RPC", async () => {
    await trigger(); await trigger();
    expect(seen.length).toBe(2);
    for (const s of seen) expect(s).not.toMatch(/cleanup|media|purge/);
  });

  it("資料庫不可用:排程呼叫失敗(讓 Cloudflare 把這次執行標為失敗,儀表板看得到)", async () => {
    stopRest();
    try {
      const res = await trigger();
      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally { startRest(); }
    const ok = await trigger();
    expect(ok.status).toBe(200); // 資料庫恢復後下一次就成功
  });
});

describe("wrangler.jsonc 的 Cron Trigger 設定", () => {
  const cfg = readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
  const stripped = cfg.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  const parsed = JSON.parse(stripped.replace(/,(\s*[}\]])/g, "$1"));

  it("恰好一個每日排程:分、時固定,日、月、星期為 *(每天一次,不是每分鐘)", () => {
    const crons: string[] = parsed.triggers?.crons;
    expect(Array.isArray(crons)).toBe(true);
    expect(crons.length).toBe(1);
    const f = crons[0].trim().split(/\s+/);
    expect(f.length).toBe(5);
    expect(f[0]).toMatch(/^\d{1,2}$/);
    expect(f[1]).toMatch(/^\d{1,2}$/);
    expect(f.slice(2)).toEqual(["*", "*", "*"]);
  });
});
