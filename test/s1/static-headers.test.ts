import { describe, it, expect } from "vitest";
import { baseUrl } from "../support/stack";

describe("靜態頁的安全標頭與 Worker 邊界(S1)", () => {
  it("首頁可存取,並帶有嚴格 CSP 與其他安全標頭", async () => {
    const res = await fetch(`${baseUrl()}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("strict-transport-security")).toMatch(/max-age=\d{8,}/);
    const pp = res.headers.get("permissions-policy") ?? "";
    for (const f of ["camera", "microphone", "geolocation"]) expect(pp).toContain(`${f}=()`);
  });

  it("CSP 只多允許 Cloudflare Turnstile 的挑戰網域(腳本與 iframe),沒有其他外部來源、沒有萬用字元", async () => {
    const res = await fetch(`${baseUrl()}/`);
    const csp = res.headers.get("content-security-policy") ?? "";
    const hosts = [...csp.matchAll(/https?:\/\/[^\s;]+/g)].map((m) => m[0]);
    expect(new Set(hosts)).toEqual(new Set(["https://challenges.cloudflare.com"]));
    expect(csp).toMatch(/script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(csp).toMatch(/frame-src https:\/\/challenges\.cloudflare\.com/);
    expect(csp).not.toMatch(/\*/);
    // 即時推送的 WebSocket 來源:原始檔只有佔位符(部署時由 deploy.yml 換成自己的專案),不是萬用字元也不是別人的專案
    const wss = [...csp.matchAll(/wss:\/\/[^\s;]+/g)].map((m) => m[0]);
    expect(wss).toEqual(["wss://SUPABASE_PROJECT_REF.supabase.co"]);
    expect(csp).toMatch(/connect-src 'self' wss:\/\/SUPABASE_PROJECT_REF\.supabase\.co;/);
    // 其他指令仍然嚴格:連線、圖片、樣式只允許本站
    for (const d of ["connect-src 'self'", "img-src 'self'", "style-src 'self'", "frame-ancestors 'none'", "default-src 'none'"]) expect(csp).toContain(d);
  });
});
