// 第 26 張:壓力測試(S1;SPEC §15「數字為設計目標與估算,須由壓測驗證」)。
// 設計目標:20 個活躍房間 × 5 位玩家 = 100 位同時在線。每位玩家一個小時的動作(規格的模型:登入 1、token 換新 4、聊天 6、答題 4、回顧 2、補洞同步 2 = 19 次)
// 被壓縮到約 10 秒內送出(約 180 倍速),所有玩家與房間同時進行。
// 驗證:零錯誤、資料完整(序號連續、沒有重複、聊天一則不少)、每個入口的上游呼叫仍等於預算、延遲有上限;
// 並量出每個事件的資料庫位元組、每個房間事件的 Realtime 廣播列數、每場的 Edge Function 調用數,與 §15 的預算表對照。
// 限制:本機沒有真實的 Cloudflare、Supabase Realtime,所以這裡量的是「呼叫次數與資料量」(精確),延遲只是本機數字。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { sql } from "../support/stack";
import { startMeteredWorker, type Metered, type Hit } from "../support/metered";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const ROOMS = 20, PLAYERS = 5;
const CHATS = 6, WRONG_ANSWERS = 4, REVIEWS = 2, TOKENS = 4, SYNCS = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokenOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");

let m: Metered;
interface Rec { entrance: string; status: number; ms: number }
const recs: Rec[] = [];
const players: Array<{ room: number; idx: number; code: string; token: string }> = [];
const roomCodes: string[] = [];
let wallMs = 0, hitsDuringBurst: Hit[] = [];
let dbBefore = 0, dbAfter = 0, rtBefore = 0, rtAfter = 0, pgLogOffset = 0;
const METRICS: Record<string, unknown> = {};

async function call(entrance: string, p: string, body: unknown, token?: string) {
  const t0 = performance.now();
  const res = await fetch(m.url + p, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: m.url, ...(token ? { cookie: `__Host-session=${token}` } : {}) }, body: JSON.stringify(body) });
  const text = await res.text();
  recs.push({ entrance, status: res.status, ms: performance.now() - t0 });
  let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { res, json, text };
}
const dbBytes = () => Number(sql("select sum(pg_total_relation_size(c.oid)) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','t','i')").out);
const rtBytes = () => Number(sql("select pg_total_relation_size('realtime.messages')").out);
const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade; truncate security_events; truncate realtime.messages").status).toBe(0);
  m = await startMeteredWorker(8880);
  await (await fetch(m.url + "/api/health")).text(); // 暖機(設定快取)
  await call("warm", "/api/v1/rooms", { themeId: "demo-sequence", nickname: "Warm", pin: "004200", turnstileToken: "valid-token" });
  expect(sql("truncate rooms cascade; truncate realtime.messages").status).toBe(0);
  recs.length = 0;
  pgLogOffset = existsSync("/tmp/escape-room-pg.log") ? statSync("/tmp/escape-room-pg.log").size : 0;
  dbBefore = dbBytes(); rtBefore = rtBytes();
}, 240000);
afterAll(() => { writeFileSync("/tmp/escape-room-load-metrics.json", JSON.stringify(METRICS, null, 2)); m?.stop(); });

describe("準備:20 個房間、100 位玩家", () => {
  it("建房 20 個(同時)、每房再加入 4 位玩家(同時,每次 10 個並行)", async () => {
    const created = await Promise.all(Array.from({ length: ROOMS }, async (_, r) => {
      const c = await call("create", "/api/v1/rooms", { themeId: "demo-sequence", nickname: `R${r}P0`, pin: "004200", turnstileToken: "valid-token" });
      expect(c.res.status, c.text).toBe(200);
      return { r, code: c.json.data.roomCode as string, token: tokenOf(c.res) };
    }));
    for (const c of created) { roomCodes[c.r] = c.code; players.push({ room: c.r, idx: 0, code: c.code, token: c.token }); }
    const joins = created.flatMap((c) => Array.from({ length: PLAYERS - 1 }, (_, i) => ({ c, idx: i + 1 })));
    for (let i = 0; i < joins.length; i += 10) {
      await Promise.all(joins.slice(i, i + 10).map(async ({ c, idx }) => {
        const j = await call("join", "/api/v1/rooms/join", { roomCode: c.code, nickname: `R${c.r}P${idx}`, pin: "73917391" });
        expect(j.res.status, j.text).toBe(200);
        players.push({ room: c.r, idx, code: c.code, token: tokenOf(j.res) });
      }));
    }
    expect(players.length).toBe(ROOMS * PLAYERS);
  }, 240000);
});

describe("一小時的動作壓縮進約 10 秒(100 位玩家同時)", () => {
  it("每位玩家:token 換新 4、聊天 6、答題 4、回顧 2、補洞同步 2 —— 全部同時進行,零錯誤", async () => {
    await sleep(2300); // 讓答題的最小間隔(2 秒)從加入後開始計算
    const k = m.mark();
    const t0 = performance.now();
    await Promise.all(players.map(async (p) => {
      const stream = {
        tokens: async () => { for (let i = 0; i < TOKENS; i++) { await call("realtime-token", "/api/v1/realtime-token", {}, p.token); await sleep(500); } },
        chats: async () => { for (let i = 0; i < CHATS; i++) { await call("chat", "/api/v1/chat", { roomCode: p.code, content: `r${p.room}p${p.idx}c${i}` }, p.token); await sleep(1150); } },
        answers: async () => {
          // 第 0 位玩家依序答對三關(三個換關事件);其他人答錯 4 次
          if (p.idx === 0) { for (const [i, a] of ["12", "5", "5"].entries()) { await call("answer", "/api/v1/answer", { roomCode: p.code, progress: i + 1, answer: a }, p.token); await sleep(2150); } await call("answer", "/api/v1/answer", { roomCode: p.code, progress: 4, answer: "x" }, p.token); }
          else for (let i = 0; i < WRONG_ANSWERS; i++) { await call("answer", "/api/v1/answer", { roomCode: p.code, progress: 1, answer: `錯${i}` }, p.token); await sleep(2150); }
        },
        syncs: async () => { for (let i = 0; i < SYNCS; i++) { await sleep(2500); await call("sync", "/api/v1/sync", { roomCode: p.code, afterSeq: 0 }, p.token); } },
        reviews: async () => { await sleep(2600); for (let i = 0; i < REVIEWS; i++) { await call("stage-review", "/api/v1/stage-review", { roomCode: p.code, stage: 1 }, p.token); await sleep(300); } },
      };
      await Promise.all([stream.tokens(), stream.chats(), stream.answers(), stream.syncs(), stream.reviews()]);
    }));
    wallMs = performance.now() - t0;
    await sleep(500);
    hitsDuringBurst = m.since(k);
    dbAfter = dbBytes(); rtAfter = rtBytes();
    const burst = recs.filter((r) => !["create", "join", "warm"].includes(r.entrance));
    const bad = burst.filter((r) => r.status !== 200);
    expect(bad.map((r) => `${r.entrance} ${r.status}`), "壓力下不該有任何非 200").toEqual([]);
    expect(burst.length).toBe(ROOMS * PLAYERS * (TOKENS + CHATS + SYNCS + REVIEWS) + ROOMS * (3 + 1) + ROOMS * (PLAYERS - 1) * WRONG_ANSWERS);
    METRICS.burst = { requests: burst.length, wallSeconds: Math.round(wallMs / 100) / 10, requestsPerSecond: Math.round(burst.length / (wallMs / 1000)), compressionVsDesign: "100 位玩家 × 每小時 19 次 ≈ 0.53 次/秒的設計負載;這次約 " + Math.round(burst.length / (wallMs / 1000) / 0.53) + " 倍" };
  }, 240000);

  it("過載下的延遲(本機數字):每個入口的 p50、p95、p99 有上限,沒有逾時", () => {
    // 這是約 183 倍設計流量的過載剖面,整條鏈(wrangler dev、workerd、計數代理、PostgREST、Postgres)共用同一台機器,在約每秒 100 個請求飽和,
    // 所以延遲是「排隊」造成的,數字會是秒級;這裡只要求有上限(沒有請求卡死或逾時)。額定負載下的延遲在最後一個 describe。
    const by: Record<string, number[]> = {};
    for (const r of recs.filter((x) => x.entrance !== "warm")) (by[r.entrance] ??= []).push(r.ms);
    const out: Record<string, { n: number; p50: number; p95: number; p99: number; max: number }> = {};
    for (const [k, xs] of Object.entries(by)) out[k] = { n: xs.length, p50: Math.round(pct(xs, 0.5)), p95: Math.round(pct(xs, 0.95)), p99: Math.round(pct(xs, 0.99)), max: Math.round(Math.max(...xs)) };
    METRICS.overloadLatencyMs = out; // 先存起來:斷言失敗時也要看得到完整分布
    for (const [k, v] of Object.entries(out)) {
      expect(v.p99, `${k} p99(過載)`).toBeLessThan(20000);
      expect(v.max, `${k} 最慢的一個(過載)`).toBeLessThan(30000);
    }
  });
});

describe("資料完整(AC-CONC-05、AC-CONC-01):高並行之後沒有遺失、重複或空洞", () => {
  it("每個房間:聊天恰好 30 則(5 人 × 6)、換關 3 次;100 位玩家、100 個工作階段", () => {
    for (const code of roomCodes) {
      expect(Number(sql(`select count(*) from room_events where room_code = '${code}' and kind = 'chat'`).out), code).toBe(PLAYERS * CHATS);
      expect(Number(sql(`select count(*) from room_stages where room_code = '${code}'`).out), code).toBe(3);
    }
    expect(sql("select count(*) from players").out).toBe(String(ROOMS * PLAYERS));
    expect(sql("select count(*) from sessions").out).toBe(String(ROOMS * PLAYERS));
  });

  it("每個房間的事件序號:從 1 開始、連續、沒有重複", () => {
    expect(sql("select count(*) from (select room_code from room_events group by room_code having min(seq) <> 1 or max(seq) <> count(*) or count(distinct seq) <> count(*)) x").out).toBe("0");
  });

  it("每則聊天的內容都在(沒有被別人的寫入覆蓋):600 則標記全部找得到", () => {
    expect(sql("select count(distinct content) from room_events where kind = 'chat'").out).toBe(String(ROOMS * PLAYERS * CHATS));
  });

  it("資料庫日誌沒有死結(deadlock)、沒有鎖逾時", () => {
    const log = existsSync("/tmp/escape-room-pg.log") ? readFileSync("/tmp/escape-room-pg.log", "utf8").slice(pgLogOffset) : "";
    expect(log).not.toMatch(/deadlock detected|lock timeout|could not obtain lock/i);
  });
});

describe("測試設備本身", () => {
  it("計數代理沒有遇到任何連線錯誤(否則上面的 503 可能是設備的問題,不是產品的)", () => {
    expect(m.proxyErrors).toEqual([]);
  });
});

describe("上游呼叫仍符合預算(壓力下沒有放大)", () => {
  it("每個入口平均的上游呼叫次數等於預算(沒有重試、沒有多餘呼叫)", () => {
    const perReq: Record<string, number> = { "realtime-token": 1, chat: 2, answer: 2, sync: 2, "stage-review": 2 };
    const counts: Record<string, number> = { "realtime-token": 0, chat: 0, answer: 0, sync: 0, "stage-review": 0 };
    for (const r of recs.filter((x) => x.entrance in counts)) counts[r.entrance]++;
    const expectedDb = Object.entries(perReq).reduce((n, [k, v]) => n + v * counts[k], 0);
    const restHits = hitsDuringBurst.filter((h) => h.target === "rest" && h.name !== "record_security_event");
    expect(restHits.length, "壓力期間的資料庫往返總數").toBe(expectedDb);
    expect(hitsDuringBurst.filter((h) => h.name === "get_config")).toEqual([]);
    expect(hitsDuringBurst.filter((h) => h.status >= 400)).toEqual([]);
    METRICS.upstream = { workerRequests: Object.values(counts).reduce((a, b) => a + b, 0), dbRoundTrips: restHits.length, byName: Object.fromEntries([...new Set(restHits.map((h) => h.name))].map((n) => [n, restHits.filter((h) => h.name === n).length])) };
  });
});

describe("與 §15 預算表對照(用本次實測的單位成本推算)", () => {
  const SESSIONS_PER_DAY = 150, PLAYER_HOURS = 750, DAYS = 30;
  const rooms = ROOMS;

  it("Worker 請求(動作類):每玩家小時 19 次 × 750 玩家小時 ≈ 1.4 萬/日,在 10 萬/日的 70% 告警門檻以內", () => {
    const perPlayerHour = TOKENS + CHATS + WRONG_ANSWERS + REVIEWS + SYNCS + 1; // 登入 1、token 4、聊天 6、答題 4、回顧 2、補洞 2
    expect(perPlayerHour).toBe(19);
    const perDay = perPlayerHour * PLAYER_HOURS;
    METRICS.workerRequestsPerDay = perDay;
    expect(perDay).toBeLessThan(100000 * 0.7);
  });

  it("Realtime 訊息:每個房間事件恰好 1 列廣播(不是每位接收者一列);推算每月 ≈ 事件 × (1 + 5)", () => {
    const events = Number(sql("select count(*) from room_events").out);
    const rtRows = Number(sql("select count(*) from realtime.messages").out);
    // 每個事件在資料庫端寫 1 列廣播(接收者的投遞由 Realtime 伺服器依訂閱人數展開)。
    expect(rtRows, "廣播列數 / 事件數").toBe(events);
    const eventsPerRoomHour = events / rooms;                      // 本次一個房間一小時的事件數
    const messagesPerRoomHour = eventsPerRoomHour * (1 + PLAYERS);  // 送出 1 + 每位接收者 1
    const monthly = messagesPerRoomHour * SESSIONS_PER_DAY * DAYS;
    METRICS.realtime = { eventsPerRoomHour, messagesPerRoomHour, monthlyAt150PerDay: Math.round(monthly), monthlyAt300PerDay: Math.round(monthly * 2), freeLimit: 2_000_000, utilizationAt150: Math.round((monthly / 2_000_000) * 1000) / 10 };
    expect(monthly, "每日 150 場的每月 Realtime 訊息").toBeLessThan(2_000_000);
    expect(monthly, "規格估計 110 萬/月:實測不應比它高出 1.3 倍以上").toBeLessThan(1_100_000 * 1.3);
  });

  it("Edge Function 調用:每場 = 建房 1 + 加入 4 = 5 次;× 150 場 × 30 日 ≈ 2.3 萬/月,遠低於 50 萬/月", () => {
    const edge = recs.filter((r) => r.entrance === "create" || r.entrance === "join").length;
    const perSession = edge / rooms;
    expect(perSession).toBe(PLAYERS);
    const monthly = perSession * SESSIONS_PER_DAY * DAYS;
    METRICS.edgeFunctionMonthly = monthly;
    expect(monthly).toBeLessThan(500_000 * 0.1);
  });

  it("資料庫容量:每個房間(含索引、含 Realtime 暫存)的位元組 × max_total_rooms(300)遠低於 500 MB", () => {
    const perRoom = (dbAfter - dbBefore) / rooms;
    const rtPerRoom = (rtAfter - rtBefore) / rooms;
    const events = Number(sql("select count(*) from room_events").out);
    const projected = perRoom * 300;
    METRICS.database = { bytesPerRoom: Math.round(perRoom), realtimeBytesPerRoom: Math.round(rtPerRoom), bytesPerEvent: Math.round((dbAfter - dbBefore) / events), projectedAt300RoomsMB: Math.round(projected / 1048576 * 10) / 10 };
    expect(projected, "300 間房(max_total_rooms)的資料庫大小").toBeLessThan(500 * 1048576 * 0.2);
  });

  it("備援輪詢(最壞情況):以實測的單位成本推算可承受的每日場次,並確認預設的每日 150 場會超過免費額度", () => {
    const pollSeconds = Number(sql("select value from app_config where name = 'fallback_poll_seconds'").out);
    expect(pollSeconds).toBe(30);
    const pollsPerHour = 3600 / pollSeconds;                 // 120(idle-polling.test.ts 已用真實前端實測)
    const perPlayerHour = 19 + pollsPerHour;                  // 動作 + 輪詢
    const perSessionPlayerHours = PLAYERS * 1;                // 每場 5 位 × 1 小時
    const requestsPerSession = perPlayerHour * perSessionPlayerHours;
    const at = (util: number) => Math.floor((100000 * util) / requestsPerSession);
    METRICS.fallbackPolling = { pollsPerPlayerHour: pollsPerHour, requestsPerPlayerHour: perPlayerHour, requestsPerSession, maxSessionsPerDayAt100pct: at(1), maxSessionsPerDayAt70pct: at(0.7), maxSessionsPerDayAt50pct: at(0.5), requestsPerDayAt150Sessions: requestsPerSession * 150 };
    expect(requestsPerSession * 150, "每日 150 場 + 全員備援輪詢 = 超過 10 萬/日").toBeGreaterThan(100000);
    expect(at(0.7)).toBeLessThan(150);
    expect(at(0.7)).toBeGreaterThan(60); // 70% 門檻下還可以服務 100 場左右,規格的「降到約 50 場」是更保守的值
  });
});

describe("額定負載:約 19 倍設計流量(每秒 10 個請求,持續 20 秒),延遲要在合理範圍", () => {
  it("100 位玩家輪流動作(聊天 50%、同步 20%、token 10%、回顧 10%、答錯 10%),每個玩家的動作間隔 > 10 秒(遵守最小間隔)", async () => {
    const RATE = 10, SECONDS = 20, N = RATE * SECONDS;
    await sleep(2300);
    const mix = ["chat", "chat", "chat", "chat", "chat", "sync", "sync", "realtime-token", "stage-review", "answer"];
    const lat: Record<string, number[]> = {};
    const jobs: Promise<void>[] = [];
    let errors = 0;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const p = players[(i * 7) % players.length]; // 輪流,同一位玩家相隔 ≥ 14 個請求(1.4 秒以上;聊天最小間隔 1 秒)
      const kind = mix[i % mix.length];
      const run = async () => {
        const body = kind === "chat" ? { roomCode: p.code, content: `額定 ${i}` } : kind === "sync" ? { roomCode: p.code, afterSeq: 0 }
          : kind === "stage-review" ? { roomCode: p.code, stage: 1 } : kind === "answer" ? { roomCode: p.code, progress: 4, answer: "x" } : {};
        const path = kind === "realtime-token" ? "/api/v1/realtime-token" : `/api/v1/${kind}`;
        const before = recs.length;
        const r = await call(kind, path, body, p.token);
        const rec = recs[recs.length - 1]; void before;
        (lat[kind] ??= []).push(rec.ms);
        if (r.res.status !== 200) errors++;
      };
      jobs.push(run());
      await sleep(Math.max(0, t0 + ((i + 1) * 1000) / RATE - performance.now())); // 開放迴圈:固定速率出發,不等回應
    }
    await Promise.all(jobs);
    const all = Object.values(lat).flat();
    const out = Object.fromEntries(Object.entries(lat).map(([k, xs]) => [k, { n: xs.length, p50: Math.round(pct(xs, 0.5)), p95: Math.round(pct(xs, 0.95)), p99: Math.round(pct(xs, 0.99)) }]));
    METRICS.ratedLoad = { requestsPerSecond: RATE, seconds: SECONDS, overall: { p50: Math.round(pct(all, 0.5)), p95: Math.round(pct(all, 0.95)), p99: Math.round(pct(all, 0.99)) }, byEntrance: out };
    expect(errors, "額定負載下的非 200").toBe(0);
    expect(pct(all, 0.95), "整體 p95").toBeLessThan(500);
    expect(pct(all, 0.99), "整體 p99").toBeLessThan(1500);
  }, 120000);
});
