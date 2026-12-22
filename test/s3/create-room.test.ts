// @vitest-environment jsdom
// 第 11 張(階段 4):前端建房表單、房間畫面、重新整理後恢復。S3。
// AC-NEW-01、AC-VAL-01~03、05~07(前端即時提示)、AC-SEC-09、AC-SESS-07、AC-SEC-04、AC-PROG-01。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import { LIMITS } from "../../shared/limits";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const THEMES = [
  { theme_id: "castle", name: "古堡驚魂", description: "十個小謎題", mode: "random", pick: 5 },
  { theme_id: "library", name: "圖書館", description: "另一個題庫", mode: "random", pick: 3 },
];
const ROOM = {
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 5,
  question: "保險箱鎖上刻著:二加二,再乘以十。密碼是?", lastSeq: 0,
};
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };

interface Calls { rooms: Array<{ url: string; init: RequestInit }>; resume: number }
function fakeFetch(opts: { rooms?: () => Response | Promise<Response>; resume?: () => Response } = {}) {
  const calls: Calls = { rooms: [], resume: 0 };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/themes.json") return json(THEMES);
    if (url === "/api/v1/rooms") { calls.rooms.push({ url, init: init! }); return opts.rooms ? opts.rooms() : json({ ok: true, data: { roomCode: ROOM.roomCode, room: ROOM, client: CLIENT } }); }
    if (url === "/api/v1/session/resume") { calls.resume++; return opts.resume ? opts.resume() : json({ ok: false, error: { code: "INVALID_TOKEN" } }, 401); }
    // 進入房間後會立即同步一次(第 14 張):回傳目前的房間、沒有新事件
    if (url === "/api/v1/sync") return json({ ok: true, data: { room: ROOM, events: [], lastSeq: 0, hasMore: false } });
    throw new Error("unexpected " + url);
  });
  return { f: f as unknown as typeof fetch, calls };
}

// 登入畫面有「加入」與「建立」兩個表單:表單欄位一律在建房表單內找;表單以外的元素(例如錯誤提示)在整個畫面找。
const createForm = () => root.querySelector<HTMLFormElement>('form[data-form="create"]');
const q = <T extends Element>(sel: string) => (createForm()?.querySelector<T>(sel) ?? root.querySelector<T>(sel))!;
const type = (sel: string, value: string) => { const el = q<HTMLInputElement>(sel); el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); };
const submit = () => createForm()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
async function start(opts: Parameters<typeof fakeFetch>[0] = {}, extra: Record<string, unknown> = {}) {
  const ff = fakeFetch(opts);
  const app = createApp(root, { fetch: ff.f, getTurnstileToken: async () => "tok-123", ...extra } as any);
  await app.ready;
  return { app, ...ff };
}

describe("建房表單的結構(AC-NEW-01)", () => {
  it("有題庫選擇(預設選第一個)、暱稱、PIN 與送出按鈕", async () => {
    await start();
    const radios = root.querySelectorAll<HTMLInputElement>('input[type="radio"][name="theme"]');
    expect(radios.length).toBe(2);
    expect(radios[0].checked).toBe(true);
    expect(radios[0].value).toBe("castle");
    expect(q('input[name="nickname"]')).toBeTruthy();
    expect(q('input[name="pin"]')).toBeTruthy();
    expect(q<HTMLButtonElement>('button[type="submit"]').textContent).toBe(MESSAGES.app.createButton);
  });

  it("沒有任何模式或題數的選擇:random 題庫的題數由題庫決定", async () => {
    await start();
    const names = [...createForm()!.querySelectorAll("input, select, textarea")].map((e) => (e as HTMLInputElement).name);
    expect(names.sort()).toEqual(["nickname", "pin", "theme", "theme"].sort());
    for (const bad of ["mode", "pick", "count", "stages"]) expect(names).not.toContain(bad);
  });

  it("暱稱與 PIN 欄位的長度與格式限制取自共用設定,且每個欄位都有標籤", async () => {
    await start();
    const nick = q<HTMLInputElement>('input[name="nickname"]');
    const pin = q<HTMLInputElement>('input[name="pin"]');
    expect(nick.maxLength).toBe(LIMITS.nickname_max);
    expect(pin.getAttribute("minlength")).toBe(String(LIMITS.pin_min));
    expect(pin.maxLength).toBe(LIMITS.pin_max);
    expect(pin.type).toBe("password");
    expect(pin.getAttribute("inputmode")).toBe("numeric");
    for (const el of [nick, pin]) expect(root.querySelector(`label[for="${el.id}"]`)).toBeTruthy();
  });
});

describe("即時驗證:無效輸入不會送出,並顯示固定的繁體中文訊息(AC-VAL-02、03、06)", () => {
  const nickMsg = `暱稱須為 1 到 ${LIMITS.nickname_max} 個中英數字、底線或連字號`;
  const pinMsg = `PIN 須為 ${LIMITS.pin_min} 到 ${LIMITS.pin_max} 位數字`;
  const cases: Array<[string, string, string, string]> = [
    ["暱稱為空", "", "73917391", nickMsg],
    ["暱稱只有空白", "   ", "73917391", nickMsg],
    ["暱稱過長", "a".repeat(LIMITS.nickname_max + 1), "73917391", nickMsg],
    ["暱稱含符號", "a!b", "73917391", nickMsg],
    ["暱稱含空白", "a b", "73917391", nickMsg],
    ["保留字 admin", "Admin", "73917391", "這個暱稱是保留字,請換一個"],
    ["保留字(全形)", "ＳＹＳＴＥＭ", "73917391", "這個暱稱是保留字,請換一個"],
    ["PIN 太短", "小明", "123", pinMsg],
    ["PIN 含字母", "小明", "12ab", pinMsg],
    ["PIN 為空", "小明", "", pinMsg],
  ];
  for (const [name, nick, pin, msg] of cases) {
    it(`${name} → 顯示「${msg}」,不呼叫 API`, async () => {
      const { calls } = await start();
      type('input[name="nickname"]', nick); type('input[name="pin"]', pin);
      submit();
      await new Promise((r) => setTimeout(r, 0));
      expect(root.textContent).toContain(msg);
      expect(calls.rooms.length).toBe(0);
    });
  }

  it("錯誤訊息與欄位關聯(aria-describedby、aria-invalid),並把焦點移到第一個有問題的欄位", async () => {
    await start();
    type('input[name="nickname"]', ""); type('input[name="pin"]', "1");
    submit();
    const nick = q<HTMLInputElement>('input[name="nickname"]');
    const pin = q<HTMLInputElement>('input[name="pin"]');
    expect(nick.getAttribute("aria-invalid")).toBe("true");
    expect(pin.getAttribute("aria-invalid")).toBe("true");
    const err = document.getElementById(nick.getAttribute("aria-describedby")!)!;
    expect(err.textContent).toContain("暱稱");
    expect(document.activeElement).toBe(nick);
  });

  it("兩個欄位同時有問題時兩個訊息都顯示;修正後再送出訊息消失", async () => {
    const { calls, app } = await start();
    type('input[name="nickname"]', "!"); type('input[name="pin"]', "1");
    submit();
    expect(root.textContent).toContain("暱稱須為");
    expect(root.textContent).toContain("PIN 須為");
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
    submit(); await app.busy;
    expect(calls.rooms.length).toBe(1);
    expect(root.textContent).not.toContain("暱稱須為");
  });

  it("暱稱全是空白以外的有效內容:前後空白被去除後才送出", async () => {
    const { calls, app } = await start();
    type('input[name="nickname"]', "  小明  "); type('input[name="pin"]', "73917391");
    submit(); await app.busy;
    expect(JSON.parse(calls.rooms[0].init.body as string).nickname).toBe("小明");
  });
});

describe("送出建房", () => {
  it("送出所選題庫、暱稱、PIN 與人機驗證 token;帶自訂標頭,不帶 mode 或 pick", async () => {
    const { calls, app } = await start();
    (root.querySelectorAll<HTMLInputElement>('input[name="theme"]')[1]).click();
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "0042".padEnd(8, "7"));
    submit(); await app.busy;
    expect(calls.rooms.length).toBe(1);
    const init = calls.rooms[0].init;
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-escape-room-client")).toBe("web");
    expect(JSON.parse(init.body as string)).toEqual({ themeId: "library", nickname: "小明", pin: "00427777", turnstileToken: "tok-123" });
  });

  it("成功:顯示房間畫面(房間代碼、題庫、第 1 / 5 關、目前題目),並在離開表單前清除 PIN(AC-SEC-09)", async () => {
    const { app } = await start();
    const pinInput = q<HTMLInputElement>('input[name="pin"]');
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
    submit(); await app.busy;
    expect(pinInput.value).toBe(""); // 即使表單已被房間畫面取代,原本的欄位也已清空
    expect(app.screen()).toBe("room");
    // 登入用的表單與 PIN 欄位都消失了(房間裡只有聊天表單)
    expect(root.querySelector('form[data-form="create"], form[data-form="join"], input[name="pin"]')).toBeNull();
    const text = root.textContent!;
    expect(text).toContain("ABCD2345");
    expect(text).toContain("古堡驚魂");
    expect(text).toContain("第 1 / 5 關");
    expect(text).toContain(ROOM.question);
    expect(text).not.toContain("73917391");
    expect(root.querySelectorAll("h1").length).toBe(1);
    expect(document.activeElement?.tagName).toBe("H1");
  });

  const failures: Array<[string, number, string]> = [
    ["INVALID_INPUT", 400, MESSAGES.errors.INVALID_INPUT], ["CAPTCHA_REQUIRED", 403, MESSAGES.errors.CAPTCHA_REQUIRED],
    ["CAPACITY", 503, MESSAGES.errors.CAPACITY], ["RATE_LIMITED", 429, MESSAGES.errors.RATE_LIMITED],
    ["UNAVAILABLE", 503, MESSAGES.errors.UNAVAILABLE], ["INTERNAL", 500, MESSAGES.errors.INTERNAL],
  ];
  for (const [code, status, msg] of failures) {
    it(`伺服端回 ${code} → 只顯示固定訊息、留在登入畫面、保留已輸入的暱稱`, async () => {
      const { app } = await start({ rooms: () => json({ ok: false, error: { code }, message: "SERVER_TEXT" }, status) });
      type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
      submit(); await app.busy;
      expect(q('[role="alert"]').textContent).toBe(msg);
      expect(root.textContent).not.toContain("SERVER_TEXT");
      expect(app.screen()).toBe("login");
      expect(q<HTMLInputElement>('input[name="nickname"]').value).toBe("小明");
    });
  }

  it("處理中按鈕停用(避免重複送出),結束後恢復", async () => {
    let release!: (r: Response) => void;
    const { app, calls } = await start({ rooms: () => new Promise<Response>((res) => { release = res; }) });
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
    submit();
    await new Promise((r) => setTimeout(r, 0));
    const btn = q<HTMLButtonElement>('button[type="submit"]');
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    submit(); // 處理中再送出一次
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.rooms.length).toBe(1);
    release(json({ ok: false, error: { code: "INTERNAL" } }, 500));
    await app.busy;
    expect(q<HTMLButtonElement>('button[type="submit"]').disabled).toBe(false);
  });

  it("人機驗證沒有取得 token → 仍送出(由伺服端決定),得到 CAPTCHA_REQUIRED 的固定訊息", async () => {
    const { app, calls } = await start(
      { rooms: () => json({ ok: false, error: { code: "CAPTCHA_REQUIRED" } }, 403) },
      { getTurnstileToken: async () => "" });
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
    submit(); await app.busy;
    expect(JSON.parse(calls.rooms[0].init.body as string).turnstileToken).toBeUndefined();
    expect(q('[role="alert"]').textContent).toBe(MESSAGES.errors.CAPTCHA_REQUIRED);
  });

  it("取得 token 的過程丟出例外 → 不會卡住,顯示 CAPTCHA_REQUIRED 的固定訊息", async () => {
    const { app } = await start({}, { getTurnstileToken: async () => { throw new Error("script blocked"); } });
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
    submit(); await app.busy;
    expect(q('[role="alert"]').textContent).toBe(MESSAGES.errors.CAPTCHA_REQUIRED);
    expect(q<HTMLButtonElement>('button[type="submit"]').disabled).toBe(false);
  });
});

describe("重新整理後恢復(AC-SESS-07)", () => {
  it("有效的工作階段:直接顯示房間,不需要重新輸入暱稱與 PIN", async () => {
    const { app, calls } = await start({ resume: () => json({ ok: true, data: { roomCode: ROOM.roomCode, room: ROOM, player: { nickname: "小明" }, client: CLIENT } }) }, { restoreSession: true });
    expect(calls.resume).toBe(1);
    expect(app.screen()).toBe("room");
    expect(root.textContent).toContain("ABCD2345");
    // 登入用的表單與 PIN 欄位都消失了(房間裡只有聊天表單)
    expect(root.querySelector('form[data-form="create"], form[data-form="join"], input[name="pin"]')).toBeNull();
  });

  it("沒有工作階段(INVALID_TOKEN):安靜地顯示登入畫面,不顯示「已在其他地方登入」的訊息", async () => {
    const { app } = await start({}, { restoreSession: true });
    expect(app.screen()).toBe("login");
    expect(q('[role="alert"]').textContent).toBe("");
    expect(root.querySelector("form")).toBeTruthy();
  });

  it("恢復時系統暫時無法使用 → 登入畫面加上 UNAVAILABLE 固定訊息", async () => {
    const { app } = await start({ resume: () => json({ ok: false, error: { code: "UNAVAILABLE" } }, 503) }, { restoreSession: true });
    expect(app.screen()).toBe("login");
    expect(q('[role="alert"]').textContent).toBe(MESSAGES.errors.UNAVAILABLE);
  });

  it("沒有開啟 restoreSession 時不會呼叫 resume", async () => {
    const { calls } = await start();
    expect(calls.resume).toBe(0);
  });
});

describe("房間畫面(AC-PROG-01、AC-SEC-04)", () => {
  const resumeWith = (room: unknown) => () => json({ ok: true, data: { roomCode: "ABCD2345", room, player: { nickname: "小明" }, client: CLIENT } });

  it("題目文字含標記字元時以純文字顯示", async () => {
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    await start({ resume: resumeWith({ ...ROOM, question: hostile }) }, { restoreSession: true });
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).toContain(hostile);
  });

  it("題庫名稱含標記字元時也以純文字顯示", async () => {
    await start({ resume: resumeWith({ ...ROOM, theme: { id: "x", name: "<b>粗體</b>" } }) }, { restoreSession: true });
    expect(root.querySelector("b")).toBeNull();
    expect(root.textContent).toContain("<b>粗體</b>");
  });

  it("已破關(狀態 solved、沒有目前題目):顯示破關訊息,沒有題目區", async () => {
    await start({ resume: resumeWith({ ...ROOM, status: "solved", progress: 6, question: null }) }, { restoreSession: true });
    expect(root.textContent).toContain(MESSAGES.app.solvedMessage);
    expect(root.querySelector(".question")).toBeNull();
    expect(root.textContent).not.toContain("第 6 / 5 關"); // 不顯示超出總數的進度
  });

  it("進行中顯示「第 N / M 關」與題目區", async () => {
    await start({ resume: resumeWith({ ...ROOM, progress: 3, total: 5 }) }, { restoreSession: true });
    expect(root.textContent).toContain("第 3 / 5 關");
    expect(root.querySelector(".question")!.textContent).toBe(ROOM.question);
  });
});

describe("變異檢查補強(階段 4)", () => {
  it("建房失敗後可以再次送出(忙碌狀態會被釋放,不是只有按鈕恢復)", async () => {
    let n = 0;
    const { app, calls } = await start({
      rooms: () => (++n === 1 ? json({ ok: false, error: { code: "INTERNAL" } }, 500)
        : json({ ok: true, data: { roomCode: ROOM.roomCode, room: ROOM, client: CLIENT } })),
    });
    type('input[name="nickname"]', "小明"); type('input[name="pin"]', "73917391");
    submit(); await app.busy;
    expect(calls.rooms.length).toBe(1);
    submit(); await app.busy;
    expect(calls.rooms.length).toBe(2);
    expect(app.screen()).toBe("room");
  });

  it("在房間畫面執行的動作得到 INVALID_TOKEN → 回到登入畫面並顯示固定訊息", async () => {
    const { app } = await start({ resume: () => json({ ok: true, data: { roomCode: ROOM.roomCode, room: ROOM, player: { nickname: "小明" }, client: CLIENT } }) }, { restoreSession: true });
    expect(app.screen()).toBe("room");
    await app.run(async () => ({ ok: false as const, code: "INVALID_TOKEN" as const }));
    expect(app.screen()).toBe("login");
    expect(q('[role="alert"]').textContent).toBe(MESSAGES.errors.INVALID_TOKEN);
  });
});
