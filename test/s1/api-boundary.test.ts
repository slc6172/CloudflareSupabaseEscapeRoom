import { describe, it, expect } from "vitest";
import { baseUrl } from "../support/stack";

describe("/api/* 的邊界行為(S1)", () => {
  it("所有 /api/* 回應都不可被快取,並禁止內容嗅探", async () => {
    for (const p of ["/api/health", "/api/does-not-exist"]) {
      const res = await fetch(`${baseUrl()}${p}`);
      expect(res.headers.get("cache-control"), p).toBe("no-store");
      expect(res.headers.get("x-content-type-options"), p).toBe("nosniff");
    }
  });

  it("只允許 GET 與 POST,其他方法被拒絕且告知允許的方法", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${baseUrl()}/api/health`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow"), method).toBe("GET, POST");
    }
  });
});
