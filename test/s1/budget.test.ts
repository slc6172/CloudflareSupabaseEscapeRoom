// 第 26 張:每個入口的呼叫次數預算(S1;SPEC §15、AC-CONC-02、§12 的預算精神)。
// 做法:Worker 的每個上游呼叫(資料庫 RPC、Credential Service、Turnstile、Credential Service 自己的資料庫呼叫)都經過計數代理。
// 每個入口的「呼叫清單」被凍結成預算:多一次呼叫(例如不小心的 N+1)、少一次(例如少了驗證)都會讓測試失敗,
// 必須有意識地更新這張表。另外量延遲與 workerd 的 CPU 時間(本機指標,不代表 Cloudflare 的實測;見 docs/capacity-and-limits.md)。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { sql } from "../support/stack";
import { startMeteredWorker, type Metered, type Hit } from "../support/metered";
import { ROOT, runImport, resetContent } from "../s2/helpers";

let m: Metered;
let code = "", alice = "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(300); // waitUntil 的非同步寫入(安全事件)要等它落地才算得到

const post = (p: string, body: unknown, cookie?: string, headers: Record<string, string> = {}, raw?: string) =>
  fetch(m.url + p, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: m.url, ...(cookie ? { cookie: `__Host-session=${cookie}` } : {}), ...headers }, body: raw ?? JSON.stringify(body) });
const tokenOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const names = (hits: Hit[]) => hits.map((h) => `${h.target}:${h.name}`).sort();
const subrequests = (hits: Hit[]) => hits.filter((h) => h.target !== "credrest").length;     // Worker 發出的子請求
const dbTrips = (hits: Hit[]) => hits.filter((h) => h.target === "rest" || h.target === "credrest").length; // 資料庫往返(含 Credential Service 內)
const edgeCalls = (hits: Hit[]) => hits.filter((h) => h.target === "cred").length;           // Edge Function 調用

/** 執行一個入口,回傳它造成的上游呼叫與端對端延遲。 */
async function measure(run: () => Promise<Response>) {
  const k = m.mark();
  const t0 = performance.now();
  const res = await run();
  await res.text();
  const ms = performance.now() - t0;
  await settle();
  return { hits: m.since(k), ms, status: res.status };
}

const METRICS: Record<string, unknown> = {};

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade; truncate security_events").status).toBe(0);
  m = await startMeteredWorker(8860);
  // 暖機:第一個請求會取一次設定(之後快取 1 小時),它不屬於任何入口的預算。
  const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  alice = tokenOf(c); code = (await c.json()).data.roomCode;
  await settle();
}, 240000);
afterAll(() => {
  writeFileSync("/tmp/escape-room-budget-metrics.json", JSON.stringify(METRICS, null, 2));
  m?.stop();
});

// 每個入口:凍結的呼叫清單。名稱格式 `目標:名稱`。
// create = Turnstile 1 + Credential Service 1(內部 1 次資料庫)。join = Credential Service 1(內部 2 次資料庫)。
// 所有需要工作階段的入口 = resolve_session 1 次 + 該入口自己的 RPC 1 次(兩次資料庫往返;已知可合併為 1 次,見報告)。
const BUDGET: Array<{ name: string; expect: string[]; run: () => Promise<Response>; prepare?: () => Promise<unknown> }> = [
  { name: "建房 POST /rooms", expect: ["credrest:create_room", "cred:/", "turnstile:/siteverify"],
    run: () => post("/api/v1/rooms", { themeId: "demo-sequence", nickname: `P${Math.random().toString(36).slice(2, 8)}`, pin: "004200", turnstileToken: "valid-token" }) },
  { name: "加入 POST /rooms/join", expect: ["credrest:get_player_credential", "credrest:join_room", "cred:/"],
    run: () => post("/api/v1/rooms/join", { roomCode: code, nickname: `J${Math.random().toString(36).slice(2, 8)}`, pin: "73917391" }) },
  { name: "續用 POST /session/resume", expect: ["rest:get_room_state", "rest:resolve_session"], run: () => post("/api/v1/session/resume", {}, alice) },
  { name: "聊天 POST /chat", expect: ["rest:post_chat", "rest:resolve_session"], run: () => post("/api/v1/chat", { roomCode: code, content: "預算測試" }, alice) },
  { name: "同步 POST /sync(有事件)", expect: ["rest:resolve_session", "rest:sync_room"], run: () => post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, alice) },
  { name: "同步 POST /sync(沒有新事件)", expect: ["rest:resolve_session", "rest:sync_room"], run: () => post("/api/v1/sync", { roomCode: code, afterSeq: 9999 }, alice) },
  { name: "答題(錯)POST /answer", expect: ["rest:resolve_session", "rest:submit_answer"], run: () => post("/api/v1/answer", { roomCode: code, progress: 1, answer: "不對" }, alice) },
  { name: "答題(對)POST /answer", expect: ["rest:resolve_session", "rest:submit_answer"], prepare: () => sleep(2200), run: () => post("/api/v1/answer", { roomCode: code, progress: 1, answer: "12" }, alice) },
  { name: "關卡回顧 POST /stage-review", expect: ["rest:get_stage_review", "rest:resolve_session"], run: () => post("/api/v1/stage-review", { roomCode: code, stage: 1 }, alice) },
  { name: "Realtime token POST /realtime-token", expect: ["rest:resolve_session"], run: () => post("/api/v1/realtime-token", {}, alice) },
  { name: "健康檢查 GET /api/health", expect: ["rest:health_ping"], run: () => fetch(m.url + "/api/health") },
  { name: "無效 session(被拒絕)", expect: ["rest:record_security_event", "rest:resolve_session"], run: () => post("/api/v1/chat", { roomCode: code, content: "x" }, "A".repeat(43)) },
];

describe("每個入口對上游的呼叫清單(凍結的預算)", () => {
  for (const b of BUDGET) {
    it(b.name, async () => {
      if (b.prepare) await b.prepare();
      const r = await measure(b.run);
      expect(names(r.hits), `${b.name} 的上游呼叫`).toEqual([...b.expect].sort());
      expect(r.hits.every((h) => h.status >= 200 && h.status < 300), "上游都回成功").toBe(true);
      METRICS[b.name] = { subrequests: subrequests(r.hits), dbTrips: dbTrips(r.hits), edgeCalls: edgeCalls(r.hits), bytesOut: r.hits.reduce((n, h) => n + h.bytesOut, 0), calls: names(r.hits) };
    });
  }

  it("Cloudflare 免費方案每個請求最多 50 個子請求;每個入口都遠低於(最多 3 個)", () => {
    for (const [name, v] of Object.entries(METRICS)) expect((v as { subrequests: number }).subrequests, name).toBeLessThanOrEqual(3);
  });
});

describe("被拒絕的請求不碰任何上游(AC-CONC-02:不進入鎖定區段、不寫入;被擋在最前面)", () => {
  const REJECTED: Array<[string, () => Promise<Response>]> = [
    ["缺少 CSRF 標頭", () => post("/api/v1/chat", { roomCode: code, content: "x" }, alice, { "x-escape-room-client": "" })],
    ["來源不符", () => post("/api/v1/chat", { roomCode: code, content: "x" }, alice, { origin: "https://evil.example" })],
    ["錯誤的 Content-Type", () => post("/api/v1/chat", { roomCode: code, content: "x" }, alice, { "content-type": "text/plain" })],
    ["不是 JSON", () => post("/api/v1/chat", null, alice, {}, "not json")],
    ["未知欄位", () => post("/api/v1/chat", { roomCode: code, content: "x", extra: 1 }, alice)],
    ["缺少欄位", () => post("/api/v1/chat", { roomCode: code }, alice)],
    ["NUL 字元", () => post("/api/v1/chat", null, alice, {}, `{"roomCode":"${code}","content":"a\\u0000b"}`)],
    ["本文過大", () => post("/api/v1/chat", null, alice, {}, " ".repeat(20000) + "{}")],
    ["不存在的路徑", () => post("/api/v1/nope", {}, alice)],
    ["錯誤的方法", () => fetch(m.url + "/api/v1/chat", { method: "GET", headers: { cookie: `__Host-session=${alice}` } })],
    ["建房:欄位格式錯誤(不呼叫 Turnstile 與 Credential Service)", () => post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "x".repeat(200), pin: "004200", turnstileToken: "valid-token" })],
    ["加入:房間代碼格式錯誤", () => post("/api/v1/rooms/join", { roomCode: "!!", nickname: "Bob", pin: "73917391" })],
  ];
  for (const [name, run] of REJECTED) {
    it(name, async () => {
      const r = await measure(run);
      expect(names(r.hits), `${name} 不該碰任何上游`).toEqual([]);
      expect(r.status).toBeGreaterThanOrEqual(400);
    });
  }
});

describe("設定快取與閒置", () => {
  it("暖機之後設定不再查詢:連續 30 個請求沒有任何 get_config", async () => {
    const k = m.mark();
    for (let i = 0; i < 30; i++) await (await post("/api/v1/sync", { roomCode: code, afterSeq: 9999 }, alice)).text();
    await settle();
    expect(m.since(k).filter((h) => h.name === "get_config")).toEqual([]);
  });

  it("沒有請求時 Worker 自己不會對上游發出任何呼叫(沒有背景輪詢或心跳)", async () => {
    const k = m.mark();
    await sleep(4000);
    expect(m.since(k)).toEqual([]);
  }, 20000);
});

describe("延遲與 CPU(本機指標;不代表 Cloudflare 的實測,只防止明顯的退步)", () => {
  const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

  it("唯讀入口各 40 次的延遲:p50 與 p95", async () => {
    const entrances: Array<[string, () => Promise<Response>]> = [
      ["sync", () => post("/api/v1/sync", { roomCode: code, afterSeq: 9999 }, alice)],
      ["resume", () => post("/api/v1/session/resume", {}, alice)],
      ["realtime-token", () => post("/api/v1/realtime-token", {}, alice)],
      ["health", () => fetch(m.url + "/api/health")],
    ];
    const out: Record<string, { p50: number; p95: number }> = {};
    for (const [name, run] of entrances) {
      const xs: number[] = [];
      for (let i = 0; i < 40; i++) { const t0 = performance.now(); await (await run()).text(); xs.push(performance.now() - t0); }
      out[name] = { p50: Math.round(pct(xs, 0.5) * 10) / 10, p95: Math.round(pct(xs, 0.95) * 10) / 10 };
      expect(pct(xs, 0.95), `${name} p95 ${out[name].p95} ms`).toBeLessThan(400);
    }
    METRICS.latencyMs = out;
  }, 120000);

  it("聊天(寫入)8 次的延遲(受每位玩家 1 秒的最小間隔限制,所以用慢速取樣)", async () => {
    const xs: number[] = [];
    for (let i = 0; i < 8; i++) { await sleep(1100); const t0 = performance.now(); await (await post("/api/v1/chat", { roomCode: code, content: `延遲 ${i}` }, alice)).text(); xs.push(performance.now() - t0); }
    const p95 = pct(xs, 0.95);
    METRICS.chatLatencyMs = { p50: Math.round(pct(xs, 0.5) * 10) / 10, p95: Math.round(p95 * 10) / 10 };
    expect(p95, `聊天 p95 ${p95} ms`).toBeLessThan(400);
  }, 60000);

  it("workerd 每個請求的平均 CPU:200 個唯讀請求,< 20 毫秒(本機開發伺服器的退步警示,基準約 6 到 7 毫秒;Cloudflare 免費方案每個請求的 CPU 上限是 10 毫秒,但那是平台的計量,本機數字含開發伺服器的額外負擔,不能直接比較,真實數字看 Cloudflare 儀表板的 CPU 時間)", async () => {
    const before = m.cpuMs();
    if (Number.isNaN(before)) return; // 不是 Linux 時略過
    for (let i = 0; i < 200; i++) await (await post("/api/v1/sync", { roomCode: code, afterSeq: 9999 }, alice)).text();
    const perRequest = (m.cpuMs() - before) / 200;
    METRICS.workerdCpuMsPerRequest = Math.round(perRequest * 100) / 100;
    expect(perRequest, `每個請求 ${perRequest.toFixed(2)} ms`).toBeLessThan(20);
  }, 120000);
});
