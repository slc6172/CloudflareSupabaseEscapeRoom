// @vitest-environment jsdom
// AC-ERR-01(前端對映)、AC-SEC-08、AC-SEC-10(S3):訊息表與 API client。
import { describe, it, expect, vi } from "vitest";
import { ERROR_CODES } from "../../shared/errors";
import { MESSAGES } from "../../web/src/messages";
import { createApi } from "../../web/src/api";

// SPEC §11 的固定訊息(測試裡獨立寫一份)。
const SPEC_MESSAGES: Record<string, string> = {
  INVALID_TOKEN: "已在其他地方登入或連線已失效,請重新輸入暱稱與 PIN。",
  BAD_CREDENTIALS: "暱稱或 PIN 不正確,請再確認一次。",
  ROOM_NOT_FOUND: "找不到這個房間代碼,請確認是否輸入正確。",
  INVALID_INPUT: "輸入格式不正確,請檢查後再試一次。",
  THROTTLED: "嘗試次數過多,請稍後再試。",
  INTERNAL: "系統忙碌,請稍後再試。",
  ROOM_FULL: "這個房間人數已滿。",
  RATE_LIMITED: "操作太頻繁,請稍後再試。",
  CAPACITY: "目前系統額度已滿,請稍後再試。",
  CAPTCHA_REQUIRED: "請先完成人機驗證後再試。",
  UNAVAILABLE: "系統暫時無法使用,請稍後再試。",
};

describe("訊息目錄(AC-SEC-08)", () => {
  it("錯誤訊息表恰好涵蓋伺服端所有錯誤碼", () => {
    expect(Object.keys(MESSAGES.errors).sort()).toEqual([...ERROR_CODES].sort());
  });
  it("每個錯誤碼的固定繁體中文與規格一致", () => {
    expect(MESSAGES.errors).toEqual(SPEC_MESSAGES);
  });
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("API client(AC-SEC-08、AC-SEC-10)", () => {
  it("成功:回傳 data", async () => {
    const api = createApi({ fetch: vi.fn(async () => jsonRes({ ok: true, data: { x: 1 } })) as any });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: true, data: { x: 1 } });
  });

  it("失敗:只取出錯誤碼,忽略伺服端附帶的任何文字", async () => {
    const api = createApi({
      fetch: vi.fn(async () => jsonRes({ ok: false, error: { code: "BAD_CREDENTIALS", message: "Traceback /srv/app.ts" }, stack: "boom" }, 401)) as any,
    });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: false, code: "BAD_CREDENTIALS" });
  });

  it("成功狀態卻不是 JSON(壞掉的回應)→ INTERNAL,不顯示內容", async () => {
    const api = createApi({ fetch: vi.fn(async () => new Response("Traceback at /srv/app.ts:12", { status: 200 })) as any });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: false, code: "INTERNAL" });
  });

  // D68:Worker 自己的回應一定是 JSON 信封;/api 回了「非 JSON 的失敗回應」只可能來自平台
  // (例如 Worker 額度用盡的 Cloudflare 1027 錯誤頁、閘道錯誤)→ 一律當作「暫時無法使用」,而且不顯示任何內容。
  it.each([
    [500, "Traceback at /srv/app.ts:12"],
    [429, "<html><title>Error 1027</title>You have exceeded the daily request limit</html>"],
    [503, "<html>Service Unavailable</html>"],
    [502, ""],
    [404, "not found"],
  ])("失敗狀態 %i 且不是 JSON(平台錯誤頁)→ UNAVAILABLE", async (status, text) => {
    const api = createApi({ fetch: vi.fn(async () => new Response(text, { status })) as any });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: false, code: "UNAVAILABLE" });
    expect(await api.get("/api/v1/x")).toEqual({ ok: false, code: "UNAVAILABLE" });
  });

  it("失敗狀態且是 JSON、但不是規格的錯誤信封 → INTERNAL(不是平台錯誤,也不顯示內容)", async () => {
    const api = createApi({ fetch: vi.fn(async () => jsonRes({ message: "boom" }, 500)) as any });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: false, code: "INTERNAL" });
  });

  it("結果回報鉤子:每個請求恰好回報一次最終結果(成功、錯誤碼、連線失敗、平台錯誤頁)", async () => {
    const seen: unknown[] = [];
    const responses: Array<() => Promise<Response>> = [
      async () => jsonRes({ ok: true, data: { x: 1 } }),
      async () => jsonRes({ ok: false, error: { code: "BAD_CREDENTIALS" } }, 401),
      async () => { throw new TypeError("Failed to fetch"); },
      async () => new Response("<html>1027</html>", { status: 429 }),
    ];
    let i = 0;
    const api = createApi({ fetch: vi.fn(async () => responses[i++]()) as any, onResult: (r) => seen.push(r) });
    for (let n = 0; n < 4; n++) await api.post("/api/v1/x", {});
    expect(seen).toEqual([
      { ok: true, data: { x: 1 } },
      { ok: false, code: "BAD_CREDENTIALS" },
      { ok: false, code: "UNAVAILABLE" },
      { ok: false, code: "UNAVAILABLE" },
    ]);
  });

  it("鉤子丟出例外不影響請求的結果", async () => {
    const api = createApi({ fetch: vi.fn(async () => jsonRes({ ok: true, data: 1 })) as any, onResult: () => { throw new Error("oops"); } });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: true, data: 1 });
  });

  it("伺服端回未知錯誤碼 → INTERNAL(不顯示未知內容)", async () => {
    const api = createApi({ fetch: vi.fn(async () => jsonRes({ ok: false, error: { code: "WEIRD_NEW_CODE" } }, 400)) as any });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: false, code: "INTERNAL" });
  });

  it("連線失敗(fetch 拒絕)→ UNAVAILABLE", async () => {
    const api = createApi({ fetch: vi.fn(async () => { throw new TypeError("Failed to fetch"); }) as any });
    expect(await api.post("/api/v1/x", {})).toEqual({ ok: false, code: "UNAVAILABLE" });
  });

  it("POST 帶 JSON、自訂標頭,且不帶任何憑證類標頭(不存在以暱稱當憑證的狀態)", async () => {
    const f = vi.fn(async () => jsonRes({ ok: true, data: {} }));
    await createApi({ fetch: f as any }).post("/api/v1/x", { a: 1 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/x");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ a: 1 }));
    const h = new Headers(init.headers);
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("x-escape-room-client")).toBe("web");
    expect(h.get("authorization")).toBeNull();
    expect(init.credentials).toBe("same-origin");
  });
});
