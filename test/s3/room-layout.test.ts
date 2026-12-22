// @vitest-environment jsdom
// 第 17 張 staging 驗證回饋(2026-11-30):聊天訊息變多時整頁被擠掉、畫面上看不到自己的暱稱。
// - 房間畫面顯示「自己的暱稱」(建房、加入、續用三條路徑都有;只經 textContent)。
// - 聊天記錄:新訊息到達時,原本在底部的捲動位置跟著到底;使用者往上翻舊訊息時不搶走位置。
// - 版面:聊天記錄的高度以視窗為基準、寬螢幕時並排(題目與答題在左,聊天在右),避免整頁一直被拉長。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const room = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 5,
  question: "二加二,再乘以十。密碼是?", lastSeq: 0, ...over,
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 7 };
const ev = (seq: number, content = `m${seq}`) => ({ seq, type: "chat", nickname: "Alice", content, createdAt: "2026-11-15T12:00:00.000Z" });
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const log = () => root.querySelector<HTMLElement>('[role="log"]')!;
const identity = () => root.querySelector<HTMLElement>(".room-player");

function fakeFetch(opts: { syncEvents?: () => unknown[]; join?: Response; create?: Response; resume?: Response } = {}) {
  let events: unknown[] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/themes.json") return json([{ theme_id: "castle", name: "古堡驚魂", description: "d", mode: "random", pick: 5 }]);
    await Promise.resolve();
    if (url === "/api/v1/sync") { const e = opts.syncEvents ? opts.syncEvents() : events; return json({ ok: true, data: { room: room(), events: e, lastSeq: (e as any[]).length, hasMore: false } }); }
    if (url === "/api/v1/rooms/join") return opts.join!.clone();
    if (url === "/api/v1/rooms") return opts.create!.clone();
    if (url === "/api/v1/session/resume") return opts.resume ?? json({ ok: false, error: { code: "INVALID_TOKEN" } }, 401);
    throw new Error("unexpected " + url + String(init?.body ?? ""));
  });
  return { f: f as unknown as typeof fetch, setEvents: (e: unknown[]) => { events = e; } };
}
const setField = (form: HTMLFormElement, name: string, value: string) => {
  const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  el.value = value; el.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("房間畫面顯示自己的暱稱", () => {
  it("showRoom 帶暱稱時顯示在房間畫面;文字經 textContent(不解析 HTML)", async () => {
    const app = createApp(root, { fetch: fakeFetch().f });
    app.showRoom(room() as any, CLIENT as any, "<img src=x onerror=alert(1)>");
    await flush();
    expect(identity()!.textContent).toBe(`${MESSAGES.app.playerLabel}:<img src=x onerror=alert(1)>`);
    expect(identity()!.querySelector("img")).toBeNull();
  });
  it("沒有暱稱(舊呼叫方式)時不顯示這一行,也不出現 undefined", async () => {
    const app = createApp(root, { fetch: fakeFetch().f });
    app.showRoom(room() as any, CLIENT as any);
    await flush();
    expect(identity()).toBeNull();
    expect(root.textContent).not.toContain("undefined");
  });
  it("加入成功:顯示伺服端回傳的暱稱(重新登入時是第一次的暱稱)", async () => {
    const { f } = fakeFetch({ join: json({ ok: true, data: { roomCode: "ABCD2345", room: room(), player: { nickname: "小明" }, client: CLIENT } }) });
    const app = createApp(root, { fetch: f, getTurnstileToken: async () => "t" } as any);
    await app.ready;
    const form = root.querySelector<HTMLFormElement>('form[data-form="join"]')!;
    setField(form, "roomCode", "ABCD2345"); setField(form, "nickname", "xiaoming"); setField(form, "pin", "73917391");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await app.busy; await flush();
    expect(identity()!.textContent).toBe(`${MESSAGES.app.playerLabel}:小明`);
  });
  it("建房成功:顯示伺服端回傳的暱稱", async () => {
    const { f } = fakeFetch({ create: json({ ok: true, data: { roomCode: "ABCD2345", room: room(), player: { nickname: "Alice" }, client: CLIENT } }) });
    const app = createApp(root, { fetch: f, getTurnstileToken: async () => "t" } as any);
    await app.ready;
    const form = root.querySelector<HTMLFormElement>('form[data-form="create"]')!;
    setField(form, "nickname", "Alice"); setField(form, "pin", "73917391");
    form.querySelector<HTMLInputElement>('input[type="radio"]')!.checked = true;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await app.busy; await flush();
    expect(identity()!.textContent).toBe(`${MESSAGES.app.playerLabel}:Alice`);
  });
  it("重新整理後續用:顯示 resume 回傳的暱稱", async () => {
    const { f } = fakeFetch({ resume: json({ ok: true, data: { roomCode: "ABCD2345", room: room(), player: { nickname: "小華" }, client: CLIENT } }) });
    const app = createApp(root, { fetch: f, restoreSession: true } as any);
    await app.ready; await flush();
    expect(identity()!.textContent).toBe(`${MESSAGES.app.playerLabel}:小華`);
  });
  it("換關重繪房間內容後暱稱仍在", async () => {
    const { f } = fakeFetch();
    const app = createApp(root, { fetch: f });
    app.showRoom(room() as any, CLIENT as any, "Alice");
    await flush();
    expect(identity()).not.toBeNull();
    // 同步得知別人換關 → 房間內容重繪
    (f as any).mockImplementation(async (url: string) => {
      if (url === "/api/v1/sync") return json({ ok: true, data: { room: room({ progress: 2, question: "第二題" }), events: [], lastSeq: 0, hasMore: false } });
      return json([]);
    });
    await tick(8000);
    expect(root.textContent).toContain("第二題");
    expect(identity()!.textContent).toBe(`${MESSAGES.app.playerLabel}:Alice`);
  });
});

/** jsdom 沒有版面計算:scrollHeight 隨訊息數增加(每則 100,基底 900),與真實瀏覽器「插入後才變高」一致;可視高度 200。 */
function fakeScrollMetrics(el: HTMLElement, state: { scrollTop: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 900 + 100 * el.querySelectorAll("li").length });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 200 });
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => state.scrollTop, set: (v: number) => { state.scrollTop = v; } });
}

describe("聊天記錄的捲動", () => {
  async function started(first: unknown[]) {
    const ff = fakeFetch({ syncEvents: () => cur });
    let cur: unknown[] = first;
    const app = createApp(root, { fetch: ff.f });
    app.showRoom(room() as any, CLIENT as any, "Alice");
    await flush();
    const m = { scrollTop: 800 }; // 1 則訊息時 scrollHeight = 1000、可視 200 → 800 就是底部
    fakeScrollMetrics(log(), m);
    return { m, push: async (events: unknown[]) => { cur = events; await tick(8000); } };
  }
  it("使用者原本在底部時,新訊息到達後捲動位置移到最底", async () => {
    const t = await started([ev(1)]);
    await t.push([ev(1), ev(2)]);
    expect(log().querySelectorAll("li").length).toBe(2);
    expect(t.m.scrollTop).toBe(log().scrollHeight); // 到底(瀏覽器會把超出的值夾到最大值)
  });
  it("使用者往上翻舊訊息時,新訊息不會把位置搶走", async () => {
    const t = await started([ev(1)]);
    t.m.scrollTop = 100; // 離底部很遠
    await t.push([ev(1), ev(2)]);
    expect(log().querySelectorAll("li").length).toBe(2);
    expect(t.m.scrollTop).toBe(100);
  });
  it("第一次載入歷史訊息(捲動位置還在最上面)也捲到底,看到的是最新的訊息", async () => {
    const ff = fakeFetch({ syncEvents: () => [ev(1), ev(2), ev(3)] });
    const app = createApp(root, { fetch: ff.f });
    app.showRoom(room() as any, CLIENT as any, "Alice");
    const m = { scrollTop: 0 }; // 剛建立的記錄還沒捲動;在第一次同步回應之前就裝上版面數值
    fakeScrollMetrics(log(), m);
    await flush();
    expect(log().querySelectorAll("li").length).toBe(3);
    expect(m.scrollTop).toBe(log().scrollHeight);
  });
  it("離底部只差幾個像素(小數點與捲軸誤差)仍視為在底部", async () => {
    const t = await started([ev(1)]);
    t.m.scrollTop = 797; // 距底 3 px
    await t.push([ev(1), ev(2)]);
    expect(t.m.scrollTop).toBe(log().scrollHeight);
  });
});

describe("版面規則(CSS)", () => {
  const css = readFileSync(path.resolve(__dirname, "../../web/src/style.css"), "utf8");
  const rule = (sel: string) => new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  it("聊天記錄的最大高度以視窗為基準(不是固定的 rem),且仍可捲動", () => {
    const r = rule(".chat-log");
    expect(r).toMatch(/max-height:\s*[^;]*\d+d?vh/);
    expect(r).toMatch(/overflow-y:\s*auto/);
  });
  it("寬螢幕時房間畫面並排:有 room-layout 兩欄規則", () => {
    expect(css).toMatch(/@media\s*\(min-width:\s*\d+(\.\d+)?rem\)[^{]*\{[\s\S]*\.room-layout[\s\S]*grid-template-columns/);
  });
  it("房間畫面有 room-layout 容器,題目與答題在 room-main,聊天在 room-side", async () => {
    const app = createApp(root, { fetch: fakeFetch().f });
    app.showRoom(room() as any, CLIENT as any, "Alice");
    await flush();
    const layout = root.querySelector(".room-layout")!;
    expect(layout.querySelector(".room-main .question")).toBeTruthy();
    expect(layout.querySelector(".room-main form[data-form='answer']")).toBeTruthy();
    expect(layout.querySelector(".room-side [role='log']")).toBeTruthy();
  });
});
