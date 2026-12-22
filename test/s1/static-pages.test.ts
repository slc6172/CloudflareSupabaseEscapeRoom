// 第 24 張:靜態頁在真實的 Workers 靜態資產服務上的行為(隱私說明頁、404、安全標頭)。S1。
// 把「建置後的前端」放進額外啟動的 wrangler dev(--assets 指到暫存資料夾),不依賴根目錄 dist 是否最新。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startExtraWorker } from "../support/stack";
import { buildWeb } from "../s3/build-helper";

let w: { url: string; stop: () => void };
beforeAll(async () => { w = await startExtraWorker(8951, [], ["--assets", buildWeb()]); }, 180000);
afterAll(() => { w?.stop(); });

describe("隱私說明頁(/privacy)", () => {
  it("/privacy 直接回 200 的 HTML:繁體中文、標題是「隱私說明」", async () => {
    const res = await fetch(`${w.url}/privacy`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toContain('lang="zh-Hant"');
    expect(html).toContain("<h1>隱私說明</h1>");
  });

  it("/privacy.html 不會是 404(直接回 200,或轉址到 /privacy)", async () => {
    const res = await fetch(`${w.url}/privacy.html`, { redirect: "manual" });
    if (res.status !== 200) { expect([301, 302, 307, 308]).toContain(res.status); expect(res.headers.get("location")).toMatch(/\/privacy\/?$/); }
  });

  it("頁面的樣式表是本站的資源且載得到(CSP 是 style-src 'self',不能是行內樣式)", async () => {
    const html = await (await fetch(`${w.url}/privacy`)).text();
    const href = html.match(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/)![1];
    expect(href).toMatch(/^\/assets\/.+\.css$/);
    const css = await fetch(`${w.url}${href}`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/text\/css/);
    expect(await css.text()).toContain("--control-border");
  });

  it("安全標頭:內容安全政策不允許任何外部來源載入到隱私頁(沒有 script-src 以外的外部主機、沒有 unsafe-inline)", async () => {
    const res = await fetch(`${w.url}/privacy`);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("首頁與找不到頁面", () => {
  it("首頁有連到 /privacy 的頁尾連結", async () => {
    const html = await (await fetch(`${w.url}/`)).text();
    expect(html).toMatch(/<footer>\s*<a href="\/privacy">隱私說明<\/a>\s*<\/footer>/);
  });

  it("不存在的路徑回 404,內容是找不到頁面(不是首頁),且不經過 Worker 的 /api", async () => {
    const res = await fetch(`${w.url}/no-such-page`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("找不到頁面");
  });
});
