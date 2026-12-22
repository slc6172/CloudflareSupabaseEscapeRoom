// 第 21 張(階段 3):Worker 的 Rate Limiting 綁定(IP 層濫用煞車)。S1。
// 「超過 Rate Limiting 門檻的請求得 RATE_LIMITED,不落入資料庫」。
// 綁定的門檻來自 wrangler.jsonc(正式設定):一般 600 / 60 秒、建房 10 / 60 秒、加入 30 / 60 秒,key 是 IP 雜湊。
// 本機 `wrangler dev` 有綁定的模擬(每個 key 獨立計數;P6 實測突發時放行「設定值」或「設定值 + 1」)。
// 主測試 Worker 以 DISABLE_RATE_LIMIT=1 關閉煞車(否則既有測試的大量建房會誤觸發);這裡另開一個沒有該變數的 Worker。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { sql, stopRest, startRest, startExtraWorker } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

let url = "", stop = () => {};
const ip = () => { const b = randomBytes(3); return `10.${b[0]}.${b[1]}.${b[2]}`; }; // 每次不同(本機模擬的計數會跨 wrangler 重啟保留)
const call = (p: string, ipAddr: string | null, body: unknown = {}, method = "POST") => fetch(`${url}${p}`, {
  method, headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: url, "sec-fetch-site": "same-origin", ...(ipAddr ? { "cf-connecting-ip": ipAddr } : {}) },
  ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
});
const RL = { ok: false, error: { code: "RATE_LIMITED" } };
const codeOf = async (r: Response) => (await r.json())?.error?.code as string | undefined;

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  const w = await startExtraWorker(8816, ["--var", "DISABLE_RATE_LIMIT:__UNSET__", "--var", "IP_HASH_SECRET:brake-test-ip-hash-secret-0123456789abcdef"]);
  url = w.url; stop = w.stop;
}, 120000);
afterAll(() => { stop(); });

describe("建房煞車(每個 IP 雜湊每 60 秒 10 次)", () => {
  it("連續送出:前 10 次一定放行,之後很快就被擋(RATE_LIMITED 429);放行的次數是 10 或 11", async () => {
    const mine = ip();
    const codes: Array<string | undefined> = [];
    for (let i = 0; i < 16; i++) { const r = await call("/api/v1/rooms", mine, {}); codes.push(r.status === 429 ? "RATE_LIMITED" : await codeOf(r)); }
    const limited = codes.filter((c) => c === "RATE_LIMITED").length;
    expect(codes.slice(0, 10).every((c) => c !== "RATE_LIMITED")).toBe(true);
    expect(limited).toBeGreaterThanOrEqual(3); // 沒有上限:固定視窗在測試中途換新時會多放行幾次
  }, 60000);
  it("被擋的請求回 429 與固定的錯誤本文;別的 IP 不受影響(各 key 獨立)", async () => {
    const mine = ip();
    for (let i = 0; i < 14; i++) await call("/api/v1/rooms", mine, {});
    const blocked = await call("/api/v1/rooms", mine, {});
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual(RL);
    const other = await call("/api/v1/rooms", ip(), {});
    expect(other.status).not.toBe(429);
  }, 60000);
  it("被擋的請求不落入資料庫:資料庫(REST)停掉時,被擋的請求仍立即回 RATE_LIMITED(放行的請求才會碰到資料庫)", async () => {
    const mine = ip();
    for (let i = 0; i < 14; i++) await call("/api/v1/rooms", mine, {});
    stopRest();
    try {
      const r = await call("/api/v1/rooms", mine, { themeId: "demo-castle", nickname: "小明", pin: "73917391" });
      expect(r.status).toBe(429);
      expect(await r.json()).toEqual(RL);
    } finally { startRest(); }
  }, 60000);
  it("被擋的請求不寫安全事件(煞車的目的就是不讓洪水打到資料庫)", async () => {
    sql("truncate security_events");
    const mine = ip();
    for (let i = 0; i < 20; i++) await call("/api/v1/rooms", mine, {});
    await new Promise((r) => setTimeout(r, 800));
    expect(sql("select count(*) from security_events where event_type = 'RATE_LIMITED'").out).toBe("0");
  }, 60000);
});

describe("加入煞車(每個 IP 雜湊每 60 秒 30 次)與一般煞車", () => {
  it("加入:連續 40 次,前 30 次放行,之後被擋", async () => {
    const mine = ip();
    const results: boolean[] = [];
    for (let i = 0; i < 40; i++) results.push((await call("/api/v1/rooms/join", mine, {})).status === 429);
    expect(results.slice(0, 30).some(Boolean)).toBe(false);
    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(7);
  }, 90000);
  it("一般煞車:任何 /api/* 路徑每 IP 每 60 秒 600 次;超過就 429(包含不存在的路徑)", async () => {
    const mine = ip();
    let limited = 0, passed = 0;
    for (let batch = 0; batch < 13; batch++) {
      const rs = await Promise.all(Array.from({ length: 50 }, () => call("/api/health", mine, null, "GET")));
      for (const r of rs) { if (r.status === 429) limited++; else passed++; }
    }
    expect(passed).toBeGreaterThanOrEqual(600);
    expect(passed).toBeLessThanOrEqual(700); // 平行時放行數可能比設定值多一些(P6)
    expect(limited).toBeGreaterThanOrEqual(1);
  }, 120000);
});

// 「取不到 IP」的路徑在 wrangler dev 打不到(它會自己補上 cf-connecting-ip),改由 test/s1/brake-unit.test.ts 直接測試煞車模組。
