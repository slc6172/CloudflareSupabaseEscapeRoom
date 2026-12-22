// @vitest-environment jsdom
// 第 21 張(階段 4):額滿與煞車的固定訊息(只顯示錯誤碼對映的固定文字,不顯示伺服端文字)。S3。
// 建房額滿:通用的「系統額度已滿」。聊天額滿:房間專用訊息(通用的「請稍後再試」在這裡會誤導,因為等再久也不會恢復)。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (code: string, status: number) => json({ ok: false, error: { code, message: "SECRET-DETAIL" } }, status);
const room = () => ({ roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 5, question: "二加二?", lastSeq: 0 });
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 7 };
const THEMES = [{ theme_id: "castle", name: "古堡驚魂", description: "d", mode: "random", pick: 5 }];
const flush = () => vi.advanceTimersByTimeAsync(0);
const alertText = () => root.querySelector('[role="alert"]')!.textContent;
const setField = (form: HTMLFormElement, name: string, value: string) => {
  const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!; el.value = value; el.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("聊天額滿", () => {
  function inRoom(chat: () => Response) {
    const f = vi.fn(async (url: string) => {
      if (url === "/themes.json") return json([]);
      await Promise.resolve();
      if (url === "/api/v1/sync") return json({ ok: true, data: { room: room(), events: [], lastSeq: 0, hasMore: false } });
      if (url === "/api/v1/chat") return chat();
      throw new Error("unexpected " + url);
    });
    const app = createApp(root, { fetch: f as unknown as typeof fetch });
    app.showRoom(room() as any, CLIENT as any, "Alice");
    return app;
  }
  const input = () => root.querySelector<HTMLInputElement>('form[data-form="chat"] input[name="message"]')!;
  const send = async (text: string) => {
    input().value = text; input().dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLFormElement>('form[data-form="chat"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
  };
  it("伺服端回 CAPACITY:顯示聊天專用訊息(不是通用的額度已滿);輸入保留;不顯示伺服端文字", async () => {
    inRoom(() => fail("CAPACITY", 503));
    await flush();
    await send("想說的話");
    expect(alertText()).toBe(MESSAGES.app.chatFull);
    expect(alertText()).not.toBe(MESSAGES.errors.CAPACITY);
    expect(alertText()).not.toContain("SECRET-DETAIL");
    expect(input().value).toBe("想說的話");
  });
  it("聊天專用訊息說明原因,並指出題目仍可作答", () => {
    expect(MESSAGES.app.chatFull).toContain("聊天");
    expect(MESSAGES.app.chatFull).toContain("上限");
    expect(MESSAGES.app.chatFull).toContain("作答");
  });
  it("其他錯誤(例如 RATE_LIMITED)仍顯示各自的固定訊息", async () => {
    inRoom(() => fail("RATE_LIMITED", 429));
    await flush();
    await send("x");
    expect(alertText()).toBe(MESSAGES.errors.RATE_LIMITED);
  });
});

describe("建房額滿與煞車", () => {
  async function loginScreen(createRes: Response, joinRes?: Response) {
    const f = vi.fn(async (url: string) => {
      if (url === "/themes.json") return json(THEMES);
      if (url === "/api/v1/rooms") return createRes.clone();
      if (url === "/api/v1/rooms/join") return (joinRes ?? createRes).clone();
      if (url === "/api/v1/session/resume") return fail("INVALID_TOKEN", 401);
      throw new Error("unexpected " + url);
    });
    const app = createApp(root, { fetch: f as unknown as typeof fetch, getTurnstileToken: async () => "t" } as any);
    await app.ready;
    return app;
  }
  it("建房得 CAPACITY:顯示固定的額度已滿訊息,停在登入畫面", async () => {
    const app = await loginScreen(fail("CAPACITY", 503));
    const form = root.querySelector<HTMLFormElement>('form[data-form="create"]')!;
    setField(form, "nickname", "Alice"); setField(form, "pin", "73917391");
    form.querySelector<HTMLInputElement>('input[type="radio"]')!.checked = true;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await app.busy; await flush();
    expect(alertText()).toBe(MESSAGES.errors.CAPACITY);
    expect(alertText()).not.toContain("SECRET-DETAIL");
    expect(app.screen()).toBe("login");
  });
  it("加入被 IP 煞車擋下(RATE_LIMITED):顯示固定的太頻繁訊息", async () => {
    const app = await loginScreen(fail("RATE_LIMITED", 429));
    const form = root.querySelector<HTMLFormElement>('form[data-form="join"]')!;
    setField(form, "roomCode", "ABCD2345"); setField(form, "nickname", "Bob"); setField(form, "pin", "73917391");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await app.busy; await flush();
    expect(alertText()).toBe(MESSAGES.errors.RATE_LIMITED);
    expect(app.screen()).toBe("login");
  });
});
