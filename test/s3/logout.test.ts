// @vitest-environment jsdom
// 第 20 張(S3):登出與工作階段失效時,畫面、焦點與朗讀(AC-SESS-06 的焦點部分、AC-SESS-10 的前端部分、AC-NEW-10)。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (code: string, status = 401) => json({ ok: false, error: { code } }, status);
const THEMES = [{ theme_id: "castle", name: "古堡驚魂", description: "十個小謎題", mode: "random", pick: 5 }];
const ROOM = { roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 5, question: "密碼是?", lastSeq: 1, solvedStages: [] };
const EVENT = { seq: 1, kind: "chat", nickname: "Alice", content: "機密聊天內容", createdAt: "2026-11-25T00:00:00Z" };
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };

interface Script { logout: () => Response | Promise<Response>; sync?: () => Response | Promise<Response> }
function setup(script: Script) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/themes.json") return json(THEMES);
    if (url === "/api/v1/session/resume") return json({ ok: true, data: { roomCode: ROOM.roomCode, room: ROOM, player: { nickname: "Alice" }, client: CLIENT } });
    if (url === "/api/v1/sync") return script.sync ? script.sync() : json({ ok: true, data: { room: ROOM, events: [EVENT], lastSeq: 1, hasMore: false } });
    if (url === "/api/v1/session/logout") return script.logout();
    if (url === "/api/v1/rooms/join") return json({ ok: true, data: { roomCode: ROOM.roomCode, room: ROOM, player: { nickname: "Alice" }, client: CLIENT } });
    throw new Error("unexpected " + url);
  });
  const count = (path: string) => calls.filter((c) => c.url === path).length;
  return { f: f as unknown as typeof fetch, calls, count };
}
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
async function enterRoom(s: ReturnType<typeof setup>) {
  const app = createApp(root, { fetch: s.f, restoreSession: true } as any);
  await app.ready;
  await flush();
  return app;
}
const logoutButton = () => root.querySelector<HTMLButtonElement>('button[data-role="logout"]');
const alertText = () => root.querySelector('[role="alert"]')!.textContent;
const statusText = () => root.querySelector('[aria-live="polite"]')!.textContent;

describe("房間畫面的登出", () => {
  it("房間畫面有一個可存取名稱為「登出」的按鈕(type=button,在標題之後、第一個可聚焦的位置附近)", async () => {
    await enterRoom(setup({ logout: () => json({ ok: true, data: { loggedOut: true } }) }));
    const b = logoutButton()!;
    expect(b).toBeTruthy();
    expect(b.type).toBe("button");
    expect(b.textContent).toBe(MESSAGES.app.logoutButton);
    expect(MESSAGES.app.logoutButton).toBe("登出");
    // 登入畫面沒有登出按鈕
    expect(root.querySelector("h1")!.textContent).toBe(MESSAGES.app.roomHeading);
  });

  it("按下登出 → 只送出空的 JSON 本文(身分來自 cookie)到登出端點", async () => {
    const s = setup({ logout: () => json({ ok: true, data: { loggedOut: true } }) });
    await enterRoom(s);
    logoutButton()!.click();
    await flush();
    const call = s.calls.find((c) => c.url === "/api/v1/session/logout")!;
    expect(call.init?.method).toBe("POST");
    expect(JSON.parse(String(call.init?.body))).toEqual({});
  });

  it("成功 → 回登入畫面、焦點移到登入標題、朗讀「已登出。」、房間與聊天內容從畫面移除、沒有錯誤訊息", async () => {
    const s = setup({ logout: () => json({ ok: true, data: { loggedOut: true } }) });
    const app = await enterRoom(s);
    expect(root.textContent).toContain("機密聊天內容");
    logoutButton()!.click();
    await flush();
    expect(app.screen()).toBe("login");
    const h1 = root.querySelector("h1")!;
    expect(h1.textContent).toBe(MESSAGES.app.loginHeading);
    expect(document.activeElement).toBe(h1);
    expect(statusText()).toBe(MESSAGES.app.loggedOut);
    expect(MESSAGES.app.loggedOut).toBe("已登出。");
    expect(alertText()).toBe("");
    expect(root.textContent).not.toContain("機密聊天內容");
    expect(root.textContent).not.toContain("ABCD2345");
    expect(root.querySelector('form[data-form="join"]')).toBeTruthy();
    expect(logoutButton()).toBeNull();
  });

  it("登出後同步停止:回到前景也不再送出同步請求", async () => {
    const s = setup({ logout: () => json({ ok: true, data: { loggedOut: true } }) });
    await enterRoom(s);
    const before = s.count("/api/v1/sync");
    logoutButton()!.click();
    await flush();
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(s.count("/api/v1/sync")).toBe(before);
  });

  it("處理中按鈕停用(aria-disabled 與 disabled),重複按只送出一次請求", async () => {
    let release!: (r: Response) => void;
    const s = setup({ logout: () => new Promise<Response>((r) => { release = r; }) });
    await enterRoom(s);
    const b = logoutButton()!;
    b.click(); b.click(); b.click();
    await flush();
    expect(s.count("/api/v1/session/logout")).toBe(1);
    expect(b.disabled).toBe(true);
    release(json({ ok: true, data: { loggedOut: true } }));
    await flush();
    expect(root.querySelector("h1")!.textContent).toBe(MESSAGES.app.loginHeading);
  });

  it("登出失敗(資料庫暫時不可用)→ 仍在房間、顯示固定訊息、按鈕恢復可用、焦點回到按鈕(因為伺服端 session 可能還有效)", async () => {
    const s = setup({ logout: () => fail("UNAVAILABLE", 503) });
    const app = await enterRoom(s);
    logoutButton()!.click();
    await flush();
    expect(app.screen()).toBe("room");
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    const b = logoutButton()!;
    expect(b.disabled).toBe(false);
    expect(document.activeElement).toBe(b);
    expect(statusText()).not.toBe(MESSAGES.app.loggedOut);
    expect(root.textContent).toContain("機密聊天內容"); // 沒有假裝已登出
  });

  it("連線失敗(fetch 拋出例外)同樣不假裝已登出", async () => {
    const s = setup({ logout: () => { throw new Error("network"); } });
    const app = await enterRoom(s);
    logoutButton()!.click();
    await flush();
    expect(app.screen()).toBe("room");
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
  });

  it("工作階段其實早已失效(登出回 INVALID_TOKEN)→ 視為已登出:回登入畫面、焦點在標題、朗讀「已登出。」、不顯示失效錯誤", async () => {
    const s = setup({ logout: () => fail("INVALID_TOKEN") });
    const app = await enterRoom(s);
    logoutButton()!.click();
    await flush();
    expect(app.screen()).toBe("login");
    expect(document.activeElement).toBe(root.querySelector("h1"));
    expect(statusText()).toBe(MESSAGES.app.loggedOut);
    expect(alertText()).toBe("");
  });

  it("登出後可以再次看到登入表單與題庫(下一個人可以用)", async () => {
    const s = setup({ logout: () => json({ ok: true, data: { loggedOut: true } }) });
    const app = await enterRoom(s);
    logoutButton()!.click();
    await flush();
    await app.ready;
    await flush();
    expect(root.querySelector('form[data-form="create"]')).toBeTruthy();
    expect((root.querySelector('form[data-form="join"] input[name="pin"]') as HTMLInputElement).value).toBe("");
  });
});

describe("登出的善後", () => {
  it("登出失敗後重試成功:先前的錯誤訊息被清除", async () => {
    let n = 0;
    const s = setup({ logout: () => (++n === 1 ? fail("UNAVAILABLE", 503) : json({ ok: true, data: { loggedOut: true } })) });
    await enterRoom(s);
    logoutButton()!.click();
    await flush();
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
    logoutButton()!.click();
    await flush();
    expect(root.querySelector("h1")!.textContent).toBe(MESSAGES.app.loginHeading);
    expect(alertText()).toBe("");
  });

  it("登出後再登入:「已登出。」的朗讀文字被清除,不會殘留在新的房間畫面", async () => {
    const s = setup({ logout: () => json({ ok: true, data: { loggedOut: true } }) });
    const app = await enterRoom(s);
    logoutButton()!.click();
    await flush();
    await app.ready;
    const form = root.querySelector<HTMLFormElement>('form[data-form="join"]')!;
    const set = (name: string, v: string) => { const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!; el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
    set("roomCode", "ABCD2345"); set("nickname", "Alice"); set("pin", "004200");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush(30);
    expect(app.screen()).toBe("room");
    expect(root.querySelector(".status")!.textContent).toBe("");
  });
});

describe("工作階段在使用中失效(AC-SESS-06 的焦點與朗讀)", () => {
  it("同步收到 INVALID_TOKEN → 回登入畫面、焦點移到標題、顯示固定訊息、房間內容移除", async () => {
    let n = 0;
    const s = setup({
      logout: () => json({ ok: true, data: { loggedOut: true } }),
      sync: () => (++n === 1 ? json({ ok: true, data: { room: ROOM, events: [EVENT], lastSeq: 1, hasMore: false } }) : fail("INVALID_TOKEN")),
    });
    const app = await enterRoom(s);
    expect(app.screen()).toBe("room");
    document.dispatchEvent(new Event("visibilitychange")); // 回到前景 → 立即同步
    await flush();
    expect(app.screen()).toBe("login");
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    expect(document.activeElement).toBe(root.querySelector("h1"));
    expect(root.textContent).not.toContain("機密聊天內容");
  });

  it("失效後不會再輪詢(停止同步)", async () => {
    let n = 0;
    const s = setup({
      logout: () => json({ ok: true, data: { loggedOut: true } }),
      sync: () => (++n === 1 ? json({ ok: true, data: { room: ROOM, events: [], lastSeq: 1, hasMore: false } }) : fail("INVALID_TOKEN")),
    });
    await enterRoom(s);
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    const after = s.count("/api/v1/sync");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(s.count("/api/v1/sync")).toBe(after);
  });
});
