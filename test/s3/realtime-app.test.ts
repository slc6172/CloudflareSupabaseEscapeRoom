// @vitest-environment jsdom
// 第 17 張(S3):App 整合即時推送。AC-SYNC-08、AC-SYNC-09、AC-SYNC-10、AC-CHAT-11、AC-ANS-11、AC-NEW-02。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import type { ChannelStatus, RealtimeToken, Transport } from "../../web/src/realtime";

let root: HTMLElement;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(Date.parse("2026-11-27T00:00:00.000Z")); document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });
afterEach(() => { vi.useRealTimers(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (code: string, status = 401) => json({ ok: false, error: { code } }, status);
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };

const ev = (seq: number, over: Record<string, unknown> = {}) => ({ seq, type: "chat", nickname: "Bob", content: `訊息${seq}`, createdAt: "2026-11-27T00:00:00.000Z", ...over });
const dbEv = (seq: number, over: Record<string, unknown> = {}) => ({ seq, type: "chat", nickname: "Bob", content: `訊息${seq}`, created_at: "2026-11-27T00:00:00.000Z", ...over });
const roomView = (progress: number, lastSeq: number) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: progress > 2 ? "solved" : "active", progress, total: 2,
  question: progress > 2 ? null : `第 ${progress} 題的文字`, lastSeq, solvedStages: Array.from({ length: Math.min(progress - 1, 2) }, (_, i) => i + 1),
});
const dbRoom = (progress: number, lastSeq: number) => ({
  room_code: "ABCD2345", theme: { theme_id: "castle", name: "古堡驚魂" }, status: progress > 2 ? "solved" : "active", progress, total: 2,
  question: progress > 2 ? null : `第 ${progress} 題的文字`, last_seq: lastSeq, solved_stages: Array.from({ length: Math.min(progress - 1, 2) }, (_, i) => i + 1),
});
const TOKEN = (over: Partial<RealtimeToken> = {}): RealtimeToken => ({
  token: "jwt-1", expiresAt: new Date(Date.parse("2026-11-27T00:00:00.000Z") + 900_000).toISOString(), expiresInSeconds: 900, topic: "room:rid",
  generation: 1, url: "https://x.supabase.co", apiKey: "sb_publishable_x", ...over,
});

function setup(opts: { serverEvents?: any[]; progress?: number; tokenReply?: () => Response } = {}) {
  const server = { events: opts.serverEvents ?? [], progress: opts.progress ?? 1 };
  const calls: Array<{ url: string; body: any }> = [];
  const count = (p: string) => calls.filter((c) => c.url === p).length;
  let onChatRequest: (() => void) | null = null;
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    const last = server.events.at(-1)?.seq ?? 0;
    if (url === "/themes.json") return json([]);
    if (url === "/api/v1/session/resume") return json({ ok: true, data: { roomCode: "ABCD2345", room: roomView(server.progress, last), player: { nickname: "Alice" }, client: CLIENT } });
    if (url === "/api/v1/sync") {
      const events = server.events.filter((e) => e.seq > body.afterSeq);
      return json({ ok: true, data: { room: roomView(server.progress, last), events, lastSeq: last, hasMore: false } });
    }
    if (url === "/api/v1/realtime-token") return opts.tokenReply ? opts.tokenReply() : json({ ok: true, data: TOKEN() });
    if (url === "/api/v1/chat") {
      const e = ev(last + 1, { nickname: "Alice", content: body.content });
      server.events.push(e);
      onChatRequest?.();
      return json({ ok: true, data: { event: e, lastSeq: e.seq } });
    }
    if (url === "/api/v1/session/logout") return json({ ok: true, data: { loggedOut: true } });
    throw new Error("unexpected " + url);
  });
  let handlers!: { onEvent(n: string, p: unknown): void; onStatus(s: ChannelStatus): void };
  const transport: Transport & { connectInfo: RealtimeToken | null; closed: number; auth: string[] } = {
    connectInfo: null, closed: 0, auth: [],
    connect(info, h) { this.connectInfo = info; handlers = h; },
    setAuth(t) { this.auth.push(t); },
    close() { this.closed++; },
  };
  return {
    f: f as unknown as typeof fetch, server, calls, count, transport,
    emit: (n: string, p: unknown) => handlers.onEvent(n, p),
    status: (s: ChannelStatus) => handlers.onStatus(s),
    beforeChatResponse: (fn: () => void) => { onChatRequest = fn; },
  };
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function enter(s: ReturnType<typeof setup>) {
  const app = createApp(root, { fetch: s.f, restoreSession: true, realtimeTransport: () => s.transport } as any);
  await tick(0); await app.ready; await tick(0);
  return app;
}
const lis = () => [...root.querySelectorAll<HTMLLIElement>(".chat-log li")].map((li) => `${li.getAttribute("data-seq")}:${li.textContent}`);
const alertText = () => root.querySelector('[role="alert"]')!.textContent;

describe("進入房間", () => {
  it("初始同步一次、向 Worker 要 JWT 一次、以回傳的資訊連線(含 topic 與網址)", async () => {
    const s = setup({ serverEvents: [ev(1)] });
    await enter(s);
    expect(s.count("/api/v1/sync")).toBe(1);
    expect(s.count("/api/v1/realtime-token")).toBe(1);
    expect(s.calls.find((c) => c.url === "/api/v1/realtime-token")!.body).toEqual({});
    expect(s.transport.connectInfo).toMatchObject({ topic: "room:rid", url: "https://x.supabase.co", apiKey: "sb_publishable_x" });
    expect(lis()).toEqual(["1:Bob: 訊息1"]);
  });
});

describe("即時正常時不輪詢(AC-SYNC-10)", () => {
  it("連上後,房間閒置 10 分鐘 → 沒有任何新的同步請求(連上當下補齊的那一次除外)", async () => {
    const s = setup();
    await enter(s);
    s.status("SUBSCRIBED");
    await tick(0);
    const after = s.count("/api/v1/sync");
    expect(after).toBeLessThanOrEqual(2);
    await tick(10 * 60_000);
    expect(s.count("/api/v1/sync")).toBe(after);
  });

  it("連上之前(還沒收到 SUBSCRIBED)仍照備援輪詢的間隔同步(沒有 Realtime 的情況不受影響)", async () => {
    const s = setup();
    await enter(s);
    const before = s.count("/api/v1/sync");
    await tick(30_000);
    expect(s.count("/api/v1/sync")).toBe(before + 1);
  });
});

describe("即時事件直接顯示,不經同步(AC-CHAT-11、AC-ANS-11)", () => {
  it("別人的聊天:推送後立刻出現在記錄,沒有同步請求,且只出現一次", async () => {
    const s = setup({ serverEvents: [ev(1)] });
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    const syncs = s.count("/api/v1/sync");
    s.emit("chat", dbEv(2));
    s.emit("chat", dbEv(2)); // 重複送達
    expect(lis()).toEqual(["1:Bob: 訊息1", "2:Bob: 訊息2"]);
    expect(s.count("/api/v1/sync")).toBe(syncs);
  });

  it("別人答對換關:新的題目與進度、公告、已解關卡都更新,沒有同步請求", async () => {
    const s = setup({ serverEvents: [] });
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    const syncs = s.count("/api/v1/sync");
    expect(root.textContent).toContain("第 1 題的文字");
    s.emit("stage_solved", { event: dbEv(1, { type: "system", nickname: null, content: "Bob 答對了,進入第 2 關" }), room: dbRoom(2, 1), solved_stage: 1 });
    expect(root.textContent).toContain("第 2 題的文字");
    expect(root.textContent).toContain(MESSAGES.app.progress(2, 2));
    expect(lis()).toEqual(["1:Bob 答對了,進入第 2 關"]);
    expect(s.count("/api/v1/sync")).toBe(syncs);
  });

  it("別人破關:顯示破關狀態,答題表單移除", async () => {
    const s = setup({ progress: 2 });
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    expect(root.querySelector('form[data-form="answer"]')).toBeTruthy();
    s.emit("stage_solved", { event: dbEv(1, { type: "system", nickname: null, content: "Bob 答對了,全部關卡完成!" }), room: dbRoom(3, 1), solved_stage: 2 });
    expect(root.querySelector('form[data-form="answer"]')).toBeNull();
    expect(lis()).toEqual(["1:Bob 答對了,全部關卡完成!"]);
  });

  it("自己發的聊天:回應先到再收到推送(或反過來)都只出現一次,也不會多送同步請求", async () => {
    const s = setup();
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    const syncs = s.count("/api/v1/sync");
    const send = async (text: string) => {
      const input = root.querySelector<HTMLInputElement>('form[data-form="chat"] input')!;
      input.value = text; input.dispatchEvent(new Event("input", { bubbles: true }));
      root.querySelector('form[data-form="chat"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await tick(0);
    };
    await send("第一句"); // 回應先到
    s.emit("chat", dbEv(1, { nickname: "Alice", content: "第一句" }));
    s.beforeChatResponse(() => s.emit("chat", dbEv(2, { nickname: "Alice", content: "第二句" }))); // 推送比回應先到
    await send("第二句");
    expect(lis()).toEqual(["1:Alice: 第一句", "2:Alice: 第二句"]);
    expect(s.count("/api/v1/sync")).toBe(syncs);
  });
});

describe("序號缺口與重連時補洞(AC-SYNC-08)", () => {
  it("收到跳號的事件 → 立即同步一次,缺的事件依序補上、不重複", async () => {
    const s = setup({ serverEvents: [ev(1)] });
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    s.server.events.push(ev(2), ev(3)); // 伺服端已有 2、3,但推送只送到 3
    const syncs = s.count("/api/v1/sync");
    s.emit("chat", dbEv(3));
    await tick(0);
    expect(s.count("/api/v1/sync")).toBe(syncs + 1);
    expect(lis()).toEqual(["1:Bob: 訊息1", "2:Bob: 訊息2", "3:Bob: 訊息3"]);
  });

  it("連線中斷後重新連上 → 立即補齊一次(中斷期間漏掉的事件出現)", async () => {
    const s = setup();
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    s.status("CHANNEL_ERROR");
    s.server.events.push(ev(1), ev(2));
    await tick(3_000);
    s.status("SUBSCRIBED");
    await tick(0);
    expect(lis()).toEqual(["1:Bob: 訊息1", "2:Bob: 訊息2"]);
  });

  it("分頁回到前景 → 同步一次補齊", async () => {
    const s = setup();
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    s.server.events.push(ev(1));
    const syncs = s.count("/api/v1/sync");
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(0);
    expect(s.count("/api/v1/sync")).toBe(syncs + 1);
    expect(lis()).toEqual(["1:Bob: 訊息1"]);
  });
});

describe("備援輪詢(AC-SYNC-09)", () => {
  it("連線中斷超過門檻 → 恢復每 30 秒輪詢;連上後再度停止", async () => {
    const s = setup();
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    await tick(5 * 60_000);
    const base = s.count("/api/v1/sync");
    s.status("CHANNEL_ERROR");
    await tick(9_000);
    expect(s.count("/api/v1/sync")).toBe(base); // 門檻內:不輪詢
    await tick(11_000 + 30_000);
    expect(s.count("/api/v1/sync")).toBeGreaterThan(base); // 門檻後開始輪詢
    await tick(60_000);
    const during = s.count("/api/v1/sync");
    expect(during).toBeGreaterThanOrEqual(base + 2);
    s.status("SUBSCRIBED");
    await tick(0);
    const afterReconnect = s.count("/api/v1/sync");
    await tick(5 * 60_000);
    expect(s.count("/api/v1/sync")).toBe(afterReconnect); // 又停止了
  });
});

describe("被新登入取代、換新失敗(AC-NEW-02、AC-NEW-03)", () => {
  it("收到比自己世代大的 session_replaced → 回登入畫面、固定訊息、焦點在標題、傳輸關閉、不再同步或換新", async () => {
    const s = setup();
    const app = await enter(s); s.status("SUBSCRIBED"); await tick(0);
    s.emit("session_replaced", dbEv(1, { type: "session_replaced", nickname: "Alice", content: "Alice", generation: 2 }));
    await tick(0);
    expect(app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    expect(document.activeElement).toBe(root.querySelector("h1"));
    expect(root.querySelector("h1")!.textContent).toBe(MESSAGES.app.loginHeading);
    expect(s.transport.closed).toBeGreaterThanOrEqual(1);
    const syncs = s.count("/api/v1/sync"); const tokens = s.count("/api/v1/realtime-token");
    await tick(30 * 60_000);
    expect(s.count("/api/v1/sync")).toBe(syncs);
    expect(s.count("/api/v1/realtime-token")).toBe(tokens);
    expect(root.textContent).not.toContain("訊息");
  });

  it("世代等於自己(同步補到的歷史事件)→ 不登出、也不顯示在聊天記錄", async () => {
    const s = setup({ serverEvents: [ev(1, { type: "session_replaced", nickname: "Alice", content: "Alice", generation: 1 }), ev(2)] });
    const app = await enter(s); s.status("SUBSCRIBED"); await tick(0);
    expect(app.screen()).toBe("room");
    expect(lis()).toEqual(["2:Bob: 訊息2"]);
    s.emit("chat", dbEv(3));
    expect(lis()).toEqual(["2:Bob: 訊息2", "3:Bob: 訊息3"]);
  });

  it("到期前換新:更新傳輸的 JWT,不重新連線", async () => {
    const s = setup({ tokenReply: (() => { let n = 0; return () => json({ ok: true, data: TOKEN(n++ === 0 ? {} : { token: "jwt-2", expiresAt: new Date(Date.parse("2026-11-27T00:00:00.000Z") + 1_800_000).toISOString() }) }); })() });
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    await tick(841_000);
    expect(s.transport.auth).toEqual(["jwt-2"]);
    expect(s.count("/api/v1/realtime-token")).toBe(2);
  });

  it("換新時伺服端說工作階段已失效 → 回登入畫面並顯示固定訊息", async () => {
    let n = 0;
    const s = setup({ tokenReply: () => (n++ === 0 ? json({ ok: true, data: TOKEN() }) : fail("INVALID_TOKEN")) });
    const app = await enter(s); s.status("SUBSCRIBED"); await tick(0);
    await tick(841_000);
    expect(app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    expect(document.activeElement).toBe(root.querySelector("h1"));
  });
});

describe("離開房間", () => {
  it("登出 → 傳輸關閉,之後不再要 JWT 或同步", async () => {
    const s = setup();
    await enter(s); s.status("SUBSCRIBED"); await tick(0);
    root.querySelector<HTMLButtonElement>('button[data-role="logout"]')!.click();
    await tick(0);
    expect(s.transport.closed).toBeGreaterThanOrEqual(1);
    const syncs = s.count("/api/v1/sync"); const tokens = s.count("/api/v1/realtime-token");
    await tick(30 * 60_000);
    expect(s.count("/api/v1/sync")).toBe(syncs);
    expect(s.count("/api/v1/realtime-token")).toBe(tokens);
  });
});
