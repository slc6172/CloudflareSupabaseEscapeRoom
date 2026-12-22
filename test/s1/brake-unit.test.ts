// 第 21 張:煞車模組(src/worker/brake.ts)的單元測試。不經 HTTP:wrangler dev 會自己補上 cf-connecting-ip,
// 「取不到 IP」「綁定壞掉」這些路徑只能這樣測。
import { describe, it, expect, vi } from "vitest";
import { isBraked, brakeKey, type RateLimitBinding } from "../../src/worker/brake";
import type { Env } from "../../src/worker/gateway";

const SECRET = "unit-test-ip-hash-secret-0123456789abcdef";
const req = (ip?: string) => new Request("https://x.test/api/v1/rooms", { method: "POST", headers: ip ? { "cf-connecting-ip": ip } : {} });
const env = (binding: RateLimitBinding | undefined, extra: Partial<Env> = {}) => ({ API_LIMITER: binding, IP_HASH_SECRET: SECRET, ...extra }) as unknown as Env;
const binding = (success: boolean) => { const limit = vi.fn(async (_o: { key: string }) => ({ success })); return { limit, b: { limit } as RateLimitBinding }; };

describe("key 只放 IP 雜湊", () => {
  it("有 IP 與密鑰:key 是 16 位十六進位,不含原始 IP;同一個 IP 同一個 key、不同 IP 不同 key", async () => {
    const a = await brakeKey({ request: req("203.0.113.9"), env: env(undefined) });
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toContain("203.0.113.9");
    expect(await brakeKey({ request: req("203.0.113.9"), env: env(undefined) })).toBe(a);
    expect(await brakeKey({ request: req("203.0.113.10"), env: env(undefined) })).not.toBe(a);
  });
  it("取不到 IP:共用固定 key,而且仍然呼叫綁定(不會因為沒有 IP 就繞過煞車)", async () => {
    const { limit, b } = binding(true);
    expect(await isBraked(req(), env(b), "API_LIMITER", "rid")).toBe(false);
    expect(limit).toHaveBeenCalledTimes(1);
    expect(limit.mock.calls[0][0]).toEqual({ key: "no-ip" });
  });
  it("沒有 IP_HASH_SECRET:不會把原始 IP 當 key,改用固定 key", async () => {
    const { limit, b } = binding(true);
    await isBraked(req("203.0.113.9"), env(b, { IP_HASH_SECRET: undefined }), "API_LIMITER", "rid");
    expect(limit.mock.calls[0][0]).toEqual({ key: "no-ip" });
  });
});

describe("判斷", () => {
  it("綁定說不成功 → 擋下;成功 → 放行", async () => {
    expect(await isBraked(req("203.0.113.9"), env(binding(false).b), "API_LIMITER", "rid")).toBe(true);
    expect(await isBraked(req("203.0.113.9"), env(binding(true).b), "API_LIMITER", "rid")).toBe(false);
  });
  it("失敗開放:綁定不存在、或呼叫時丟出例外 → 放行(煞車壞掉不該讓遊戲跟著壞)", async () => {
    expect(await isBraked(req("203.0.113.9"), env(undefined), "API_LIMITER", "rid")).toBe(false);
    const broken = { limit: async () => { throw new Error("binding down"); } } as RateLimitBinding;
    expect(await isBraked(req("203.0.113.9"), env(broken), "API_LIMITER", "rid")).toBe(false);
  });
  it("DISABLE_RATE_LIMIT=1(只給測試):不呼叫綁定、一律放行", async () => {
    const { limit, b } = binding(false);
    expect(await isBraked(req("203.0.113.9"), env(b, { DISABLE_RATE_LIMIT: "1" }), "API_LIMITER", "rid")).toBe(false);
    expect(limit).not.toHaveBeenCalled();
  });
  it("依名稱使用對應的綁定", async () => {
    const api = binding(true), create = binding(false);
    const e = { API_LIMITER: api.b, CREATE_LIMITER: create.b, IP_HASH_SECRET: SECRET } as unknown as Env;
    expect(await isBraked(req("203.0.113.9"), e, "CREATE_LIMITER", "rid")).toBe(true);
    expect(create.limit).toHaveBeenCalledTimes(1);
    expect(api.limit).not.toHaveBeenCalled();
  });
});
