// AC-ERR-01、02、04(S1):錯誤碼集合、HTTP 狀態對映、未預期例外只呈現為 INTERNAL。
import { describe, it, expect } from "vitest";
import { post, baseUrl } from "../support/stack";
import { ERROR_CODES } from "../../shared/errors";

// SPEC §11 的對映表(測試裡獨立寫一份,不從實作匯入)。
const SPEC_TABLE: Record<string, number> = {
  INVALID_TOKEN: 401, BAD_CREDENTIALS: 401, ROOM_NOT_FOUND: 404, INVALID_INPUT: 400,
  THROTTLED: 429, INTERNAL: 500, ROOM_FULL: 409, RATE_LIMITED: 429,
  CAPACITY: 503, CAPTCHA_REQUIRED: 403, UNAVAILABLE: 503,
};

describe("錯誤契約(S1)", () => {
  it("AC-ERR-01:錯誤碼集合恰為規格定義的 11 個", () => {
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(SPEC_TABLE).sort());
  });

  it("AC-ERR-04:每個錯誤碼的 HTTP 狀態與規格一致,錯誤碼放在 JSON 本文", async () => {
    for (const [code, status] of Object.entries(SPEC_TABLE)) {
      const res = await post("/api/v1/_test/fail", { code });
      expect(res.status, code).toBe(status);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      expect(await res.json(), code).toEqual({ ok: false, error: { code } });
    }
  });

  it("AC-ERR-02:未預期的例外只呈現為 INTERNAL,不含任何內部細節", async () => {
    const res = await post("/api/v1/_test/boom", {});
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: { code: "INTERNAL" } });
    expect(text).not.toContain("SECRET_INTERNAL_PATH");
    expect(text).not.toContain("at ");
  });

  it("AC-ERR-01:建構未知錯誤碼是程式錯誤,立即失敗(對外只呈現為 INTERNAL)", async () => {
    const res = await post("/api/v1/_test/fail-raw", { code: "NOT_A_REAL_CODE" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INTERNAL" } });
  });

  it("未知的 /api 路徑:HTTP 400 與 INVALID_INPUT,不洩漏路由資訊", async () => {
    const res = await fetch(`${baseUrl()}/api/v1/no-such-endpoint`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_INPUT" } });
  });
});
