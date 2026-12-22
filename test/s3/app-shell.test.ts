// @vitest-environment jsdom
// AC-SEC-04、AC-SEC-06、AC-SEC-08、AC-SEC-10、AC-SESS-06(S3):前端殼層的畫面行為。
import { describe, it, expect, beforeEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import { setText, createTextInput, createPinInput } from "../../web/src/dom";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });

const failing = (code: string, extra = "SERVER_TEXT_MUST_NOT_APPEAR") =>
  async () => ({ ok: false as const, code: code as any, _ignored: extra });

describe("錯誤顯示(AC-SEC-08)", () => {
  it("只顯示錯誤碼對映的固定中文,且錯誤區是 role=alert", async () => {
    const app = createApp(root);
    await app.run(failing("RATE_LIMITED"));
    const alert = root.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(MESSAGES.errors.RATE_LIMITED);
    expect(root.textContent).not.toContain("SERVER_TEXT_MUST_NOT_APPEAR");
  });

  it("INVALID_TOKEN 的處理器一律回登入畫面並顯示固定訊息", async () => {
    const app = createApp(root);
    app.goTo("room");
    expect(app.screen()).toBe("room");
    await app.run(failing("INVALID_TOKEN"));
    expect(app.screen()).toBe("login");
    expect(root.querySelector('[role="alert"]')!.textContent).toBe(MESSAGES.errors.INVALID_TOKEN);
  });

  it("其他錯誤不會改變目前畫面", async () => {
    const app = createApp(root);
    app.goTo("room");
    await app.run(failing("THROTTLED"));
    expect(app.screen()).toBe("room");
  });

  it("成功的動作會清除先前的錯誤訊息", async () => {
    const app = createApp(root);
    await app.run(failing("INTERNAL"));
    await app.run(async () => ({ ok: true as const, data: {} }));
    expect(root.querySelector('[role="alert"]')!.textContent).toBe("");
  });
});

describe("純文字渲染(AC-SEC-04)", () => {
  it("含標記字元的文字以純文字原樣顯示,不產生任何子元素", () => {
    const el = document.createElement("div");
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>&amp;';
    setText(el, hostile);
    expect(el.textContent).toBe(hostile);
    expect(el.children.length).toBe(0);
  });
});

describe("輸入欄位(AC-SEC-06)", () => {
  it("文字欄位必須宣告有效的 maxlength,否則建立時就失敗", () => {
    expect(() => createTextInput({ name: "x", label: "x", maxLength: 0 })).toThrow();
    expect(() => createTextInput({ name: "x", label: "x", maxLength: NaN })).toThrow();
    const input = createTextInput({ name: "nickname", label: "暱稱", maxLength: 20 });
    expect(input.input.maxLength).toBe(20);
    expect(input.input.getAttribute("maxlength")).toBe("20");
  });

  it("PIN 欄位向瀏覽器聲明最小與最大位數、數字輸入模式、不自動填入", () => {
    const pin = createPinInput({ name: "pin", label: "PIN", minLength: 4, maxLength: 12 });
    expect(pin.input.getAttribute("minlength")).toBe("4");
    expect(pin.input.getAttribute("maxlength")).toBe("12");
    expect(pin.input.getAttribute("inputmode")).toBe("numeric");
    expect(pin.input.getAttribute("autocomplete")).toBe("off");
    expect(pin.input.type).toBe("password");
  });

  it("每個欄位都有可存取的標籤", () => {
    document.body.innerHTML = "";
    const f = createTextInput({ name: "nickname", label: "暱稱", maxLength: 20 });
    document.body.append(f.wrapper);
    expect(f.wrapper.querySelector("label")!.htmlFor).toBe(f.input.id);
    expect(f.input.id).not.toBe("");
  });
});

describe("殼層結構", () => {
  it("有 aria-live 的狀態區供聊天與公告使用,且每個畫面只有一個 h1", () => {
    const app = createApp(root);
    expect(root.querySelectorAll('[aria-live="polite"]').length).toBeGreaterThanOrEqual(1);
    expect(root.querySelectorAll("h1").length).toBe(1);
    app.goTo("room");
    expect(root.querySelectorAll("h1").length).toBe(1);
  });

  it("切換畫面時把焦點移到新畫面的標題", () => {
    const app = createApp(root);
    app.goTo("room");
    expect(document.activeElement?.tagName).toBe("H1");
    expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
  });
});
