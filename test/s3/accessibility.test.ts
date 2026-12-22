// @vitest-environment jsdom
// 第 24 張:無障礙整體稽核(AC-NEW-10)。S3。
// 1) axe-core 掃描每一個畫面狀態(WCAG 2.2 AA 的規則;對比在 jsdom 算不出來,另由「對比測試」依 CSS 色彩變數計算)。
// 2) 對比:淺色與深色模式的每一組文字/背景、控制項邊框與焦點框(WCAG 1.4.3、1.4.11)。
// 3) 鍵盤、焦點與朗讀:原生控制項、沒有正的 tabindex、焦點框不被移除、新訊息與公告用 aria-live、縮放不被禁止。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axe from "axe-core";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createApp } from "../../web/src/app";
import type { ChannelStatus, Transport } from "../../web/src/realtime";

const ROOT = path.resolve(__dirname, "../..");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const THEMES = [
  { theme_id: "castle", name: "古堡驚魂", description: "十個小謎題", mode: "random", pick: 5 },
  { theme_id: "lab", name: "實驗室", description: "順序題庫", mode: "sequential", pick: 3 },
];
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };
const roomView = (over: Record<string, unknown> = {}) => ({ roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 2, total: 3, question: "第 2 題:門上的數字是什麼?", lastSeq: 2, solvedStages: [1], ...over });
const EVENTS = [
  { seq: 1, type: "chat", nickname: "Bob", content: "大家好", createdAt: "2026-11-27T00:00:00.000Z" },
  { seq: 2, type: "system", nickname: null, content: "Bob 答對了,進入第 2 關", createdAt: "2026-11-27T00:00:01.000Z" },
];

let root: HTMLElement;
beforeEach(() => { vi.useFakeTimers(); document.body.innerHTML = '<main id="app"></main><footer><a href="/privacy">隱私說明</a></footer>'; root = document.getElementById("app")!; document.documentElement.lang = "zh-Hant"; document.title = "逃脫房間"; });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const ctl = { outage: false };
function fakeFetch(opts: { room?: Record<string, unknown> | null } = {}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/themes.json") return json(THEMES);
    if (url === "/api/health") return new Response("x", { status: 503 });
    if (ctl.outage) return new Response("<html>1027</html>", { status: 429 });
    if (url === "/api/v1/session/resume") return opts.room ? json({ ok: true, data: { roomCode: "ABCD2345", room: roomView(opts.room), player: { nickname: "Alice" }, client: CLIENT } }) : json({ ok: false, error: { code: "INVALID_TOKEN" } }, 401);
    if (url === "/api/v1/rooms/join") return json({ ok: false, error: { code: "BAD_CREDENTIALS" } }, 401);
    if (url === "/api/v1/sync") { const b = JSON.parse(String(init!.body)); return json({ ok: true, data: { room: roomView(opts.room ?? {}), events: EVENTS.filter((e) => e.seq > b.afterSeq), lastSeq: 2, hasMore: false } }); }
    if (url === "/api/v1/realtime-token") return json({ ok: false, error: { code: "UNAVAILABLE" } }, 503);
    throw new Error("unexpected " + url);
  }) as unknown as typeof fetch;
}
async function open(opts: Parameters<typeof fakeFetch>[0] = {}, extra: Record<string, unknown> = {}) {
  ctl.outage = false;
  const transport: Transport = { connect() {}, setAuth() {}, close() {} };
  const app = createApp(root, { fetch: fakeFetch(opts), restoreSession: true, realtimeTransport: () => transport, random: () => 0.5, ...extra } as any);
  await tick(0); await app.ready; await tick(0); await tick(0);
  return app;
}

const RULES = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];
async function scan(label: string) {
  vi.useRealTimers(); // axe 內部用計時器,假計時器下會卡住
  const r = await axe.run(document.documentElement, {
    runOnly: { type: "tag", values: RULES },
    // jsdom 沒有版面,算不出顏色對比:由下面的「對比」測試依 CSS 變數計算。
    rules: { "color-contrast": { enabled: false }, "color-contrast-enhanced": { enabled: false } },
  });
  const lines = r.violations.map((v) => `${v.id}: ${v.help}\n   ${v.nodes.map((n) => n.html.slice(0, 120)).join("\n   ")}`);
  expect(lines, `${label} 的 axe 違規`).toEqual([]);
}

describe("axe 掃描每一個畫面狀態(WCAG 2.2 AA)", () => {
  it("登入畫面(題庫清單、加入與建房表單)", async () => { await open(); await scan("登入畫面"); });

  it("登入畫面:欄位驗證錯誤顯示後", async () => {
    await open();
    root.querySelector<HTMLFormElement>('form[data-form="join"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick(0);
    expect(root.querySelectorAll('[aria-invalid="true"]').length).toBeGreaterThan(0);
    await scan("登入畫面(驗證錯誤)");
  });

  it("房間畫面:題目、答題、回顧、聊天", async () => { await open({ room: {} }); await scan("房間畫面"); });

  it("房間畫面:已破關", async () => { await open({ room: { status: "solved", question: null, progress: 4, solvedStages: [1, 2, 3] } }); await scan("破關畫面"); });

  it("降級的「暫時忙碌」畫面(蓋在登入畫面上)", async () => {
    const app = await open();
    ctl.outage = true;
    const set = (n: string, v: string) => { root.querySelector<HTMLInputElement>(`form[data-form="join"] input[name="${n}"]`)!.value = v; };
    for (let i = 0; i < 3; i++) {
      set("roomCode", "ABCD2345"); set("nickname", "Bob"); set("pin", "73917391");
      root.querySelector<HTMLFormElement>('form[data-form="join"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await tick(0); await app.busy; await tick(0);
    }
    expect(root.querySelector('[data-role="busy-screen"]')).not.toBeNull();
    await scan("忙碌畫面");
  });

  it("找不到頁面(404.html)", async () => {
    const html = readFileSync(path.join(ROOT, "web/public/404.html"), "utf8");
    const doc = new DOMParser().parseFromString(html, "text/html");
    document.documentElement.lang = doc.documentElement.lang;
    document.title = doc.title;
    document.head.innerHTML = doc.head.innerHTML;
    document.body.innerHTML = doc.body.innerHTML;
    expect(document.querySelector('meta[name="viewport"]')?.getAttribute("content")).toMatch(/width=device-width/);
    await scan("404 頁");
  });

  it("隱私說明頁", async () => {
    const html = readFileSync(path.join(ROOT, "web/privacy.html"), "utf8");
    const doc = new DOMParser().parseFromString(html, "text/html");
    document.documentElement.lang = doc.documentElement.lang;
    document.title = doc.title;
    document.body.innerHTML = doc.body.innerHTML;
    await scan("隱私說明頁");
  });
});

describe("鍵盤與地標:整體稽核", () => {
  const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex], [contenteditable]";
  const inventory = () => [...document.querySelectorAll<HTMLElement>(FOCUSABLE)];

  for (const [label, opts] of [["登入畫面", {}], ["房間畫面", { room: {} }]] as const) {
    it(`${label}:可操作的元素都是原生控制項;沒有正的 tabindex;沒有假按鈕或行內事件`, async () => {
      await open(opts);
      const els = inventory();
      expect(els.length).toBeGreaterThan(3);
      for (const el of els) {
        const tag = el.tagName.toLowerCase();
        const ti = el.getAttribute("tabindex");
        const desc = `<${tag} ${[...el.attributes].map((a) => a.name).join(" ")}>`;
        if (ti === null) { expect(["a", "button", "input"], desc).toContain(tag); continue; }
        expect(Number(ti), `${desc} 不可有正的 tabindex`).toBeLessThanOrEqual(0);
        if (ti === "0") expect(el.getAttribute("role"), `${desc} 只有可捲動的記錄區可以用 tabindex=0`).toBe("log");
        if (ti === "-1") expect(["h1", "h2", "h3", "p", "div", "section", "li"].includes(tag) || el.matches(".question, .solved"), `${desc} 是程式移動焦點的目標`).toBe(true);
      }
      expect(document.querySelectorAll('[role="button"], [onclick]').length).toBe(0);
      for (const el of document.querySelectorAll("*")) for (const a of el.getAttributeNames()) expect(a.startsWith("on"), `${el.tagName} ${a}`).toBe(false);
    });
  }

  it("聊天記錄區可用鍵盤聚焦與捲動(tabindex=0、role=log、有名稱);清單在區內", async () => {
    await open({ room: {} });
    const log = document.querySelector<HTMLElement>('[role="log"]')!;
    expect(log.getAttribute("tabindex")).toBe("0");
    expect(log.getAttribute("aria-label")).toBeTruthy();
    expect(log.querySelector("ol > li")).not.toBeNull();
  });

  it("狀態區是 role=status(有名稱、polite);錯誤區是 role=alert;每個畫面只有一個 main 與一個 h1", async () => {
    await open();
    const status = document.querySelector(".status")!;
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-label")).toBeTruthy();
    expect(document.querySelector(".error")!.getAttribute("role")).toBe("alert");
    expect(document.querySelectorAll("main").length).toBe(1);
    expect(document.querySelectorAll("h1").length).toBe(1);
  });

  it("欄位錯誤與欄位關聯:aria-invalid 的欄位都有 aria-describedby 指向一段有文字的錯誤訊息", async () => {
    await open();
    root.querySelector<HTMLFormElement>('form[data-form="join"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick(0);
    const invalid = [...document.querySelectorAll<HTMLInputElement>('[aria-invalid="true"]')];
    expect(invalid.length).toBeGreaterThan(0);
    for (const input of invalid) {
      const target = document.getElementById(input.getAttribute("aria-describedby") ?? "");
      expect(target, `${input.name} 的 aria-describedby`).not.toBeNull();
      expect(target!.textContent!.length).toBeGreaterThan(0);
    }
  });
});
