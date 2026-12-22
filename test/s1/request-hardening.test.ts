// AC-SEC-12、AC-SESS-11、AC-CONC-02、AC-SEC-14(x-request-id)、AC-VAL-08(S1)。
import { describe, it, expect } from "vitest";
import { post, baseUrl } from "../support/stack";
import { MESSAGE_MAX } from "../../shared/limits";

const counter = async () => ((await (await fetch(`${baseUrl()}/api/v1/_test/counter`)).json()) as any).data.count as number;
const INVALID = { ok: false, error: { code: "INVALID_INPUT" } };

describe("x-request-id(AC-SEC-14)", () => {
  it("每個 /api/* 回應都有 x-request-id,包含成功、業務錯誤、未知路徑與 405", async () => {
    const responses = [
      await fetch(`${baseUrl()}/api/health`),
      await post("/api/v1/_test/fail", { code: "THROTTLED" }),
      await fetch(`${baseUrl()}/api/v1/no-such-endpoint`),
      await fetch(`${baseUrl()}/api/health`, { method: "DELETE" }),
    ];
    for (const res of responses) expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("每個請求的 id 都不同,且不採信客戶端提供的值", async () => {
    const a = await fetch(`${baseUrl()}/api/health`, { headers: { "x-request-id": "attacker-chosen-value" } });
    const b = await fetch(`${baseUrl()}/api/health`);
    expect(a.headers.get("x-request-id")).not.toBe(b.headers.get("x-request-id"));
    expect(a.headers.get("x-request-id")).not.toContain("attacker");
  });
});

describe("嚴格請求驗證(AC-SEC-12)與無副作用(AC-CONC-02)", () => {
  it("合法請求成功,並確實執行處理器", async () => {
    const before = await counter();
    const res = await post("/api/v1/_test/echo", { text: "hello" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { text: "hello" } });
    expect(await counter()).toBe(before + 1);
  });

  const bad: Array<[string, () => Promise<Response>]> = [
    ["未知欄位", () => post("/api/v1/_test/echo", { text: "hi", extra: 1 })],
    ["缺少必要欄位", () => post("/api/v1/_test/echo", {})],
    ["欄位型別錯誤", () => post("/api/v1/_test/echo", { text: 123 })],
    ["JSON 本文是陣列", () => post("/api/v1/_test/echo", [{ text: "hi" }])],
    ["JSON 本文是 null", () => post("/api/v1/_test/echo", null)],
    ["不是 JSON", () => post("/api/v1/_test/echo", null, {}, "this is not json")],
    ["空本文", () => post("/api/v1/_test/echo", null, {}, "")],
    ["錯誤的 Content-Type", () => post("/api/v1/_test/echo", { text: "hi" }, { "content-type": "text/plain" })],
    ["缺少 Content-Type", () => post("/api/v1/_test/echo", { text: "hi" }, { "content-type": null })],
    ["表單 Content-Type", () => post("/api/v1/_test/echo", null, { "content-type": "application/x-www-form-urlencoded" }, "text=hi")],
    ["超大請求(內容本身合法,只是本文超過大小上限)", () => post("/api/v1/_test/echo", null, {}, `{"text":"hi"}${" ".repeat(20_000)}`)],
    ["超大請求(欄位值過長)", () => post("/api/v1/_test/echo", { text: "x".repeat(100_000) })],
    ["超過字數上限一個字元", () => post("/api/v1/_test/echo", { text: "a".repeat(MESSAGE_MAX + 1) })],
  ];
  for (const [name, call] of bad) {
    it(`${name} → 400 INVALID_INPUT,且處理器完全沒有被執行`, async () => {
      const before = await counter();
      const res = await call();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
      expect(await counter()).toBe(before);
    });
  }

  it("AC-VAL-08:剛好上限的輸入被接受(上限共用前端使用的同一個常數)", async () => {
    const res = await post("/api/v1/_test/echo", { text: "a".repeat(MESSAGE_MAX) });
    expect(res.status).toBe(200);
  });

  it("Content-Type 帶 charset 仍被接受", async () => {
    const res = await post("/api/v1/_test/echo", { text: "ok" }, { "content-type": "application/json; charset=utf-8" });
    expect(res.status).toBe(200);
  });

  it("POST 端點用 GET 呼叫 → 405 並告知允許的方法", async () => {
    const res = await fetch(`${baseUrl()}/api/v1/_test/echo`);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });
});

describe("CSRF 防護(AC-SESS-11)", () => {
  const forbidden: Array<[string, Record<string, string | null>]> = [
    ["缺少自訂標頭", { "x-escape-room-client": null }],
    ["自訂標頭值錯誤", { "x-escape-room-client": "other" }],
    ["Origin 不符", { origin: "https://evil.example" }],
    ["缺少 Origin", { origin: null }],
    ["Origin 為 null", { origin: "null" }],
    ["Sec-Fetch-Site 為 cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site 為 same-site", { "sec-fetch-site": "same-site" }],
    ["Sec-Fetch-Site 為 none", { "sec-fetch-site": "none" }],
  ];
  for (const [name, headers] of forbidden) {
    it(`${name} → 拒絕且處理器沒有被執行`, async () => {
      const before = await counter();
      const res = await post("/api/v1/_test/echo", { text: "hi" }, headers);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
      expect(await counter()).toBe(before);
    });
  }

  it("沒有 Sec-Fetch-Site 標頭(非瀏覽器客戶端)但其餘條件齊全 → 接受", async () => {
    const res = await post("/api/v1/_test/echo", { text: "hi" }, { "sec-fetch-site": null });
    expect(res.status).toBe(200);
  });

  it("GET 端點不受 CSRF 檢查(健康檢查不需要自訂標頭)", async () => {
    expect((await fetch(`${baseUrl()}/api/health`)).status).toBe(200);
  });
});
