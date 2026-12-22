// @vitest-environment jsdom
// 第 14 張(階段 3):前端聊天與備援輪詢。S3。
// AC-SESS-06、AC-CHAT-08、09、AC-SYNC-05~07、09(輪詢部分)、AC-SEC-04、AC-A11Y(aria-live)。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, type App } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";

let root: HTMLElement;
let hiddenFlag = false;
beforeEach(() => {
  document.body.innerHTML = '<main id="app"></main>';
  root = document.getElementById("app")!;
  hiddenFlag = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hiddenFlag });
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); delete (document as any).hidden; });
const setHidden = (v: boolean) => { hiddenFlag = v; document.dispatchEvent(new Event("visibilitychange")); };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (code: string, status = 400) => json({ ok: false, error: { code } }, status);
const room = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 5,
  question: "保險箱鎖上刻著:二加二,再乘以十。密碼是?", lastSeq: 0, ...over,
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 7 };
const ev = (seq: number, content = `m${seq}`, nickname: string | null = "Alice", type: "chat" | "system" = "chat") =>
  ({ seq, type, nickname: type === "system" ? null : nickname, content, createdAt: "2026-11-15T12:00:00.000Z" });
const syncOk = (events: unknown[], lastSeq: number, hasMore = false, r: unknown = room()) => json({ ok: true, data: { room: r, events, lastSeq, hasMore } });

interface Harness {
  app: App;
  syncs: Array<{ body: any; init: RequestInit }>;
  chats: Array<{ body: any }>;
  onSync: (f: (body: any) => Response | Promise<Response>) => void;
  onChat: (f: (body: any) => Response | Promise<Response>) => void;
}
function start(client: Record<string, unknown> | undefined = CLIENT, r = room()): Harness {
  let syncFn: (b: any) => Response | Promise<Response> = (b) => syncOk([], b.afterSeq);
  let chatFn: (b: any) => Response | Promise<Response> = () => fail("INTERNAL", 500);
  const syncs: Harness["syncs"] = []; const chats: Harness["chats"] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/themes.json") return json([]);
    await Promise.resolve(); // 讓測試在 start() 之後同步設定的回應(onSync/onChat)能先生效
    if (url === "/api/v1/sync") { const body = JSON.parse(String(init!.body)); syncs.push({ body, init: init! }); return syncFn(body); }
    if (url === "/api/v1/chat") { const body = JSON.parse(String(init!.body)); chats.push({ body }); return chatFn(body); }
    throw new Error("unexpected " + url);
  });
  const app = createApp(root, { fetch: f as unknown as typeof fetch });
  app.showRoom(r as any, client as any);
  return { app, syncs, chats, onSync: (fn) => { syncFn = fn; }, onChat: (fn) => { chatFn = fn; } };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const log = () => root.querySelector<HTMLElement>('[role="log"]')!;
const items = () => [...log().querySelectorAll("li")].map((li) => li.textContent);
const seqs = () => [...log().querySelectorAll("li")].map((li) => Number(li.getAttribute("data-seq")));
const input = () => root.querySelector<HTMLInputElement>('form[data-form="chat"] input[name="message"]')!;
const sendBtn = () => root.querySelector<HTMLButtonElement>('form[data-form="chat"] button[type="submit"]')!;
const form = () => root.querySelector<HTMLFormElement>('form[data-form="chat"]')!;
const type = (v: string) => { input().value = v; input().dispatchEvent(new Event("input", { bubbles: true })); };
const submit = () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const alertText = () => root.querySelector('[role="alert"]')!.textContent;

describe("房間畫面的聊天區", () => {
  it("有標題、訊息記錄(role=log)、輸入框(有標籤與 maxlength = 伺服端設定)與送出按鈕", async () => {
    start();
    await flush();
    expect(root.querySelector("#chat-heading, [aria-labelledby]")).toBeTruthy();
    expect(log()).toBeTruthy();
    expect(input().maxLength).toBe(500);
    expect(root.querySelector(`label[for="${input().id}"]`)!.textContent).toBe(MESSAGES.app.chatInputLabel);
    expect(sendBtn().textContent).toBe(MESSAGES.app.chatSendButton);
  });
  it("輸入框長度上限來自伺服端的用戶端設定(不硬編碼)", async () => {
    start({ ...CLIENT, messageMax: 321 });
    await flush();
    expect(input().maxLength).toBe(321);
  });
  it("新訊息以 aria-live 宣告;初次載入的歷史不逐則朗讀(載入完成後才啟用)", async () => {
    const h = start();
    h.onSync((b) => syncOk(b.afterSeq === 0 ? [ev(1), ev(2)] : [], b.afterSeq === 0 ? 2 : b.afterSeq));
    expect(log().getAttribute("aria-live")).toBeNull();
    await flush();
    expect(log().getAttribute("aria-live")).toBe("polite");
    expect(log().getAttribute("aria-relevant")).toBe("additions");
  });
});

describe("同步請求與顯示(AC-SYNC-01、06)", () => {
  it("進入房間立即同步一次:只帶房間代碼與最後序號,沒有任何 token;依序號顯示事件", async () => {
    const h = start();
    h.onSync(() => syncOk([ev(2, "二", "Bob"), ev(1, "一")], 2));
    await flush();
    expect(h.syncs.length).toBe(1);
    expect(h.syncs[0].body).toEqual({ roomCode: "ABCD2345", afterSeq: 0 });
    const headers = JSON.stringify(h.syncs[0].init.headers ?? {}).toLowerCase();
    expect(headers).not.toMatch(/authorization|token|cookie/);
    expect(seqs()).toEqual([1, 2]);
    expect(items()[0]).toContain("Alice");
    expect(items()[0]).toContain("一");
  });
  it("下一次同步帶上伺服端回報的最後序號", async () => {
    const h = start();
    h.onSync((b) => syncOk(b.afterSeq === 0 ? [ev(1), ev(2), ev(3)] : [], b.afterSeq === 0 ? 3 : b.afterSeq));
    await flush();
    await tick(7000);
    expect(h.syncs.map((s) => s.body.afterSeq)).toEqual([0, 3]);
  });
  it("客戶端序號大於房間序號時,以伺服端回報的最後序號為準(重設)", async () => {
    const h = start();
    h.onSync((b) => (b.afterSeq === 0 ? syncOk([ev(1), ev(2), ev(3)], 3) : syncOk([], 2)));
    await flush(); await tick(7000);
    await tick(7000);
    expect(h.syncs.map((s) => s.body.afterSeq)).toEqual([0, 3, 2]);
  });
  it("hasMore:收到後立即續取下一頁(不等輪詢間隔),一頁接一頁、同一時刻只有一個請求在途", async () => {
    const h = start();
    let active = 0, maxActive = 0;
    h.onSync(async (b) => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 50));
      active--;
      if (b.afterSeq === 0) return syncOk([ev(1), ev(2)], 2, true);
      if (b.afterSeq === 2) return syncOk([ev(3), ev(4)], 4, true);
      return syncOk([ev(5)], 5, false);
    });
    await tick(500);
    expect(h.syncs.map((s) => s.body.afterSeq)).toEqual([0, 2, 4]);
    expect(seqs()).toEqual([1, 2, 3, 4, 5]);
    expect(maxActive).toBe(1);
  });
  it("重複與亂序到達的事件:每個序號只顯示一次,順序依序號", async () => {
    const h = start();
    let n = 0;
    h.onSync(() => { n++; return n === 1 ? syncOk([ev(5, "五")], 5) : n === 2 ? syncOk([ev(3, "三"), ev(4, "四"), ev(5, "五")], 5) : syncOk([], 5); });
    await flush(); await tick(7000);
    expect(seqs()).toEqual([3, 4, 5]);
  });
  it("系統公告與聊天訊息分開標示", async () => {
    const h = start();
    h.onSync(() => syncOk([ev(1, "你好"), ev(2, "第 1 關已解開", null, "system")], 2));
    await flush();
    const lis = [...log().querySelectorAll("li")];
    expect(lis[0].className).toContain("chat");
    expect(lis[1].className).toContain("system");
  });
  it("房間狀態更新(進度與題目)會重新顯示", async () => {
    const h = start();
    let n = 0;
    h.onSync(() => (++n === 1 ? syncOk([], 0) : syncOk([ev(1, "公告", null, "system")], 1, false, room({ progress: 2, question: "第二關的題目", lastSeq: 1 }))));
    await flush();
    expect(root.textContent).toContain("保險箱");
    await tick(7000);
    expect(root.textContent).toContain("第二關的題目");
    expect(root.textContent).not.toContain("保險箱");
  });
});

describe("純文字顯示(AC-SEC-04)", () => {
  it("訊息內容與暱稱含標記字元時原樣顯示為文字,不產生任何元素", async () => {
    const h = start();
    h.onSync(() => syncOk([ev(1, '<img src=x onerror="window.__pwned=1"><b>粗</b>', '<script>alert(1)</script>')], 1));
    await flush();
    expect(log().querySelector("img, b, script")).toBeNull();
    expect(items()[0]).toContain('<img src=x onerror="window.__pwned=1">');
    expect(items()[0]).toContain("<script>alert(1)</script>");
    expect((window as any).__pwned).toBeUndefined();
  });
});

describe("備援輪詢(AC-SYNC-05、06、09)", () => {
  it("間隔來自伺服端設定:7 秒與 45 秒各自生效(不硬編碼)", async () => {
    for (const secs of [7, 45]) {
      document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!;
      const h = start({ ...CLIENT, fallbackPollSeconds: secs });
      await flush();
      expect(h.syncs.length).toBe(1);
      await tick(secs * 1000 - 1);
      expect(h.syncs.length).toBe(1);
      await tick(1);
      expect(h.syncs.length).toBe(2);
      await tick(secs * 1000);
      expect(h.syncs.length).toBe(3);
      h.app.goTo("login");
    }
  });
  it("沒有伺服端設定的輪詢間隔時不輪詢(只在進入房間時同步一次)", async () => {
    const { fallbackPollSeconds: _drop, ...noPoll } = CLIENT;
    const h = start(noPoll);
    await flush(); await tick(120_000);
    expect(h.syncs.length).toBe(1);
  });
  it("分頁隱藏時不發請求;回到前景立即同步一次,之後恢復輪詢", async () => {
    const h = start();
    await flush();
    setHidden(true);
    await tick(7000 * 5);
    expect(h.syncs.length).toBe(1);
    setHidden(false);
    await flush();
    expect(h.syncs.length).toBe(2);
    await tick(7000);
    expect(h.syncs.length).toBe(3);
  });
  it("隱藏的當下計時剛好到:不發請求", async () => {
    const h = start();
    await flush();
    await tick(6999);
    setHidden(true);
    await tick(10);
    expect(h.syncs.length).toBe(1);
  });
  it("任一時刻最多一個同步請求在途:請求進行中時回到前景或計時到,不會再開第二個", async () => {
    const h = start();
    let release!: (r: Response) => void;
    let active = 0, maxActive = 0;
    h.onSync(() => { active++; maxActive = Math.max(maxActive, active); return new Promise<Response>((r) => { release = (x) => { active--; r(x); }; }); });
    await flush();
    expect(h.syncs.length).toBe(1);
    setHidden(true); setHidden(false);
    await tick(7000 * 3);
    expect(h.syncs.length).toBe(1);
    expect(maxActive).toBe(1);
    release(syncOk([], 0));
    await flush();
    expect(maxActive).toBe(1);
  });
  it("失敗(例如 UNAVAILABLE)只顯示固定訊息,輪詢繼續;下一次成功後訊息消失", async () => {
    const h = start();
    let n = 0;
    h.onSync((b) => (++n === 2 ? fail("UNAVAILABLE", 503) : syncOk([], b.afterSeq)));
    await flush();
    await tick(7000);
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    await tick(7000);
    expect(alertText()).toBe("");
    expect(h.syncs.length).toBe(3);
  });
  it("網路錯誤(fetch 丟例外)也是固定訊息,輪詢繼續", async () => {
    const h = start();
    let n = 0;
    h.onSync(() => { if (++n === 2) throw new TypeError("network down"); return syncOk([], 0); });
    await flush(); await tick(7000);
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    await tick(7000);
    expect(h.syncs.length).toBe(3);
  });
});

describe("INVALID_TOKEN(AC-SESS-06)", () => {
  it("同步收到 INVALID_TOKEN:停止同步、回到登入畫面並顯示固定訊息;之後不再發請求", async () => {
    const h = start();
    let n = 0;
    h.onSync((b) => (++n === 2 ? fail("INVALID_TOKEN", 401) : syncOk([], b.afterSeq)));
    await flush(); await tick(7000);
    expect(h.app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    const before = h.syncs.length;
    await tick(7000 * 5);
    expect(h.syncs.length).toBe(before);
  });
  it("離開房間(回到登入畫面)後不再同步,聊天區也不再存在", async () => {
    const h = start();
    await flush();
    h.app.goTo("login");
    await tick(7000 * 3);
    expect(h.syncs.length).toBe(1);
    expect(root.querySelector('[role="log"]')).toBeNull();
  });
});

describe("切換房間不留殘影(AC-SYNC-07)", () => {
  it("房間 A → 登入 → 房間 B:只有 B 的訊息,序號從 0 重新同步;A 在途的回應被忽略", async () => {
    const h = start();
    let releaseA!: (r: Response) => void;
    h.onSync((b) => new Promise<Response>((r) => { releaseA = r; void b; }));
    await flush();
    h.app.goTo("login");
    h.onSync((b) => syncOk([ev(1, "B 房的話")], 1, false, room({ roomCode: "BBBB3333" })));
    h.app.showRoom(room({ roomCode: "BBBB3333" }) as any, CLIENT as any);
    await flush();
    releaseA(syncOk([ev(1, "A 房的殘影"), ev(2, "A 房的殘影二")], 2));
    await flush();
    expect(items().join("|")).toContain("B 房的話");
    expect(items().join("|")).not.toContain("殘影");
    expect(h.syncs.map((s) => [s.body.roomCode, s.body.afterSeq])).toEqual([["ABCD2345", 0], ["BBBB3333", 0]]);
  });
  it("直接從房間 A 換到房間 B(不經登入畫面):A 的輪詢立即停止,之後只同步 B", async () => {
    const h = start();
    await flush();
    h.app.showRoom(room({ roomCode: "BBBB3333" }) as any, CLIENT as any);
    await flush();
    h.syncs.length = 0;
    await tick(7000 * 3);
    expect(new Set(h.syncs.map((x) => x.body.roomCode))).toEqual(new Set(["BBBB3333"]));
  });
  it("過期的失敗回應(已離開的房間)不會在新畫面上顯示錯誤訊息", async () => {
    const h = start();
    let releaseA!: (r: Response) => void;
    h.onSync(() => new Promise<Response>((r) => { releaseA = r; }));
    await flush();
    h.app.goTo("login");
    releaseA(fail("UNAVAILABLE", 503));
    await flush();
    expect(alertText()).toBe("");
  });
  it("沒有伺服端的用戶端設定時:沒有聊天區、不同步(輸入上限與輪詢間隔都來自伺服端)", async () => {
    const h = start(null as any);
    await flush(); await tick(60000);
    expect(root.querySelector('[role="log"]')).toBeNull();
    expect(root.querySelector('form[data-form="chat"]')).toBeNull();
    expect(h.syncs.length).toBe(0);
  });
  it("重新登入同一個房間:訊息只畫一份、不重複", async () => {
    const h = start();
    h.onSync(() => syncOk([ev(1, "一"), ev(2, "二")], 2));
    await flush();
    h.app.goTo("login");
    h.app.showRoom(room() as any, CLIENT as any);
    await flush();
    expect(seqs()).toEqual([1, 2]);
    expect(root.querySelectorAll('[role="log"]').length).toBe(1);
  });
});

describe("送出聊天(AC-CHAT-08、09)", () => {
  it("送出時保留輸入並標示忙碌;確認後清空、焦點回輸入框、訊息顯示;請求只帶房間代碼與去空白的內容", async () => {
    const h = start();
    let release!: (r: Response) => void;
    h.onChat(() => new Promise<Response>((r) => { release = r; }));
    await flush();
    type("  大家好  ");
    submit();
    await flush();
    expect(h.chats[0].body).toEqual({ roomCode: "ABCD2345", content: "大家好" });
    expect(input().value).toBe("  大家好  "); // 尚未確認:保留
    expect(sendBtn().disabled).toBe(true);
    expect(sendBtn().getAttribute("aria-busy")).toBe("true");
    release(json({ ok: true, data: { event: ev(1, "大家好"), lastSeq: 1 } }));
    await flush();
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(sendBtn().disabled).toBe(false);
    expect(seqs()).toEqual([1]);
  });
  it("空白或純空白:不發出任何請求", async () => {
    const h = start();
    await flush();
    for (const v of ["", "   ", "\n\t "]) { type(v); submit(); }
    await flush();
    expect(h.chats.length).toBe(0);
  });
  it("處理中重複送出只會送一次", async () => {
    const h = start();
    h.onChat(() => new Promise<Response>(() => {}));
    await flush();
    type("hi"); submit(); submit(); submit();
    await flush();
    expect(h.chats.length).toBe(1);
  });
  it("失敗:只顯示錯誤碼對映的固定訊息(不顯示伺服端文字)、保留輸入;可以直接再送(忙碌狀態釋放)", async () => {
    const h = start();
    let n = 0;
    h.onChat(() => (++n === 1 ? json({ ok: false, error: { code: "RATE_LIMITED", message: "SECRET-DETAIL" } }, 429) : json({ ok: true, data: { event: ev(1, "重試"), lastSeq: 1 } })));
    await flush();
    type("重試");
    submit(); await flush();
    expect(alertText()).toBe(MESSAGES.errors.RATE_LIMITED);
    expect(root.textContent).not.toContain("SECRET-DETAIL");
    expect(input().value).toBe("重試");
    expect(sendBtn().disabled).toBe(false);
    submit(); await flush();
    expect(h.chats.length).toBe(2);
    expect(input().value).toBe("");
    expect(alertText()).toBe("");
  });
  it.each(["INVALID_INPUT", "UNAVAILABLE", "INTERNAL"] as const)("%s → 固定訊息、保留輸入", async (code) => {
    const h = start();
    h.onChat(() => fail(code));
    await flush(); type("文字"); submit(); await flush();
    expect(alertText()).toBe(MESSAGES.errors[code]);
    expect(input().value).toBe("文字");
  });
  it("網路錯誤 → 固定訊息、保留輸入", async () => {
    const h = start();
    h.onChat(() => { throw new TypeError("network"); });
    await flush(); type("文字"); submit(); await flush();
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    expect(input().value).toBe("文字");
  });
  it("INVALID_TOKEN → 回登入畫面並顯示固定訊息,停止同步", async () => {
    const h = start();
    h.onChat(() => fail("INVALID_TOKEN", 401));
    await flush(); type("hi"); submit(); await flush();
    expect(h.app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    const before = h.syncs.length;
    await tick(7000 * 3);
    expect(h.syncs.length).toBe(before);
  });
});

describe("送出之後的序號處理", () => {
  it("確認的訊息序號正好接在最後序號之後:不需要再同步;之後同步回來的同一則不重複顯示", async () => {
    const h = start();
    h.onSync((b) => (b.afterSeq === 0 ? syncOk([ev(1), ev(2)], 2) : syncOk([ev(3, "我的"), ev(4, "別人的", "Bob")], 4)));
    h.onChat(() => json({ ok: true, data: { event: ev(3, "我的"), lastSeq: 3 } }));
    await flush();
    type("我的"); submit(); await flush();
    expect(h.syncs.length).toBe(1);
    expect(seqs()).toEqual([1, 2, 3]);
    await tick(7000);
    expect(h.syncs.map((s) => s.body.afterSeq)).toEqual([0, 3]);
    expect(seqs()).toEqual([1, 2, 3, 4]);
  });
  it("確認的訊息序號與最後序號之間有缺口(別人也發了話):立即同步補齊,順序正確、不重複", async () => {
    const h = start();
    h.onSync((b) => (b.afterSeq === 0 ? syncOk([ev(1)], 1) : syncOk([ev(2, "別人", "Bob"), ev(3, "我的")], 3)));
    h.onChat(() => json({ ok: true, data: { event: ev(3, "我的"), lastSeq: 3 } }));
    await flush();
    type("我的"); submit(); await flush();
    expect(h.syncs.map((s) => s.body.afterSeq)).toEqual([0, 1]);
    expect(seqs()).toEqual([1, 2, 3]);
  });
});
