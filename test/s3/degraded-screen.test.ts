// @vitest-environment jsdom
// 第 24 張:降級畫面(AC-NEW-09、AC-CAP-05 前端部分)。S3。
// 連續 API 失敗(額度用盡的平台錯誤頁、連線失敗、UNAVAILABLE)→ 固定的「暫時忙碌」畫面、退避重試、恢復後自動回來;
// 不顯示任何技術細節;進行中的 Realtime 連線仍收事件(動作失敗)。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import type { ChannelStatus, RealtimeToken, Transport } from "../../web/src/realtime";

let root: HTMLElement;
const T0 = Date.parse("2026-11-27T00:00:00.000Z");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });
afterEach(() => { vi.useRealTimers(); delete (document as any).hidden; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (code: string, status = 401) => json({ ok: false, error: { code } }, status);
const platformPage = () => new Response("<html><title>Error 1027</title>daily request limit /srv/internal/stack.ts:12</html>", { status: 429 });
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };
const ev = (seq: number, over: Record<string, unknown> = {}) => ({ seq, type: "chat", nickname: "Bob", content: `訊息${seq}`, createdAt: "2026-11-27T00:00:00.000Z", ...over });
const dbEv = (seq: number, over: Record<string, unknown> = {}) => ({ seq, type: "chat", nickname: "Bob", content: `訊息${seq}`, created_at: "2026-11-27T00:00:00.000Z", ...over });
const roomView = (lastSeq: number) => ({ roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 2, question: "第 1 題的文字", lastSeq, solvedStages: [] });
const TOKEN = (): RealtimeToken => ({ token: "jwt-1", expiresAt: new Date(T0 + 900_000).toISOString(), expiresInSeconds: 900, topic: "room:rid", generation: 1, url: "https://x.supabase.co", apiKey: "sb_publishable_x" });

interface Opts { inRoom?: boolean }
function setup(opts: Opts = {}) {
  const s = { healthDelayMs: 0, outage: false, healthUp: false, healthReply: null as null | (() => Response), joinReply: (() => err("BAD_CREDENTIALS")) as () => Response, events: [] as any[] };
  const healthTimes: number[] = [];
  const calls: string[] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url === "/themes.json") return json([]);
    if (url === "/api/health") {
      healthTimes.push(Date.now() - T0);
      if (s.healthDelayMs) await new Promise((r) => setTimeout(r, s.healthDelayMs));
      if (s.healthReply) return s.healthReply();
      return s.healthUp ? json({ ok: true }) : platformPage();
    }
    if (s.outage) return platformPage();
    const last = s.events.at(-1)?.seq ?? 0;
    if (url === "/api/v1/session/resume") return opts.inRoom ? json({ ok: true, data: { roomCode: "ABCD2345", room: roomView(last), player: { nickname: "Alice" }, client: CLIENT } }) : err("INVALID_TOKEN");
    if (url === "/api/v1/rooms/join") return s.joinReply();
    if (url === "/api/v1/sync") { const body = JSON.parse(String(init!.body)); return json({ ok: true, data: { room: roomView(last), events: s.events.filter((e) => e.seq > body.afterSeq), lastSeq: last, hasMore: false } }); }
    if (url === "/api/v1/realtime-token") return json({ ok: true, data: TOKEN() });
    throw new Error("unexpected " + url);
  });
  let handlers!: { onEvent(n: string, p: unknown): void; onStatus(st: ChannelStatus): void };
  const transport: Transport = { connect(_i, h) { handlers = h; }, setAuth() {}, close() {} };
  return { s, f: f as unknown as typeof fetch, calls, healthTimes, transport, emit: (n: string, p: unknown) => handlers.onEvent(n, p), status: (st: ChannelStatus) => handlers.onStatus(st) };
}
type Harness = ReturnType<typeof setup>;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function enter(h: Harness, extra: Record<string, unknown> = {}) {
  const app = createApp(root, { fetch: h.f, restoreSession: true, realtimeTransport: () => h.transport, random: () => 0.5, ...extra } as any);
  await tick(0); await app.ready; await tick(0);
  return app;
}
const q = <T extends Element>(sel: string) => root.querySelector<T>(sel)!;
const set = (name: string, value: string) => { const el = q<HTMLInputElement>(`form[data-form="join"] input[name="${name}"]`); el.value = value; };
async function joinOnce(app: { busy: Promise<void> }) {
  set("roomCode", "ABCD2345"); set("nickname", "Bob"); set("pin", "73917391");
  q<HTMLFormElement>('form[data-form="join"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await tick(0); await app.busy; await tick(0);
}
const busyScreen = () => root.querySelector<HTMLElement>('[data-role="busy-screen"]');
const BUSY_TEXT = () => `${MESSAGES.app.busyHeading}${MESSAGES.app.busyBody}`;

describe("什麼時候出現「暫時忙碌」畫面(AC-NEW-09)", () => {
  it("連續 3 次失敗才出現:前 2 次只顯示一般的固定錯誤訊息", async () => {
    const h = setup(); const app = await enter(h);
    h.s.outage = true;
    await joinOnce(app);
    await joinOnce(app);
    expect(busyScreen()).toBeNull();
    expect(q('[role="alert"].error').textContent).toBe(MESSAGES.errors.UNAVAILABLE);
    await joinOnce(app);
    expect(busyScreen()).not.toBeNull();
  });

  it("中間只要伺服端有回應(哪怕是錯誤碼,例如 BAD_CREDENTIALS),連續次數就歸零", async () => {
    const h = setup(); const app = await enter(h);
    h.s.outage = true;
    await joinOnce(app); await joinOnce(app);
    h.s.outage = false; // 伺服端回 BAD_CREDENTIALS = 有回應
    await joinOnce(app);
    h.s.outage = true;
    await joinOnce(app); await joinOnce(app);
    expect(busyScreen()).toBeNull(); // 只連續 2 次
    await joinOnce(app);
    expect(busyScreen()).not.toBeNull();
  });

  it("連線失敗(fetch 拒絕)與資料庫的 UNAVAILABLE 也算;INTERNAL 與一般錯誤碼不算", async () => {
    const h = setup(); const app = await enter(h);
    for (const reply of [() => err("INTERNAL", 500), () => err("RATE_LIMITED", 429), () => err("CAPACITY", 503), () => err("BAD_CREDENTIALS")]) {
      h.s.joinReply = reply;
      for (let i = 0; i < 4; i++) await joinOnce(app);
    }
    expect(busyScreen()).toBeNull();
    h.s.joinReply = () => err("UNAVAILABLE", 503);
    for (let i = 0; i < 3; i++) await joinOnce(app);
    expect(busyScreen()).not.toBeNull();
  });

  it("沒有達到門檻就不會打健康檢查", async () => {
    const h = setup(); const app = await enter(h);
    h.s.outage = true;
    await joinOnce(app); await joinOnce(app);
    await tick(10 * 60_000);
    expect(h.calls.filter((c) => c === "/api/health")).toEqual([]);
  });
});

describe("畫面內容:固定訊息,不顯示任何技術細節", () => {
  async function degrade(h: Harness) {
    const app = await enter(h);
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await joinOnce(app);
    return app;
  }

  it("標題與說明是固定的繁體中文;整個畫面的文字恰好是這兩段(沒有錯誤碼、狀態碼、網址、伺服端文字、重試次數)", async () => {
    const h = setup(); await degrade(h);
    const screen = busyScreen()!;
    expect(screen.querySelector("h1")!.textContent).toBe(MESSAGES.app.busyHeading);
    expect(screen.textContent).toBe(BUSY_TEXT());
    for (const leak of ["UNAVAILABLE", "INTERNAL", "429", "503", "1027", "/api", "stack", "internal", "Error"]) expect(screen.textContent).not.toContain(leak);
    expect(MESSAGES.app.busyHeading).toBe("系統暫時忙碌");
  });

  it("無障礙:role=alertdialog、aria-modal、以標題命名;焦點移到標題;下面的畫面被 inert(鍵盤與螢幕閱讀器碰不到)", async () => {
    const h = setup(); await degrade(h);
    const screen = busyScreen()!;
    expect(screen.getAttribute("role")).toBe("alertdialog");
    expect(screen.getAttribute("aria-modal")).toBe("true");
    const heading = screen.querySelector("h1")!;
    expect(screen.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(screen.getAttribute("aria-describedby")).toBe(screen.querySelector("p")!.id);
    expect(document.activeElement).toBe(heading);
    for (const sel of [".screen", '[role="alert"].error', ".status"]) expect(q(sel).hasAttribute("inert"), sel).toBe(true);
  });

  it("同一時間只有一個忙碌畫面(後續的失敗不會疊加)", async () => {
    const h = setup(); const app = await degrade(h);
    for (let i = 0; i < 3; i++) await joinOnce(app);
    expect(root.querySelectorAll('[data-role="busy-screen"]').length).toBe(1);
  });
});

describe("退避重試", () => {
  async function degrade(h: Harness, extra: Record<string, unknown> = {}) {
    const app = await enter(h, extra);
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await joinOnce(app);
    return app;
  }

  it("健康檢查的間隔依序是 2、4、8、16、32、60、60 … 秒(上限 60 秒);每次一個請求", async () => {
    const h = setup(); await degrade(h);
    const t = Date.now() - T0;
    await tick(10 * 60_000);
    const deltas = h.healthTimes.map((x, i) => x - (i === 0 ? t : h.healthTimes[i - 1]));
    expect(deltas.slice(0, 8)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });

  it("加上隨機抖動 ±20%,避免所有玩家同時重試:隨機值 0 → 0.8 倍、1 → 1.2 倍", async () => {
    for (const [r, first] of [[0, 1600], [1, 2400]] as const) {
      document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!;
      const h = setup(); await degrade(h, { random: () => r });
      const t = Date.now() - T0;
      await tick(5000);
      expect(h.healthTimes[0] - t, `random=${r}`).toBe(first);
    }
  });

  it("分頁在背景時不打健康檢查;回到前景立即檢查一次", async () => {
    const h = setup(); await degrade(h);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    await tick(10 * 60_000);
    expect(h.healthTimes.length).toBe(0);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(0);
    expect(h.healthTimes.length).toBe(1);
  });

  it("只有 HTTP 200 且 {ok:true} 才算恢復:503、503 但本文 ok:true、200 但 ok:false、平台錯誤頁、連線失敗都繼續等", async () => {
    const h = setup(); await degrade(h);
    for (const reply of [() => json({ ok: false }, 503), () => json({ ok: true }, 503), () => json({ ok: false }, 200), () => platformPage(), () => new Response("ok", { status: 200 }), () => { throw new TypeError("Failed to fetch"); }]) {
      h.s.healthReply = reply as () => Response;
      await tick(60_000);
      expect(busyScreen(), String(reply)).not.toBeNull();
    }
  });
});

describe("恢復", () => {
  it("健康檢查恢復 → 畫面消失、下面的畫面恢復可用、朗讀「已恢復連線」、不再打健康檢查;焦點回到原來的欄位", async () => {
    const h = setup(); const app = await enter(h);
    q<HTMLInputElement>('form[data-form="join"] input[name="nickname"]').focus();
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await joinOnce(app);
    q<HTMLInputElement>('form[data-form="join"] input[name="nickname"]'); // 仍在原處
    h.s.outage = false; h.s.healthUp = true;
    await tick(2000);
    expect(busyScreen()).toBeNull();
    for (const sel of [".screen", '[role="alert"].error', ".status"]) expect(q(sel).hasAttribute("inert"), sel).toBe(false);
    expect(q(".status").textContent).toBe(MESSAGES.app.recovered);
    expect(q('[role="alert"].error').textContent).toBe(""); // 過期的錯誤訊息被清除
    expect(document.activeElement).toBe(q('form[data-form="join"] input[name="nickname"]'));
    const n = h.healthTimes.length;
    await tick(10 * 60_000);
    expect(h.healthTimes.length).toBe(n);
  });

  it("恢復後再次連續失敗又會出現,而且退避從 2 秒重新開始(次數與間隔都已重置)", async () => {
    const h = setup(); const app = await enter(h);
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await joinOnce(app);
    await tick(2000 + 4000); // 兩次失敗的探測
    h.s.outage = false; h.s.healthUp = true;
    await tick(8000);
    expect(busyScreen()).toBeNull();
    h.s.outage = true; h.s.healthUp = false; h.healthTimes.length = 0;
    await joinOnce(app); await joinOnce(app);
    expect(busyScreen()).toBeNull();
    await joinOnce(app);
    expect(busyScreen()).not.toBeNull();
    const t = Date.now() - T0;
    await tick(2000);
    expect(h.healthTimes[0] - t).toBe(2000);
  });

  it("任何 API 請求成功也會讓畫面恢復(不必等下一次健康檢查)", async () => {
    const h = setup({ inRoom: true }); const app = await enter(h);
    h.status("SUBSCRIBED");
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await sendChat(`第${i}句`);
    expect(busyScreen()).not.toBeNull();
    h.s.outage = false; h.s.healthUp = false; // 健康檢查仍失敗,但同步請求成功了
    void app;
    // 備援輪詢被 SUBSCRIBED 關閉;Realtime 重新連上時會立即同步一次,那個請求成功就恢復
    h.status("CHANNEL_ERROR");
    h.status("SUBSCRIBED");
    await tick(0);
    expect(busyScreen()).toBeNull();
    expect(h.healthTimes.length).toBe(0); // 沒有等到任何健康檢查
  });
});

describe("探測進行中時已因別的請求恢復", () => {
  it("探測結果之後才回來,不會讓「恢復」再發生一次(不重複朗讀、不重複同步)", async () => {
    const h = setup({ inRoom: true }); await enter(h);
    h.status("SUBSCRIBED"); await tick(0);
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await sendChat("x");
    expect(busyScreen()).not.toBeNull();
    h.s.healthDelayMs = 1000; h.s.healthUp = true;
    await tick(2000); // 探測開始,但還沒回來
    expect(h.healthTimes.length).toBe(1);
    h.s.outage = false;
    h.status("CHANNEL_ERROR"); h.status("SUBSCRIBED"); // Realtime 重連的同步請求先成功 → 恢復
    await tick(0);
    expect(busyScreen()).toBeNull();
    const syncs = h.calls.filter((c) => c === "/api/v1/sync").length;
    await tick(1000); // 探測的回應現在才到
    expect(busyScreen()).toBeNull();
    expect(h.calls.filter((c) => c === "/api/v1/sync").length).toBe(syncs);
    await tick(10 * 60_000);
    expect(h.healthTimes.length).toBe(1);
  });
});

const sendChat = async (text: string) => {
  const input = q<HTMLInputElement>('form[data-form="chat"] input[name="message"]');
  input.value = text;
  q<HTMLFormElement>('form[data-form="chat"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await tick(0); await tick(0);
};

describe("進行中的房間:Realtime 仍收事件,動作失敗(AC-CAP-05)", () => {
  it("忙碌畫面期間,即時事件照樣進入聊天記錄(畫面後面);送出聊天失敗且輸入保留;恢復後看得到", async () => {
    const h = setup({ inRoom: true }); await enter(h);
    h.status("SUBSCRIBED"); await tick(0);
    h.s.outage = true;
    await sendChat("我的訊息");
    expect(q('[role="alert"].error').textContent).toBe(MESSAGES.errors.UNAVAILABLE);
    expect(q<HTMLInputElement>('form[data-form="chat"] input[name="message"]').value).toBe("我的訊息"); // 輸入保留
    await sendChat("我的訊息"); await sendChat("我的訊息");
    expect(busyScreen()).not.toBeNull();
    h.emit("chat", dbEv(1, { content: "忙碌期間的即時訊息" })); // 不經 Worker,不受額度影響
    await tick(0);
    expect([...root.querySelectorAll(".chat-log li")].map((li) => li.textContent)).toEqual(["Bob: 忙碌期間的即時訊息"]);
    h.s.outage = false; h.s.healthUp = true;
    await tick(2000);
    expect(busyScreen()).toBeNull();
    expect([...root.querySelectorAll(".chat-log li")].map((li) => li.textContent)).toEqual(["Bob: 忙碌期間的即時訊息"]);
    expect(q<HTMLInputElement>('form[data-form="chat"] input[name="message"]').value).toBe("我的訊息");
  });

  it("恢復時立即同步一次,補回忙碌期間沒收到的事件", async () => {
    const h = setup({ inRoom: true }); await enter(h);
    h.status("SUBSCRIBED"); await tick(0);
    h.s.outage = true;
    for (let i = 0; i < 3; i++) await sendChat("x");
    h.s.events.push(ev(1, { content: "錯過的訊息" })); // 伺服端有,但即時推送沒送到
    h.s.outage = false; h.s.healthUp = true;
    await tick(2000);
    expect(busyScreen()).toBeNull();
    await tick(0);
    expect([...root.querySelectorAll(".chat-log li")].map((li) => li.textContent)).toEqual(["Bob: 錯過的訊息"]);
  });
});
