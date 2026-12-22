// @vitest-environment jsdom
// 第 12 張(階段 4):前端加入/重新登入表單與畫面轉換。S3。
// AC-SEC-09(加入成功後 PIN 立即清除)、AC-SYNC-07(重新登入不留殘影)、AC-VAL-01~03、05~07(前端即時提示)、AC-SEC-04。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import { LIMITS } from "../../shared/limits";
import { FIELD_MESSAGES } from "../../shared/validation";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const THEMES = [{ theme_id: "castle", name: "古堡驚魂", description: "十個小謎題", mode: "random", pick: 5 }];
const room = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 5,
  question: "保險箱鎖上刻著:二加二,再乘以十。密碼是?", lastSeq: 0, ...over,
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };
let lastRoom: ReturnType<typeof room> = room();
const joined = (r = room(), nickname = "Bob") => (lastRoom = r, json({ ok: true, data: { roomCode: r.roomCode, room: r, player: { nickname }, client: CLIENT } }));
const fail = (code: string, status = 400) => json({ ok: false, error: { code } }, status);

interface Calls { join: Array<{ url: string; body: any }>; create: number }
function fakeFetch(opts: { join?: () => Response | Promise<Response>; themes?: () => Response | Promise<Response>; create?: () => Response | Promise<Response> } = {}) {
  const calls: Calls = { join: [], create: 0 };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/themes.json") return opts.themes ? opts.themes() : json(THEMES);
    if (url === "/api/v1/rooms/join") { calls.join.push({ url, body: JSON.parse(String(init!.body)) }); return opts.join ? opts.join() : joined(); }
    if (url === "/api/v1/rooms") { calls.create++; return opts.create ? opts.create() : json({ ok: true, data: { roomCode: "ABCD2345", room: room(), client: CLIENT } }); }
    if (url === "/api/v1/session/resume") return fail("INVALID_TOKEN", 401);
    // 進入房間後會立即同步一次(第 14 張):回傳目前的房間、沒有新事件
    if (url === "/api/v1/sync") return json({ ok: true, data: { room: lastRoom, events: [], lastSeq: 0, hasMore: false } });
    throw new Error("unexpected " + url);
  });
  return { f: f as unknown as typeof fetch, calls };
}

const joinForm = () => root.querySelector<HTMLFormElement>('form[data-form="join"]')!;
const createForm = () => root.querySelector<HTMLFormElement>('form[data-form="create"]')!;
const jq = <T extends Element>(sel: string) => joinForm().querySelector<T>(sel)!;
const set = (form: HTMLFormElement, name: string, value: string) => {
  const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  el.value = value; el.dispatchEvent(new Event("input", { bubbles: true }));
};
const fillJoin = (code = "ABCD2345", nick = "Bob", pin = "73917391") => { set(joinForm(), "roomCode", code); set(joinForm(), "nickname", nick); set(joinForm(), "pin", pin); };
const submitJoin = () => joinForm().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const alertText = () => root.querySelector('[role="alert"]')!.textContent;
async function start(opts: Parameters<typeof fakeFetch>[0] = {}, extra: Record<string, unknown> = {}) {
  const ff = fakeFetch(opts);
  const app = createApp(root, { fetch: ff.f, getTurnstileToken: async () => "tok-123", ...extra } as any);
  await app.ready;
  return { app, ...ff };
}

describe("加入表單的結構", () => {
  it("登入畫面有「加入房間」表單:房間代碼、暱稱、PIN 與按鈕;每個欄位都有標籤且宣告長度上限", async () => {
    await start();
    expect(joinForm()).toBeTruthy();
    expect(createForm()).toBeTruthy();
    const names = [...joinForm().querySelectorAll("input")].map((e) => e.name);
    expect(names.sort()).toEqual(["nickname", "pin", "roomCode"]);
    expect(jq<HTMLButtonElement>('button[type="submit"]').textContent).toBe(MESSAGES.app.joinButton);
    for (const el of joinForm().querySelectorAll<HTMLInputElement>("input")) {
      expect(root.querySelector(`label[for="${el.id}"]`), el.name).toBeTruthy();
      expect(Number(el.getAttribute("maxlength")), el.name).toBeGreaterThan(0);
    }
    expect(jq<HTMLInputElement>('input[name="nickname"]').maxLength).toBe(LIMITS.nickname_max);
    expect(jq<HTMLInputElement>('input[name="pin"]').type).toBe("password");
    expect(jq<HTMLInputElement>('input[name="pin"]').maxLength).toBe(LIMITS.pin_max);
    expect(jq<HTMLInputElement>('input[name="roomCode"]').getAttribute("autocapitalize")).toBe("characters");
  });
  it("題庫清單載入失敗時,加入表單仍然可用(加入不需要題庫);建房表單不出現,並提示不可用", async () => {
    await start({ themes: () => fail("UNAVAILABLE", 503) });
    expect(joinForm()).toBeTruthy();
    expect(createForm()).toBeNull();
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
  });
  it("每個表單有自己的標題,表單與標題用 aria 關聯", async () => {
    await start();
    for (const f of [joinForm(), createForm()]) {
      const id = f.getAttribute("aria-labelledby")!;
      expect(id).toBeTruthy();
      expect(root.querySelector(`#${id}`)!.textContent!.length).toBeGreaterThan(0);
    }
  });
});

describe("即時驗證(不送出請求)", () => {
  it("房間代碼格式不對 → 顯示固定訊息、aria-invalid、焦點移到第一個有問題的欄位;不呼叫 API", async () => {
    const { calls } = await start();
    fillJoin("ABC", "Bob", "73917391");
    submitJoin();
    const input = jq<HTMLInputElement>('input[name="roomCode"]');
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(root.querySelector(`#${input.getAttribute("aria-describedby")}`)!.textContent).toBe(FIELD_MESSAGES.roomCodeRule(LIMITS.room_code_length));
    expect(document.activeElement).toBe(input);
    expect(calls.join.length).toBe(0);
  });
  it("房間代碼含 0、O、1、I(字集外)→ 不通過", async () => {
    const { calls } = await start();
    for (const bad of ["ABCD0123", "ABCDO123", "ABCD1234", "ABCDI234"]) { fillJoin(bad); submitJoin(); }
    expect(calls.join.length).toBe(0);
  });
  it("暱稱與 PIN 的規則與建房相同;兩個都有問題時兩個訊息都顯示,焦點在房間代碼之後第一個有問題的欄位", async () => {
    const { calls } = await start();
    fillJoin("ABCD2345", "a!b", "12");
    submitJoin();
    expect(jq('input[name="nickname"]').getAttribute("aria-invalid")).toBe("true");
    expect(jq('input[name="pin"]').getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(jq('input[name="nickname"]'));
    expect(calls.join.length).toBe(0);
  });
  it("三個欄位都有問題時,焦點在最上面的房間代碼;只有暱稱與 PIN 有問題時在暱稱", async () => {
    await start();
    fillJoin("ABC", "a!b", "12");
    submitJoin();
    expect(document.activeElement).toBe(jq('input[name="roomCode"]'));
    for (const name of ["roomCode", "nickname", "pin"]) expect(jq(`input[name="${name}"]`).getAttribute("aria-invalid"), name).toBe("true");
    fillJoin("ABCD2345", "a!b", "12");
    submitJoin();
    expect(document.activeElement).toBe(jq('input[name="nickname"]'));
    expect(jq('input[name="roomCode"]').getAttribute("aria-invalid")).toBeNull();
  });
  it("只有 PIN 有問題時,焦點在 PIN", async () => {
    await start();
    fillJoin("ABCD2345", "Bob", "12");
    submitJoin();
    expect(document.activeElement).toBe(jq('input[name="pin"]'));
  });
  it("修正後再送出,訊息消失", async () => {
    await start();
    fillJoin("ABC");
    submitJoin();
    expect(jq('input[name="roomCode"]').getAttribute("aria-invalid")).toBe("true");
    fillJoin("ABCD2345");
    submitJoin();
    expect(jq('input[name="roomCode"]').getAttribute("aria-invalid")).toBeNull();
  });
});

describe("送出", () => {
  it("房間代碼轉大寫並去除空白;暱稱去除空白;帶人機驗證 token;PIN 原樣(含前導零)", async () => {
    const { app, calls } = await start();
    fillJoin("  abcd2345 ", "  Bob ", "004200");
    submitJoin();
    await app.busy;
    expect(calls.join[0].body).toEqual({ roomCode: "ABCD2345", nickname: "Bob", pin: "004200", turnstileToken: "tok-123" });
  });
  it("取不到 token 時仍然送出(不帶 token):是否強制由伺服端決定", async () => {
    const { app, calls } = await start({}, { getTurnstileToken: async () => { throw new Error("blocked"); } });
    fillJoin(); submitJoin(); await app.busy;
    expect(calls.join.length).toBe(1);
    expect("turnstileToken" in calls.join[0].body).toBe(false);
  });
  it("token 是空字串時也不帶這個欄位", async () => {
    const { app, calls } = await start({}, { getTurnstileToken: async () => "" });
    fillJoin(); submitJoin(); await app.busy;
    expect("turnstileToken" in calls.join[0].body).toBe(false);
  });
});

describe("成功(AC-SEC-09)", () => {
  it("PIN 立即從表單清除;切換到房間畫面,焦點在標題;顯示房間代碼與目前題目;沒有錯誤訊息", async () => {
    const { app } = await start();
    fillJoin();
    const pin = jq<HTMLInputElement>('input[name="pin"]');
    submitJoin();
    await app.busy;
    expect(pin.value).toBe("");
    expect(app.screen()).toBe("room");
    expect(document.activeElement!.tagName).toBe("H1");
    expect(root.textContent).toContain("ABCD2345");
    expect(root.textContent).toContain("保險箱鎖上刻著");
    expect(alertText()).toBe("");
    // 登入用的表單與 PIN 欄位都消失了(房間裡只有聊天表單)
    expect(root.querySelector('form[data-form="create"], form[data-form="join"], input[name="pin"]')).toBeNull();
  });
  it("加入已破關的房間:立即顯示破關畫面(AC-JOIN-06 的前端部分)", async () => {
    const { app } = await start({ join: () => joined(room({ status: "solved", progress: 6, question: null })) });
    fillJoin(); submitJoin(); await app.busy;
    expect(root.querySelector(".solved")!.textContent).toBe(MESSAGES.app.solvedMessage);
    expect(root.querySelector(".question")).toBeNull();
  });
  it("房間內容一律是純文字(題目含 HTML 也不會被解析)", async () => {
    const { app } = await start({ join: () => joined(room({ question: '<img src=x onerror="window.__pwned=1">題目' })) });
    fillJoin(); submitJoin(); await app.busy;
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector(".question")!.textContent).toContain("<img");
  });
});

describe("失敗:只顯示錯誤碼對映的固定訊息,留在登入畫面", () => {
  it.each(["BAD_CREDENTIALS", "ROOM_NOT_FOUND", "ROOM_FULL", "CAPTCHA_REQUIRED", "THROTTLED", "UNAVAILABLE", "INTERNAL"] as const)("%s", async (code) => {
    const { app } = await start({ join: () => fail(code) });
    fillJoin(); submitJoin(); await app.busy;
    expect(alertText()).toBe(MESSAGES.errors[code]);
    expect(app.screen()).toBe("login");
    expect(joinForm()).toBeTruthy();
  });
  it("伺服端附帶的任何文字都不會顯示", async () => {
    const { app } = await start({ join: () => json({ ok: false, error: { code: "BAD_CREDENTIALS", message: "SECRET-DETAIL" } }, 401) });
    fillJoin(); submitJoin(); await app.busy;
    expect(root.textContent).not.toContain("SECRET-DETAIL");
  });
  it("網路錯誤 → 固定訊息 UNAVAILABLE", async () => {
    const { app } = await start({ join: () => { throw new TypeError("network"); } });
    fillJoin(); submitJoin(); await app.busy;
    expect(alertText()).toBe(MESSAGES.errors.UNAVAILABLE);
  });
  it("失敗後保留房間代碼與暱稱,可以直接修正再送出(忙碌狀態確實釋放)", async () => {
    let n = 0;
    const { app, calls } = await start({ join: () => (++n === 1 ? fail("BAD_CREDENTIALS", 401) : joined()) });
    fillJoin(); submitJoin(); await app.busy;
    expect(jq<HTMLInputElement>('input[name="roomCode"]').value).toBe("ABCD2345");
    expect(jq<HTMLInputElement>('input[name="nickname"]').value).toBe("Bob");
    submitJoin(); await app.busy;
    expect(calls.join.length).toBe(2);
    expect(app.screen()).toBe("room");
  });
  it("INVALID_TOKEN → 固定訊息,留在(或回到)登入畫面", async () => {
    const { app } = await start({ join: () => fail("INVALID_TOKEN", 401) });
    fillJoin(); submitJoin(); await app.busy;
    expect(alertText()).toBe(MESSAGES.errors.INVALID_TOKEN);
    expect(app.screen()).toBe("login");
  });
});

describe("處理中(防重複送出)", () => {
  it("處理中按鈕停用並標示忙碌;重複送出只會送一次;結束後恢復", async () => {
    let release!: (r: Response) => void;
    const { app, calls } = await start({ join: () => new Promise<Response>((r) => { release = r; }) });
    fillJoin(); submitJoin();
    await vi.waitFor(() => expect(calls.join.length).toBe(1));
    const btn = jq<HTMLButtonElement>('button[type="submit"]');
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    submitJoin(); submitJoin();
    expect(calls.join.length).toBe(1);
    release(fail("BAD_CREDENTIALS", 401));
    await app.busy;
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute("aria-busy")).toBeNull();
  });
  it("加入處理中,建房表單也不能送出(兩個表單共用同一個忙碌狀態);反之亦然", async () => {
    let release!: (r: Response) => void;
    const { app, calls } = await start({ join: () => new Promise<Response>((r) => { release = r; }) });
    fillJoin(); submitJoin();
    await vi.waitFor(() => expect(calls.join.length).toBe(1));
    expect(createForm().querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    set(createForm(), "nickname", "Zed"); set(createForm(), "pin", "73917391");
    createForm().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(calls.create).toBe(0);
    release(joined()); await app.busy;
    expect(app.screen()).toBe("room");
  });
  it("建房處理中,加入表單的按鈕也停用且不能送出", async () => {
    let release!: (r: Response) => void;
    const { app, calls } = await start({ create: () => new Promise<Response>((r) => { release = r; }) });
    set(createForm(), "nickname", "Zed"); set(createForm(), "pin", "73917391");
    createForm().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(calls.create).toBe(1));
    expect(jq<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);
    fillJoin(); submitJoin();
    expect(calls.join.length).toBe(0);
    release(fail("UNAVAILABLE", 503)); await app.busy;
    expect(jq<HTMLButtonElement>('button[type="submit"]').disabled).toBe(false);
  });
});

describe("重新登入不留殘影(AC-SYNC-07)", () => {
  it("在房間 A 之後回到登入再加入房間 B:畫面只有 B 的內容,沒有 A 的任何殘留", async () => {
    const A = room({ roomCode: "AAAA2222", question: "A 房的題目" });
    const B = room({ roomCode: "BBBB3333", question: "B 房的題目" });
    const { app } = await start({ join: () => joined(B) });
    app.showRoom(A as any);
    expect(root.textContent).toContain("A 房的題目");
    app.goTo("login");
    await app.ready;
    fillJoin("BBBB3333"); submitJoin(); await app.busy;
    expect(root.textContent).toContain("B 房的題目");
    expect(root.textContent).not.toContain("A 房的題目");
    expect(root.textContent).not.toContain("AAAA2222");
  });
  it("房間畫面被 INVALID_TOKEN 踢回登入後重新登入同一房間:房間內容只畫一份", async () => {
    const A = room();
    const { app } = await start({ join: () => joined(A) });
    app.showRoom(A as any);
    await app.run(async () => ({ ok: false as const, code: "INVALID_TOKEN" as const }));
    await app.ready;
    expect(root.querySelector(".room")).toBeNull();
    fillJoin(); submitJoin(); await app.busy;
    expect(root.querySelectorAll(".room").length).toBe(1);
    expect(root.querySelectorAll(".question").length).toBe(1);
    expect(alertText()).toBe(""); // 先前的 INVALID_TOKEN 提示在成功後被清除
  });
  it("登入畫面不保留上一位玩家輸入的 PIN 與暱稱(重新顯示登入畫面時表單是全新的)", async () => {
    const { app } = await start();
    fillJoin("ABCD2345", "Bob", "73917391");
    app.showRoom(room() as any);
    app.goTo("login");
    await app.ready;
    expect(jq<HTMLInputElement>('input[name="pin"]').value).toBe("");
    expect(jq<HTMLInputElement>('input[name="nickname"]').value).toBe("");
    expect(jq<HTMLInputElement>('input[name="roomCode"]').value).toBe("");
  });
});
