// @vitest-environment jsdom
// 第 26 張:AC-SYNC-10 與備援輪詢的實測(S1)。
// 用真實的前端程式(createApp)連真實的 Worker 與資料庫;Realtime 的傳輸層用替身(本機沒有 Realtime 伺服器),
// 時間用假計時器加速(模擬 1 小時)。每個發給 Worker 的請求都被記錄,Worker 對上游的呼叫另由計數代理記錄。
//   A. Realtime 正常且房間閒置:不產生任何 Worker 同步請求(連上時補齊的那一次除外),只有 token 換新。
//   B. Realtime 掉線:備援輪詢以固定的間隔打同步端點;量出每位玩家每小時的請求數與資料庫往返數,供容量下修用。
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { sql } from "../support/stack";
import { startMeteredWorker, type Metered } from "../support/metered";
import { ROOT, runImport, resetContent } from "../s2/helpers";
import { createApp } from "../../web/src/app";
import type { ChannelStatus, Transport } from "../../web/src/realtime";

let m: Metered;
let code = "", token = "";
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade").status).toBe(0);
  m = await startMeteredWorker(8870);
  const c = await fetch(m.url + "/api/v1/rooms", { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: m.url }, body: JSON.stringify({ themeId: "demo-sequence", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" }) });
  expect(c.status, await c.clone().text()).toBe(200);
  token = (c.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
  code = (await c.json()).data.roomCode;
}, 240000);
afterAll(() => { writeFileSync("/tmp/escape-room-polling-metrics.json", JSON.stringify({ idle: globalThis.__IDLE, fallbackPolling: globalThis.__POLL }, null, 2)); m?.stop(); });

interface Req { path: string; simMs: number }

/** 啟動前端,回傳控制把手。時間為假(從現在起算),請求會加上絕對網址、cookie、origin 並被記錄。 */
async function boot() {
  document.body.innerHTML = '<main id="app"></main>';
  const root = document.getElementById("app")!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(Date.now());
  const t0 = Date.now();
  const reqs: Req[] = [];
  const realFetch = globalThis.fetch;
  let pending = 0; // 進行中的請求數:每個模擬時間步之後要等它歸零,否則模擬時間會在真實網路往返期間悄悄跑掉(間隔被灌水)
  // 本文也要讀完才算請求結束(前端拿到標頭後還要讀本文;只算到標頭會讓假時鐘在這段空檔往前跑,間隔被灌水)。
  const fetchImpl = async (url: string, init?: RequestInit) => {
    pending++;
    try {
      const res = await fetchInner(url, init ?? {});
      return new Response(await res.text(), { status: res.status, headers: res.headers });
    } finally { pending--; }
  };
  const fetchInner = async (url: string, init: RequestInit) => {
    if (url === "/themes.json") return new Response("[]", { headers: { "content-type": "application/json" } });
    const p = String(url);
    reqs.push({ path: p, simMs: Date.now() - t0 });
    const res = await realFetch(m.url + p, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: `__Host-session=${token}`, origin: m.url } });
    if (p === "/api/v1/realtime-token" && res.ok) {
      // 伺服端的時鐘是真的、前端的時鐘是加速的:把過期時間換算成前端的時鐘,否則加速後每個新 token 都「已經過期」。
      const j = await res.json();
      j.data.expiresAt = new Date(Date.now() + j.data.expiresInSeconds * 1000).toISOString();
      return new Response(JSON.stringify(j), { status: 200, headers: { "content-type": "application/json" } });
    }
    return res;
  };
  let handlers!: { onEvent(n: string, p: unknown): void; onStatus(st: ChannelStatus): void };
  const transport: Transport = { connect(_i, h) { handlers = h; }, setAuth() {}, close() {} };
  const app = createApp(root, { fetch: fetchImpl as unknown as typeof fetch, restoreSession: true, realtimeTransport: () => transport, random: () => 0.5 } as never);
  // 真實的網路請求不受假計時器影響:每一步讓出事件迴圈,讓回應有機會回來。
  const quiesce = async () => { for (let i = 0; i < 400 && pending > 0; i++) await realSleep(5); };
  const settle = async () => { for (let i = 0; i < 6; i++) { await vi.advanceTimersByTimeAsync(0); await quiesce(); await realSleep(8); } };
  await settle(); await app.ready; await settle();
  /** 前進模擬時間(毫秒),每 `step` 毫秒讓網路回應有機會處理。 */
  const advance = async (ms: number, step = 250) => { for (let done = 0; done < ms; done += step) { await vi.advanceTimersByTimeAsync(Math.min(step, ms - done)); await quiesce(); await vi.advanceTimersByTimeAsync(0); } await settle(); };
  return { reqs, advance, settle, status: (s: ChannelStatus) => handlers.onStatus(s), stop: () => vi.useRealTimers() };
}

describe("AC-SYNC-10:Realtime 正常且房間閒置 → 沒有 Worker 同步請求(無輪詢)", () => {
  it("模擬 1 小時閒置:進入與連上時最多 2 次同步,之後 0 次;只有 token 換新(每小時約 4 次);沒有任何其他請求", async () => {
    const h = await boot();
    try {
      expect(h.reqs.map((r) => r.path)).toContain("/api/v1/session/resume");
      h.status("SUBSCRIBED"); await h.settle();
      const afterConnect = h.reqs.length;
      const syncsAtConnect = h.reqs.filter((r) => r.path === "/api/v1/sync").length;
      // 進入房間時載入一次(續用後的初始同步),Realtime 連上時補齊一次;這兩次都不是輪詢。
      expect(syncsAtConnect, "進入房間與連上 Realtime 時的同步").toBeLessThanOrEqual(2);
      const k = m.mark();
      await h.advance(60 * 60 * 1000);
      const idle = h.reqs.slice(afterConnect);
      expect(idle.filter((r) => r.path === "/api/v1/sync"), "閒置期間的同步請求").toEqual([]);
      const refreshes = idle.filter((r) => r.path === "/api/v1/realtime-token");
      expect(refreshes.length, "token 換新次數").toBeGreaterThanOrEqual(3);
      expect(refreshes.length).toBeLessThanOrEqual(5);
      expect(idle.length, "閒置 1 小時除了 token 換新沒有任何請求").toBe(refreshes.length);
      // Worker 對上游的呼叫也一樣:每次 token 換新 = 1 次資料庫往返(resolve_session),沒有別的。
      await realSleep(300);
      const up = m.since(k);
      expect(up.map((x) => x.name).sort()).toEqual(Array(refreshes.length).fill("resolve_session"));
      globalThis.__IDLE = { refreshes: refreshes.length, total: idle.length };
    } finally { h.stop(); }
  }, 240000);

  it("閒置時沒有任何計時器發出請求:再多等 6 小時,請求數不變(除了 token 換新)", async () => {
    const h = await boot();
    try {
      h.status("SUBSCRIBED"); await h.settle();
      const base = h.reqs.length;
      await h.advance(6 * 60 * 60 * 1000, 2000);
      const extra = h.reqs.slice(base);
      expect(extra.filter((r) => r.path !== "/api/v1/realtime-token")).toEqual([]);
      expect(extra.length, "6 小時的 token 換新次數").toBeLessThanOrEqual(26);
    } finally { h.stop(); }
  }, 240000);
});

describe("備援輪詢(Realtime 掉線):每位玩家每小時的請求數", () => {
  it("掉線超過寬限時間後,以固定間隔(伺服端給的 fallbackPollSeconds)打同步端點;量出每小時的次數", async () => {
    const h = await boot();
    try {
      h.status("CHANNEL_ERROR"); await h.settle();
      const base = h.reqs.length;
      const k = m.mark();
      await h.advance(60 * 60 * 1000);
      const polls = h.reqs.slice(base).filter((r) => r.path === "/api/v1/sync");
      await realSleep(300);
      const up = m.since(k);
      const gaps = polls.slice(1).map((p, i) => p.simMs - polls[i].simMs);
      const interval = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length / 1000);
      // 輪詢的間隔固定;每小時次數 = 3600 / 間隔(扣掉寬限時間內還沒開始輪詢的那一小段)。
      expect(interval, "輪詢間隔(秒;模擬步長 0.25 秒的誤差內)").toBe(30);
      expect(Math.max(...gaps) - Math.min(...gaps), "間隔固定(不隨機、不退避)").toBeLessThanOrEqual(5000);
      expect(polls.length, "每小時同步請求數").toBeGreaterThanOrEqual(115);
      expect(polls.length).toBeLessThanOrEqual(121);
      // 每次輪詢 = 1 個 Worker 請求 = 2 次資料庫往返(resolve_session + sync_room)。
      const syncCalls = up.filter((x) => x.name === "sync_room").length;
      expect(syncCalls).toBe(polls.length);
      expect(up.filter((x) => x.name === "resolve_session").length).toBeGreaterThanOrEqual(polls.length);
      globalThis.__POLL = { perHour: polls.length, intervalSeconds: interval, dbTripsPerPoll: 2 };
    } finally { h.stop(); }
  }, 240000);

  it("Realtime 恢復後輪詢立即停止(回到 0 次)", async () => {
    const h = await boot();
    try {
      h.status("CHANNEL_ERROR");
      await h.advance(5 * 60 * 1000);
      expect(h.reqs.filter((r) => r.path === "/api/v1/sync").length).toBeGreaterThan(3);
      h.status("SUBSCRIBED"); await h.settle();
      const base = h.reqs.length;
      await h.advance(30 * 60 * 1000);
      expect(h.reqs.slice(base).filter((r) => r.path === "/api/v1/sync")).toEqual([]);
    } finally { h.stop(); }
  }, 240000);
});

declare global { // eslint-disable-next-line no-var
  var __IDLE: unknown; var __POLL: unknown;
}
