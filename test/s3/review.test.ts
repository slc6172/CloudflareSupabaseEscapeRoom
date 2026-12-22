// @vitest-environment jsdom
// 第 16 張(階段 3):前端關卡回顧面板。S3。
// AC-PROG-06(請求帶房間與關卡編號、失敗只顯示固定訊息、純文字)、AC-A11Y(鍵盤、焦點、宣告)、AC-SESS-06。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, type App } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (code: string, status = 400) => json({ ok: false, error: { code } }, status);
const room = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 3, total: 5,
  question: "第三題的題目", lastSeq: 0, solvedStages: [1, 2], ...over,
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 7 };
const ev = (seq: number, content: string, nickname = "Alice") => ({ seq, type: "chat", nickname, content, createdAt: "2026-11-15T12:00:00.000Z" });
const reviewOk = (stage: number, question: string, events: unknown[], truncated = false) => json({ ok: true, data: { stage, question, events, truncated } });

interface Harness {
  app: App;
  reviews: Array<{ body: any; init: RequestInit }>;
  syncs: number;
  onReview: (f: (body: any) => Response | Promise<Response>) => void;
  onSync: (f: (body: any) => Response | Promise<Response>) => void;
}
function start(r = room()): Harness {
  let reviewFn: (b: any) => Response | Promise<Response> = (b) => reviewOk(b.stage, `第 ${b.stage} 題`, []);
  let syncFn: (b: any) => Response | Promise<Response> = (b) => json({ ok: true, data: { room: r, events: [], lastSeq: b.afterSeq, hasMore: false } });
  const h = { reviews: [] as Harness["reviews"], syncs: 0 } as Harness;
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    await Promise.resolve();
    if (url === "/themes.json") return json([]);
    if (url === "/api/v1/sync") { h.syncs++; return syncFn(JSON.parse(String(init!.body))); }
    if (url === "/api/v1/stage-review") { const body = JSON.parse(String(init!.body)); h.reviews.push({ body, init: init! }); return reviewFn(body); }
    throw new Error("unexpected " + url);
  });
  h.app = createApp(root, { fetch: f as unknown as typeof fetch });
  h.app.showRoom(r as any, CLIENT as any);
  h.onReview = (fn) => { reviewFn = fn; };
  h.onSync = (fn) => { syncFn = fn; };
  return h;
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const stageBtns = () => [...root.querySelectorAll<HTMLButtonElement>('[data-role="review-stage"]')];
const btn = (n: number) => stageBtns().find((b) => b.textContent === MESSAGES.app.reviewStageButton(n))!;
const view = () => root.querySelector<HTMLElement>('[data-role="review-view"]');
const alertText = () => root.querySelector('[role="alert"]')!.textContent;
const status = () => root.querySelector('[data-role="review-status"]')!;
const click = (b: HTMLElement) => b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

describe("回顧面板的結構", () => {
  it("只列出已解開的關卡(solvedStages),每個都是按鈕(鍵盤可操作);沒有目前進行中或未解的關卡", async () => {
    start();
    await flush();
    expect(stageBtns().map((b) => b.textContent)).toEqual([MESSAGES.app.reviewStageButton(1), MESSAGES.app.reviewStageButton(2)]);
    for (const b of stageBtns()) { expect(b.tagName).toBe("BUTTON"); expect(b.getAttribute("type")).toBe("button"); }
    expect(root.querySelector('[data-role="review"] h2')!.textContent).toBe(MESSAGES.app.reviewHeading);
  });
  it("還沒有解開任何關卡:沒有回顧按鈕(也沒有空的回顧區塊)", async () => {
    start(room({ progress: 1, solvedStages: [] }));
    await flush();
    expect(stageBtns().length).toBe(0);
    expect(root.querySelector('[data-role="review"]')).toBeNull();
  });
  it("伺服端沒有提供 solvedStages 時不顯示回顧", async () => {
    const r: any = room(); delete r.solvedStages;
    start(r);
    await flush();
    expect(stageBtns().length).toBe(0);
  });
  it("已破關:全部關卡都可以回顧", async () => {
    start(room({ status: "solved", progress: 4, total: 3, question: null, solvedStages: [1, 2, 3] }));
    await flush();
    expect(stageBtns().length).toBe(3);
  });
});

describe("開啟回顧(AC-PROG-06)", () => {
  it("請求只帶房間代碼與關卡編號(沒有 token);顯示題目與當時的聊天;焦點移到回顧標題;宣告已載入", async () => {
    const h = start();
    h.onReview((b) => reviewOk(b.stage, "第一題:二加二再乘以十", [ev(1, "我覺得是 40"), ev(2, "對,乘法先", "Bob")]));
    await flush();
    click(btn(1)); await flush();
    expect(h.reviews.length).toBe(1);
    expect(h.reviews[0].body).toEqual({ roomCode: "ABCD2345", stage: 1 });
    expect(JSON.stringify(h.reviews[0].init.headers ?? {}).toLowerCase()).not.toMatch(/authorization|token|cookie/);
    expect(view()).toBeTruthy();
    expect(view()!.textContent).toContain("第一題:二加二再乘以十");
    expect([...view()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Alice: 我覺得是 40", "Bob: 對,乘法先"]);
    const heading = view()!.querySelector<HTMLElement>("h3")!;
    expect(heading.textContent).toBe(MESSAGES.app.reviewTitle(1));
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(heading);
    expect(status().getAttribute("role")).toBe("status");
    expect(status().textContent).toBe(MESSAGES.app.reviewLoaded(1));
    expect(view()!.getAttribute("role")).toBe("region");
    expect(view()!.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(btn(1).getAttribute("aria-expanded")).toBe("true");
    expect(btn(2).getAttribute("aria-expanded")).not.toBe("true");
  });
  it("這一關沒有聊天:顯示固定的說明;訊息被截斷:顯示固定的提示", async () => {
    const h = start();
    h.onReview((b) => reviewOk(b.stage, "題", b.stage === 1 ? [] : [ev(1, "x")], b.stage === 2));
    await flush();
    click(btn(1)); await flush();
    expect(view()!.textContent).toContain(MESSAGES.app.reviewNoChat);
    click(btn(2)); await flush();
    expect(view()!.textContent).toContain(MESSAGES.app.reviewTruncated);
    expect(view()!.textContent).not.toContain(MESSAGES.app.reviewNoChat);
  });
  it("題目、訊息與暱稱一律是純文字(含標記字元也不產生元素)", async () => {
    const h = start();
    h.onReview((b) => reviewOk(b.stage, '<img src=x onerror="window.__r=1">題目', [ev(1, '<script>alert(1)</script>', "<b>壞人</b>")]));
    await flush();
    click(btn(1)); await flush();
    expect(view()!.querySelector("img, script, b")).toBeNull();
    expect(view()!.textContent).toContain('<img src=x onerror="window.__r=1">');
    expect(view()!.textContent).toContain("<script>alert(1)</script>");
    expect(view()!.textContent).toContain("<b>壞人</b>");
    expect((window as any).__r).toBeUndefined();
  });
  it("開另一關時取代目前的回顧(只有一個回顧區塊)", async () => {
    const h = start();
    await flush();
    click(btn(1)); await flush();
    click(btn(2)); await flush();
    expect(root.querySelectorAll('[data-role="review-view"]').length).toBe(1);
    expect(view()!.querySelector("h3")!.textContent).toBe(MESSAGES.app.reviewTitle(2));
    expect(btn(2).getAttribute("aria-expanded")).toBe("true");
    expect(btn(1).getAttribute("aria-expanded")).not.toBe("true");
    void h;
  });
  it("關閉回顧:區塊移除,焦點回到原本開啟它的按鈕", async () => {
    start();
    await flush();
    click(btn(2)); await flush();
    click(view()!.querySelector<HTMLButtonElement>('[data-role="review-close"]')!);
    expect(view()).toBeNull();
    expect(document.activeElement).toBe(btn(2));
    expect(btn(2).getAttribute("aria-expanded")).not.toBe("true");
  });
});

describe("處理中與失敗", () => {
  it("處理中重複點擊只送一次;完成後可以再開", async () => {
    const h = start();
    let release!: (r: Response) => void;
    h.onReview(() => new Promise<Response>((r) => { release = r; }));
    await flush();
    click(btn(1)); click(btn(1)); click(btn(2));
    await flush();
    expect(h.reviews.length).toBe(1);
    release(reviewOk(1, "題", []));
    await flush();
    h.onReview((b) => reviewOk(b.stage, "題", []));
    click(btn(2)); await flush();
    expect(h.reviews.length).toBe(2);
  });
  it.each(["INVALID_INPUT", "UNAVAILABLE", "INTERNAL"] as const)("%s → 只顯示固定訊息(不顯示伺服端文字);已開啟的回顧維持不變;可以再試", async (code) => {
    const h = start();
    await flush();
    click(btn(1)); await flush();
    h.onReview(() => json({ ok: false, error: { code, message: "SECRET-DETAIL" } }, 400));
    click(btn(2)); await flush();
    expect(alertText()).toBe(MESSAGES.errors[code]);
    expect(root.textContent).not.toContain("SECRET-DETAIL");
    expect(view()!.querySelector("h3")!.textContent).toBe(MESSAGES.app.reviewTitle(1));
    h.onReview((b) => reviewOk(b.stage, "題", []));
    click(btn(2)); await flush();
    expect(view()!.querySelector("h3")!.textContent).toBe(MESSAGES.app.reviewTitle(2));
    expect(alertText()).toBe("");
  });
  it("網路錯誤 → 固定訊息", async () => {
    const h = start();
    h.onReview(() => { throw new TypeError("network"); });
    await flush();
    click(btn(1)); await flush();
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    expect(view()).toBeNull();
  });
  it("INVALID_TOKEN → 回登入畫面並顯示固定訊息,停止同步", async () => {
    const h = start();
    h.onReview(() => fail("INVALID_TOKEN", 401));
    await flush();
    click(btn(1)); await flush();
    expect(h.app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    const before = h.syncs;
    await tick(7000 * 3);
    expect(h.syncs).toBe(before);
  });
  it("離開房間後才回來的回顧回應被忽略", async () => {
    const h = start();
    let release!: (r: Response) => void;
    h.onReview(() => new Promise<Response>((r) => { release = r; }));
    await flush();
    click(btn(1)); await flush();
    h.app.goTo("login");
    release(reviewOk(1, "不該出現的題目", [ev(1, "不該出現的話")]));
    await flush();
    expect(root.textContent).not.toContain("不該出現");
  });
});

describe("新解開的關卡(自己答對或別人答對)", () => {
  const solvedRoom = (stages: number[]) => room({ progress: stages.length + 1, solvedStages: stages, lastSeq: stages.length });
  it("別人答對後,新的關卡按鈕出現;既有按鈕沒有被重建,焦點留在原按鈕", async () => {
    const h = start();
    let n = 0;
    h.onSync((b) => json({ ok: true, data: { room: ++n === 1 ? room() : solvedRoom([1, 2, 3]), events: [], lastSeq: b.afterSeq, hasMore: false } }));
    await flush();
    const first = btn(1);
    first.focus();
    await tick(7000);
    expect(stageBtns().map((b) => b.textContent)).toEqual([1, 2, 3].map(MESSAGES.app.reviewStageButton));
    expect(btn(1)).toBe(first);
    expect(document.activeElement).toBe(first);
  });
  it("第一次有已解關卡時才出現回顧區塊", async () => {
    const h = start(room({ progress: 1, solvedStages: [] }));
    let n = 0;
    h.onSync((b) => json({ ok: true, data: { room: ++n === 1 ? room({ progress: 1, solvedStages: [] }) : solvedRoom([1]), events: [], lastSeq: b.afterSeq, hasMore: false } }));
    await flush();
    expect(root.querySelector('[data-role="review"]')).toBeNull();
    await tick(7000);
    expect(stageBtns().length).toBe(1);
  });
  it("已開啟的回顧在新關卡出現時不會被關掉", async () => {
    const h = start();
    let n = 0;
    h.onSync((b) => json({ ok: true, data: { room: ++n === 1 ? room() : solvedRoom([1, 2, 3]), events: [], lastSeq: b.afterSeq, hasMore: false } }));
    await flush();
    click(btn(1)); await flush();
    await tick(7000);
    expect(view()!.querySelector("h3")!.textContent).toBe(MESSAGES.app.reviewTitle(1));
    expect(stageBtns().length).toBe(3);
  });
});
