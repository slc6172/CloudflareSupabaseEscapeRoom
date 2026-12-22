import { describe, it, expect } from "vitest";
import { baseUrl, stopRest, startRest } from "../support/stack";

describe("健康檢查(S1)", () => {
  it("GET /api/health 成功,且回應不含任何敏感資訊", async () => {
    const res = await fetch(`${baseUrl()}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("資料庫不可用時回 503 與 ok:false(保活要真的碰到資料庫才有意義)", async () => {
    stopRest();
    try {
      const res = await fetch(`${baseUrl()}/api/health`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false });
    } finally {
      startRest();
    }
  });
});
