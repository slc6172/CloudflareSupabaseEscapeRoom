// @vitest-environment jsdom
// Turnstile 載入器(第 11 張)。真實的 Cloudflare 腳本在容器內無法載入,這裡用假的 turnstile API 驗證載入器的行為。
import { describe, it, expect, vi } from "vitest";
import { createTurnstile, TURNSTILE_SCRIPT } from "../../web/src/turnstile";

function fakeApi() {
  const state: { opts?: any; resets: number; executes: number; removes: number } = { resets: 0, executes: 0, removes: 0 };
  const api = {
    render: vi.fn((_el: unknown, opts: any) => { state.opts = opts; return "widget-1"; }),
    execute: vi.fn(() => { state.executes++; }),
    reset: vi.fn(() => { state.resets++; }),
    remove: vi.fn(() => { state.removes++; }),
  };
  return { api, state };
}

describe("沒有設定網站金鑰", () => {
  it("回傳空 token,不載入任何外部腳本(讓伺服端回 CAPTCHA_REQUIRED)", async () => {
    const loadScript = vi.fn(async () => {});
    const get = createTurnstile({ siteKey: "", loadScript, getApi: () => undefined, doc: document });
    expect(await get()).toBe("");
    expect(loadScript).not.toHaveBeenCalled();
  });
  it("undefined 也一樣", async () => {
    const get = createTurnstile({ siteKey: undefined, loadScript: async () => {}, getApi: () => undefined, doc: document });
    expect(await get()).toBe("");
  });
});

describe("有網站金鑰", () => {
  it("載入固定的 Cloudflare 腳本網址一次,以 execute 模式渲染,回傳 callback 給的 token", async () => {
    const { api, state } = fakeApi();
    const loadScript = vi.fn(async () => {});
    const get = createTurnstile({ siteKey: "SITE", loadScript, getApi: () => api as any, doc: document });
    const p = get();
    await new Promise((r) => setTimeout(r, 0));
    expect(loadScript).toHaveBeenCalledWith(TURNSTILE_SCRIPT);
    expect(state.opts.sitekey).toBe("SITE");
    expect(state.opts.execution).toBe("execute");
    state.opts.callback("TOKEN-1");
    expect(await p).toBe("TOKEN-1");
  });

  it("腳本網址是 Cloudflare 官方的固定網址", () => {
    expect(TURNSTILE_SCRIPT).toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
  });

  it("token 是一次性的:第二次呼叫會先重設元件、重新取得,不重複載入腳本", async () => {
    const { api, state } = fakeApi();
    const loadScript = vi.fn(async () => {});
    const get = createTurnstile({ siteKey: "SITE", loadScript, getApi: () => api as any, doc: document });
    const p1 = get(); await new Promise((r) => setTimeout(r, 0)); state.opts.callback("T1"); expect(await p1).toBe("T1");
    const p2 = get(); await new Promise((r) => setTimeout(r, 0)); state.opts.callback("T2"); expect(await p2).toBe("T2");
    expect(loadScript).toHaveBeenCalledTimes(1);
    expect(state.resets).toBeGreaterThanOrEqual(1);
  });

  it("error-callback 或 expired-callback → 空 token", async () => {
    for (const cb of ["error-callback", "expired-callback"]) {
      const { api, state } = fakeApi();
      const get = createTurnstile({ siteKey: "SITE", loadScript: async () => {}, getApi: () => api as any, doc: document });
      const p = get(); await new Promise((r) => setTimeout(r, 0));
      state.opts[cb]();
      expect(await p, cb).toBe("");
    }
  });

  it("腳本載入失敗(例如被擋下)→ 空 token,不丟例外", async () => {
    const get = createTurnstile({ siteKey: "SITE", loadScript: async () => { throw new Error("blocked"); }, getApi: () => undefined, doc: document });
    expect(await get()).toBe("");
  });

  it("逾時 → 空 token", async () => {
    const { api } = fakeApi(); // 從不呼叫 callback
    const get = createTurnstile({ siteKey: "SITE", loadScript: async () => {}, getApi: () => api as any, doc: document, timeoutMs: 50 });
    expect(await get()).toBe("");
  });

  it("載入後 turnstile API 仍不存在 → 空 token", async () => {
    const get = createTurnstile({ siteKey: "SITE", loadScript: async () => {}, getApi: () => undefined, doc: document, timeoutMs: 50 });
    expect(await get()).toBe("");
  });
});

describe("變異檢查補強(階段 4)", () => {
  it("腳本第一次載入失敗後,下次呼叫會重新載入並取得 token(不會永遠失敗)", async () => {
    const { api, state } = fakeApi();
    let n = 0;
    const loadScript = vi.fn(async () => { if (++n === 1) throw new Error("blocked"); });
    const get = createTurnstile({ siteKey: "SITE", loadScript, getApi: () => api as any, doc: document });
    expect(await get()).toBe("");
    const p = get(); await new Promise((r) => setTimeout(r, 0));
    state.opts.callback("T-RETRY");
    expect(await p).toBe("T-RETRY");
    expect(loadScript).toHaveBeenCalledTimes(2);
  });
});
