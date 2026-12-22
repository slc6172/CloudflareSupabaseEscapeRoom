// AC-SEC-04、05、10(frontendStatic)與前端大小預算(SPEC §14):掃描前端原始碼與建置結果。
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { buildWeb } from "./build-helper";

const ROOT = path.resolve(__dirname, "../..");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
const srcFiles = () => {
  expect(existsSync(path.join(ROOT, "web/src")), "web/src 不存在").toBe(true);
  const files = walk(path.join(ROOT, "web/src")).concat(path.join(ROOT, "web/index.html"), path.join(ROOT, "web/privacy.html"));
  expect(files.length).toBeGreaterThan(3);
  return files;
};
const text = (f: string) => readFileSync(f, "utf8");

describe("前端靜態規則", () => {
  it("全頁不使用任何會解析標記或執行字串的接點", () => {
    const banned = /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|srcdoc|setAttribute\(\s*["']on/;
    for (const f of srcFiles()) expect(text(f), f).not.toMatch(banned);
  });

  it("不載入外部主機資源:唯一的外部網址是 Cloudflare Turnstile 的官方腳本(且只出現在 turnstile.ts);沒有協定相對位址、沒有 CSS 匯入", () => {
    const ALLOWED = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    for (const f of srcFiles()) {
      const urls = text(f).match(/https?:\/\/[^\s"'`)]+/g) ?? [];
      for (const u of urls) {
        expect(u, f).toBe(ALLOWED);
        expect(f.endsWith("turnstile.ts"), `${f} 不該有外部網址`).toBe(true);
      }
      expect(text(f), f).not.toMatch(/(["'(=\s])\/\/[a-z0-9.-]+\.[a-z]/i);
      expect(text(f), f).not.toMatch(/@import/);
    }
  });

  it("所有 font-family 都是系統字型堆疊", () => {
    const decls: string[] = [];
    for (const f of srcFiles().filter((x) => x.endsWith(".css"))) {
      for (const m of text(f).matchAll(/font-family\s*:\s*([^;}]+)/g)) decls.push(m[1].trim());
    }
    expect(decls.length).toBeGreaterThan(0);
    const allowed = new Set(["system-ui", "-apple-system", "'Segoe UI'", "'Noto Sans TC'", "'PingFang TC'", "'Microsoft JhengHei'", "sans-serif", "monospace", "ui-monospace", "inherit"]);
    for (const d of decls) for (const fam of d.split(",").map((s) => s.trim())) expect(allowed.has(fam), `${fam} 不是系統字型`).toBe(true);
  });

  it("不使用瀏覽器儲存或 cookie 存放憑證(AC-SEC-10:沒有以暱稱當憑證的狀態)", () => {
    for (const f of srcFiles()) expect(text(f), f).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB/);
  });

  it("不使用 service worker(SPEC §14:不做 PWA)", () => {
    for (const f of srcFiles()) expect(text(f), f).not.toMatch(/serviceWorker/);
  });

  it("index.html:繁體中文、行動版 viewport、模組腳本為本站相對路徑", () => {
    const html = text(path.join(ROOT, "web/index.html"));
    expect(html).toMatch(/<html[^>]*lang="zh-Hant"/);
    expect(html).toMatch(/<meta[^>]*name="viewport"[^>]*width=device-width/);
    expect(html).toMatch(/<script[^>]*type="module"[^>]*src="\/src\/main\.ts"/);
    expect(html).toMatch(/<noscript>/);
  });

  it("建置後的 JS 與 CSS 壓縮(gzip)合計約 30 KB 內(每次測試都重新建置,量到的是目前的原始碼)", () => {
    const dist = path.join(buildWeb(), "assets");
    expect(existsSync(dist), "建置輸出沒有 assets").toBe(true);
    const files = readdirSync(dist).filter((f) => /\.(js|css)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const total = files.reduce((n, f) => n + gzipSync(readFileSync(path.join(dist, f))).length, 0);
    expect(total, `gzip 合計 ${total} 位元組`).toBeLessThan(30 * 1024);
  }, 120000);
});
