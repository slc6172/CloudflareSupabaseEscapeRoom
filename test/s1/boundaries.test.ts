import { describe, it, expect } from "vitest";
import { baseUrl, restUrl, anonJwt } from "../support/stack";

describe("公開面的邊界(S1)", () => {
  it("非 /api/* 的路徑由靜態資產處理,不會進入 Worker", async () => {
    const res = await fetch(`${baseUrl()}/no-such-page`);
    expect(res.status).toBe(404);
    // 若這個請求進了 Worker,會得到 Worker 的 JSON 404。
    expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
  });

  it("以 anon 身分直打 RPC 被拒絕(預設拒絕:RPC 只授權給 service_role)", async () => {
    const res = await fetch(`${restUrl()}/rpc/health_ping`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: anonJwt(), authorization: `Bearer ${anonJwt()}` },
      body: "{}",
    });
    expect([401, 403, 404]).toContain(res.status);
    expect(await res.text()).not.toBe("true");
  });
});
