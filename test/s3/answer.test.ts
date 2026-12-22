// @vitest-environment jsdom
// 第 15 張(階段 3):前端答題、換關與破關。S3。
// AC-ANS(前端)、AC-A11Y(焦點與狀態宣告)、AC-SEC-04(純文字)、AC-SESS-06(INVALID_TOKEN)。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, type App } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import { FIELD_MESSAGES } from "../../shared/validation";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (code: string, status = 400) => json({ ok: false, error: { code } }, status);
const room = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 3,
  question: "第一題:二加二,再乘以十?", lastSeq: 0, ...over,
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 7 };
const ev = (seq: number, content: string, type: "chat" | "system" = "system") => ({ seq, type, nickname: type === "system" ? null : "Alice", content, createdAt: "2026-11-15T12:00:00.000Z" });
const syncOk = (events: unknown[], lastSeq: number, r: unknown = room(), hasMore = false) => json({ ok: true, data: { room: r, events, lastSeq, hasMore } });
const answerOk = (result: "correct" | "wrong" | "stale", r: unknown, event?: unknown, lastSeq = 0) =>
  json({ ok: true, data: { result, room: r, ...(event ? { event } : {}), lastSeq } });

interface Harness {
  app: App;
  syncs: Array<{ body: any }>;
  answers: Array<{ body: any; init: RequestInit }>;
  onSync: (f: (body: any) => Response | Promise<Response>) => void;
  onAnswer: (f: (body: any) => Response | Promise<Response>) => void;
}
function start(r = room()): Harness {
  // 伺服端目前的房間:答題回應帶新房間時同步更新(真實伺服端的同步也會回目前的房間)
  let serverRoom: unknown = r;
  let syncFn: (b: any) => Response | Promise<Response> = (b) => syncOk([], b.afterSeq, serverRoom);
  let answerFn: (b: any) => Response | Promise<Response> = () => fail("INTERNAL", 500);
  const syncs: Harness["syncs"] = []; const answers: Harness["answers"] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    await Promise.resolve(); // 讓測試在 start() 之後同步設定的回應先生效
    if (url === "/themes.json") return json([]);
    if (url === "/api/v1/sync") { const body = JSON.parse(String(init!.body)); syncs.push({ body }); return syncFn(body); }
    if (url === "/api/v1/answer") {
      const body = JSON.parse(String(init!.body)); answers.push({ body, init: init! });
      const res = await answerFn(body);
      try { const j = await res.clone().json(); if (j?.data?.room) serverRoom = j.data.room; } catch { /* 錯誤回應沒有房間 */ }
      return res;
    }
    throw new Error("unexpected " + url);
  });
  const app = createApp(root, { fetch: f as unknown as typeof fetch });
  app.showRoom(r as any, CLIENT as any);
  return { app, syncs, answers, onSync: (fn) => { syncFn = fn; }, onAnswer: (fn) => { answerFn = fn; } };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const form = () => root.querySelector<HTMLFormElement>('form[data-form="answer"]');
const input = () => root.querySelector<HTMLInputElement>('form[data-form="answer"] input[name="answer"]')!;
const btn = () => root.querySelector<HTMLButtonElement>('form[data-form="answer"] button[type="submit"]')!;
const status = () => root.querySelector('[data-role="answer-status"]')!;
const type = (v: string) => { input().value = v; input().dispatchEvent(new Event("input", { bubbles: true })); };
const submit = () => form()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const alertText = () => root.querySelector('[role="alert"]')!.textContent;
const log = () => [...root.querySelectorAll('[role="log"] li')].map((li) => li.textContent);

describe("答題表單的結構", () => {
  it("進行中的房間有答題表單:答案輸入(有標籤、maxlength)、送出按鈕、狀態區(role=status)", async () => {
    start();
    await flush();
    expect(form()).toBeTruthy();
    expect(root.querySelector(`label[for="${input().id}"]`)!.textContent).toBe(MESSAGES.app.answerInputLabel);
    expect(input().maxLength).toBe(200);
    expect(btn().textContent).toBe(MESSAGES.app.answerSubmitButton);
    expect(status().getAttribute("role")).toBe("status");
    expect(form()!.getAttribute("aria-labelledby")).toBeTruthy();
  });
  it("已破關的房間沒有答題表單", async () => {
    start(room({ status: "solved", progress: 4, question: null }));
    await flush();
    expect(form()).toBeNull();
    expect(root.querySelector(".solved")!.textContent).toBe(MESSAGES.app.solvedMessage);
  });
});

describe("送出", () => {
  it("請求只帶房間代碼、目前進度與去空白的答案,沒有 token;處理中按鈕停用並標示忙碌;重複送出只送一次", async () => {
    const h = start();
    let release!: (r: Response) => void;
    h.onAnswer(() => new Promise<Response>((r) => { release = r; }));
    await flush();
    type("  40  ");
    submit(); submit(); submit();
    await flush();
    expect(h.answers.length).toBe(1);
    expect(h.answers[0].body).toEqual({ roomCode: "ABCD2345", progress: 1, answer: "40" });
    expect(JSON.stringify(h.answers[0].init.headers ?? {}).toLowerCase()).not.toMatch(/authorization|token|cookie/);
    expect(btn().disabled).toBe(true);
    expect(btn().getAttribute("aria-busy")).toBe("true");
    release(answerOk("wrong", room()));
    await flush();
    expect(btn().disabled).toBe(false);
    expect(btn().getAttribute("aria-busy")).toBeNull();
  });
  it("空白或純空白:不發請求,顯示固定的驗證訊息並把焦點放回輸入框", async () => {
    const h = start();
    await flush();
    for (const v of ["", "   ", "\n\t"]) { type(v); submit(); }
    await flush();
    expect(h.answers.length).toBe(0);
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(root.querySelector(`#${input().getAttribute("aria-describedby")}`)!.textContent).toBe(FIELD_MESSAGES.answerRule(200));
    expect(document.activeElement).toBe(input());
  });
  it("修正後再送出,驗證訊息消失", async () => {
    const h = start();
    h.onAnswer(() => answerOk("wrong", room()));
    await flush();
    type(""); submit();
    expect(input().getAttribute("aria-invalid")).toBe("true");
    type("40"); submit(); await flush();
    expect(input().getAttribute("aria-invalid")).toBeNull();
  });
  it("目前進度來自最新的房間狀態:同步把房間推進到第 2 關後,提交帶 progress 2", async () => {
    const h = start();
    let n = 0;
    h.onSync((b) => (++n === 1 ? syncOk([], 0) : syncOk([ev(1, "Bob 答對了,進入第 2 關")], 1, room({ progress: 2, question: "第二題", lastSeq: 1 }))));
    h.onAnswer(() => answerOk("wrong", room({ progress: 2, question: "第二題", lastSeq: 1 })));
    await flush(); await tick(7000);
    type("x"); submit(); await flush();
    expect(h.answers[0].body.progress).toBe(2);
  });
});

describe("答對、換關與破關", () => {
  const next = room({ progress: 2, question: "第二題:找出密碼", lastSeq: 1 });
  it("顯示新一關(進度與題目);公告進入聊天記錄;輸入清空;狀態區宣告;焦點移到新題目", async () => {
    const h = start();
    h.onAnswer(() => answerOk("correct", next, ev(1, "Alice 答對了,進入第 2 關"), 1));
    await flush();
    type("40"); submit(); await flush();
    expect(root.querySelector(".progress")!.textContent).toBe(MESSAGES.app.progress(2, 3));
    expect(root.querySelector(".question")!.textContent).toBe("第二題:找出密碼");
    expect(root.textContent).not.toContain("第一題");
    expect(log()).toEqual(["Alice 答對了,進入第 2 關"]);
    expect(input().value).toBe("");
    expect(status().textContent).toBe(MESSAGES.app.answerCorrect);
    expect(document.activeElement).toBe(root.querySelector(".question"));
    expect(root.querySelector(".question")!.getAttribute("tabindex")).toBe("-1");
  });
  it("公告序號正好接在最後序號之後:不再多發同步;有缺口:立即同步補齊", async () => {
    const h = start();
    h.onSync(() => syncOk([], 0));
    h.onAnswer(() => answerOk("correct", next, ev(1, "公告"), 1));
    await flush();
    type("a"); submit(); await flush();
    expect(h.syncs.length).toBe(1);
    // 有缺口:別人的聊天佔了序號 2、3,我的公告是 4
    const h2 = (() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; return start(); })();
    let n2 = 0;
    h2.onSync(() => (++n2 === 1 ? syncOk([], 0) : syncOk([ev(2, "別人", "chat"), ev(3, "別人二", "chat"), ev(4, "公告")], 4, room({ progress: 2, question: "第二題", lastSeq: 4 }))));
    h2.onAnswer(() => answerOk("correct", room({ progress: 2, question: "第二題", lastSeq: 4 }), ev(4, "公告"), 4));
    await flush();
    type("a"); submit(); await flush();
    expect(h2.syncs.map((s) => s.body.afterSeq)).toEqual([0, 0]);
    expect(log()).toEqual(["Alice: 別人", "Alice: 別人二", "公告"]);
  });
  it("答對最後一題:顯示破關、移除答題表單、焦點移到破關訊息(不會掉到頁面最上方)", async () => {
    const h = start(room({ progress: 3, question: "最後一題" }));
    const solved = room({ status: "solved", progress: 4, question: null, lastSeq: 5 });
    h.onAnswer(() => answerOk("correct", solved, ev(5, "Alice 答對了,全部關卡完成!"), 5));
    await flush();
    type("kiwi"); submit(); await flush();
    expect(form()).toBeNull();
    expect(root.querySelector(".solved")!.textContent).toBe(MESSAGES.app.solvedMessage);
    expect(root.querySelector(".question")).toBeNull();
    expect(document.activeElement).toBe(root.querySelector(".solved"));
    expect(log()).toEqual(["Alice 答對了,全部關卡完成!"]);
  });
  it("公告之後同步回來的同一則不重複顯示", async () => {
    const h = start();
    h.onSync((b) => (b.afterSeq === 0 ? syncOk([], 0) : syncOk([ev(1, "Alice 答對了,進入第 2 關")], 1, next)));
    h.onAnswer(() => answerOk("correct", next, ev(1, "Alice 答對了,進入第 2 關"), 1));
    await flush();
    type("a"); submit(); await flush(); await tick(7000);
    expect(log()).toEqual(["Alice 答對了,進入第 2 關"]);
  });
  it("題目內容一律是純文字", async () => {
    const h = start();
    h.onAnswer(() => answerOk("correct", room({ progress: 2, question: '<img src=x onerror="window.__p=1">下一題', lastSeq: 1 }), ev(1, "x"), 1));
    await flush();
    type("a"); submit(); await flush();
    expect(root.querySelector(".question img")).toBeNull();
    expect(root.querySelector(".question")!.textContent).toContain("<img");
    expect((window as any).__p).toBeUndefined();
  });
});

describe("答錯", () => {
  it("顯示固定訊息(不回顯答案)、保留輸入並選取、焦點在輸入框;房間不變;可以再送(忙碌狀態釋放)", async () => {
    const h = start();
    let n = 0;
    h.onAnswer(() => (++n === 1 ? answerOk("wrong", room()) : answerOk("wrong", room())));
    await flush();
    type("秘密猜測"); submit(); await flush();
    expect(status().textContent).toBe(MESSAGES.app.answerWrong);
    expect(root.textContent).not.toContain("秘密猜測");
    expect(input().value).toBe("秘密猜測");
    expect(document.activeElement).toBe(input());
    expect(root.querySelector(".question")!.textContent).toBe("第一題:二加二,再乘以十?");
    submit(); await flush();
    expect(h.answers.length).toBe(2);
  });
});

describe("過期(有人先答對了)", () => {
  it("重畫伺服端回的目前房間、固定訊息、清空輸入,焦點留在輸入框;沒有任何公告被加進聊天(公告由同步取得)", async () => {
    const h = start();
    h.onAnswer(() => answerOk("stale", room({ progress: 2, question: "第二題", lastSeq: 1 })));
    await flush();
    type("舊答案"); submit(); await flush();
    expect(root.querySelector(".progress")!.textContent).toBe(MESSAGES.app.progress(2, 3));
    expect(root.querySelector(".question")!.textContent).toBe("第二題");
    expect(status().textContent).toBe(MESSAGES.app.answerStale);
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(log()).toEqual([]);
  });
  it("過期而且房間已破關:顯示破關、移除表單、焦點移到破關訊息", async () => {
    const h = start(room({ progress: 3 }));
    h.onAnswer(() => answerOk("stale", room({ status: "solved", progress: 4, question: null, lastSeq: 9 })));
    await flush();
    type("x"); submit(); await flush();
    expect(form()).toBeNull();
    expect(document.activeElement).toBe(root.querySelector(".solved"));
  });
});

describe("錯誤", () => {
  it.each(["RATE_LIMITED", "INVALID_INPUT", "UNAVAILABLE", "INTERNAL"] as const)("%s → 固定訊息、保留輸入", async (code) => {
    const h = start();
    h.onAnswer(() => fail(code));
    await flush(); type("猜"); submit(); await flush();
    expect(alertText()).toBe(MESSAGES.errors[code]);
    expect(input().value).toBe("猜");
    expect(btn().disabled).toBe(false);
  });
  it("伺服端附帶的任何文字都不顯示", async () => {
    const h = start();
    h.onAnswer(() => json({ ok: false, error: { code: "RATE_LIMITED", message: "SECRET-DETAIL" } }, 429));
    await flush(); type("猜"); submit(); await flush();
    expect(root.textContent).not.toContain("SECRET-DETAIL");
  });
  it("網路錯誤 → 固定訊息、保留輸入", async () => {
    const h = start();
    h.onAnswer(() => { throw new TypeError("network"); });
    await flush(); type("猜"); submit(); await flush();
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    expect(input().value).toBe("猜");
  });
  it("INVALID_TOKEN → 回登入畫面並顯示固定訊息,停止同步", async () => {
    const h = start();
    h.onAnswer(() => fail("INVALID_TOKEN", 401));
    await flush(); type("猜"); submit(); await flush();
    expect(h.app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    const before = h.syncs.length;
    await tick(7000 * 3);
    expect(h.syncs.length).toBe(before);
  });
  it("離開房間後才回來的答題回應被忽略(不會畫在登入畫面或下一個房間)", async () => {
    const h = start();
    let release!: (r: Response) => void;
    h.onAnswer(() => new Promise<Response>((r) => { release = r; }));
    await flush(); type("猜"); submit(); await flush();
    h.app.goTo("login");
    release(answerOk("correct", room({ progress: 2, question: "不該出現", lastSeq: 1 }), ev(1, "不該出現")));
    await flush();
    expect(root.textContent).not.toContain("不該出現");
    expect(h.app.screen()).toBe("login");
  });
});

describe("別人換關或破關(由同步得知)", () => {
  it("房間畫面更新、答案輸入與狀態清除,但焦點留在輸入框(不搶走、不遺失)", async () => {
    const h = start();
    let n = 0;
    h.onSync(() => (++n === 1 ? syncOk([], 0) : syncOk([ev(1, "Bob 答對了,進入第 2 關")], 1, room({ progress: 2, question: "第二題", lastSeq: 1 }))));
    await flush();
    input().focus(); type("還在打字的舊答案");
    await tick(7000);
    expect(root.querySelector(".question")!.textContent).toBe("第二題");
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(log()).toEqual(["Bob 答對了,進入第 2 關"]);
  });
  it("別人破關:表單移除;焦點原本在表單內時移到破關訊息", async () => {
    const h = start(room({ progress: 3 }));
    let n = 0;
    h.onSync(() => (++n === 1 ? syncOk([], 0) : syncOk([ev(2, "Bob 答對了,全部關卡完成!")], 2, room({ status: "solved", progress: 4, question: null, lastSeq: 2 }))));
    await flush();
    input().focus();
    await tick(7000);
    expect(form()).toBeNull();
    expect(document.activeElement).toBe(root.querySelector(".solved"));
  });
  it("房間狀態沒有變時不重畫(正在輸入的答案不會被清掉)", async () => {
    const h = start();
    await flush();
    type("打到一半");
    await tick(7000 * 3);
    expect(input().value).toBe("打到一半");
    expect(h.syncs.length).toBeGreaterThan(1);
  });
});

describe("變異檢查補強(階段 3)", () => {
  it("答錯後輸入的文字被選取(方便直接改寫再送)", async () => {
    const h = start();
    h.onAnswer(() => answerOk("wrong", room()));
    await flush();
    type("猜錯了"); submit(); await flush();
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe(3);
  });
  it("過期之後立即同步一次,取回別人答對的公告", async () => {
    const h = start();
    const next = room({ progress: 2, question: "第二題", lastSeq: 1 });
    h.onAnswer(() => answerOk("stale", next));
    await flush();
    const before = h.syncs.length;
    h.onSync(() => syncOk([ev(1, "Bob 答對了,進入第 2 關")], 1, next));
    type("舊"); submit(); await flush();
    expect(h.syncs.length).toBe(before + 1);
    expect(log()).toEqual(["Bob 答對了,進入第 2 關"]);
  });
  it("別人破關時,焦點如果不在答題表單內(例如在聊天輸入框)不會被搶走", async () => {
    const h = start(room({ progress: 3 }));
    let n = 0;
    h.onSync(() => (++n === 1 ? syncOk([], 0) : syncOk([ev(1, "Bob 答對了,全部關卡完成!")], 1, room({ status: "solved", progress: 4, question: null, lastSeq: 1 }))));
    await flush();
    const chatInput = root.querySelector<HTMLInputElement>('form[data-form="chat"] input[name="message"]')!;
    chatInput.focus();
    await tick(7000);
    expect(form()).toBeNull();
    expect(document.activeElement).toBe(chatInput);
  });
  it("別人換關時,上一關留下的狀態訊息(例如「答案不對」)也一併清除", async () => {
    const h = start();
    h.onAnswer(() => answerOk("wrong", room()));
    await flush();
    type("錯"); submit(); await flush();
    expect(status().textContent).toBe(MESSAGES.app.answerWrong);
    h.onSync(() => syncOk([ev(1, "Bob 答對了,進入第 2 關")], 1, room({ progress: 2, question: "第二題", lastSeq: 1 })));
    await tick(7000);
    expect(status().textContent).toBe("");
  });
  it("下一次送出失敗時,先前的結果狀態(例如「答案不對」)不會殘留", async () => {
    const h = start();
    let n = 0;
    h.onAnswer(() => (++n === 1 ? answerOk("wrong", room()) : fail("RATE_LIMITED", 429)));
    await flush();
    type("錯"); submit(); await flush();
    expect(status().textContent).toBe(MESSAGES.app.answerWrong);
    submit(); await flush();
    expect(status().textContent).toBe("");
    expect(alertText()).toBe(MESSAGES.errors.RATE_LIMITED);
  });
});
