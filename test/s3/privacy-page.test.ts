// @vitest-environment jsdom
// 第 24 張:靜態隱私說明頁(SPEC §18)與整頁無外部資源掃描(AC-SEC-05)。S3(frontendStatic)。
import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { buildWeb, readText, walkFiles } from "./build-helper";

const ROOT = path.resolve(__dirname, "../..");
const LIMITS = JSON.parse(readFileSync(path.join(ROOT, "config/limits.json"), "utf8")).limits as Record<string, { value: number }>;
const lim = (k: string) => LIMITS[k].value;

const pageSrc = () => readText(path.join(ROOT, "web/privacy.html"));
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
const page = () => parse(pageSrc());
const bodyText = () => page().body.textContent!.replace(/\s+/g, " ");
const sectionText = (heading: string) => {
  const h2 = [...page().querySelectorAll("h2")].find((h) => h.textContent!.includes(heading));
  expect(h2, `找不到「${heading}」段落`).toBeTruthy();
  const parts: string[] = [];
  for (let n = h2!.nextElementSibling; n && n.tagName !== "H2"; n = n.nextElementSibling) parts.push(n.textContent!);
  return parts.join(" ").replace(/\s+/g, " ");
};

describe("隱私說明頁:結構", () => {
  it("web/privacy.html 存在,是繁體中文、行動版、有標題與 main 地標;h1 只有一個,其下只有 h2", () => {
    expect(existsSync(path.join(ROOT, "web/privacy.html"))).toBe(true);
    const doc = page();
    expect(doc.documentElement.getAttribute("lang")).toBe("zh-Hant");
    expect(doc.querySelector('meta[name="viewport"]')!.getAttribute("content")).toMatch(/width=device-width/);
    expect(doc.title).toContain("隱私說明");
    expect(doc.querySelectorAll("main").length).toBe(1);
    expect(doc.querySelectorAll("h1").length).toBe(1);
    expect(doc.querySelector("h1")!.textContent).toBe("隱私說明");
    expect(doc.querySelectorAll("h3, h4, h5, h6").length).toBe(0);
    expect(doc.querySelectorAll("h2").length).toBeGreaterThanOrEqual(5);
  });

  it("是純靜態頁:沒有 script、沒有行內樣式或事件處理、沒有 iframe 與表單;只連到本站(回首頁)", () => {
    const doc = page();
    expect(doc.querySelectorAll("script, iframe, form, object, embed").length).toBe(0);
    for (const el of doc.querySelectorAll("*")) {
      expect(el.hasAttribute("style"), `<${el.tagName.toLowerCase()}> 不可有 style 屬性(內容安全政策)`).toBe(false);
      for (const a of el.getAttributeNames()) expect(a.startsWith("on"), `${a}`).toBe(false);
    }
    const links = [...doc.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toContain("/");
    for (const l of links) expect(l, "連結只能是本站路徑").toMatch(/^\/(?!\/)/);
  });

  it("整頁沒有任何外部網址(沒有 http、https、協定相對位址);樣式表是本站的相對路徑", () => {
    const src = pageSrc();
    expect(src).not.toMatch(/https?:\/\//);
    expect(src).not.toMatch(/(["'(=\s])\/\/[a-z0-9.-]+\.[a-z]/i);
    expect(src).not.toMatch(/@import|font-family/);
    const sheets = [...page().querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute("href"));
    expect(sheets.length).toBe(1);
    expect(sheets[0]).toMatch(/^\/src\/style\.css$/);
  });
});

describe("隱私說明頁:內容與 SPEC §18 一致", () => {
  it("收集什麼:暱稱、PIN(只存加鹽雜湊)、聊天訊息與進度、安全事件;不保存輸入的答案", () => {
    const t = sectionText("收集什麼");
    for (const s of ["暱稱", "PIN", "加鹽", "雜湊", "聊天訊息", "進度", "安全事件", "房間代碼"]) expect(t, s).toContain(s);
    expect(t).toMatch(/答案本身不會被保存|不會保存你輸入的答案/);
    expect(t).toMatch(/不會以明文保存/);
  });

  it("IP:不保存原始 IP,只存每月更換密鑰的雜湊截斷值", () => {
    const t = sectionText("IP");
    expect(t).toMatch(/不(會)?(保存|儲存)[^。]*原始 ?IP/);
    expect(t).toContain("每月");
    expect(t).toContain("雜湊");
    expect(t).toContain("截斷");
  });

  it("Cookie:只有一個必要的工作階段 Cookie;HttpOnly、只走加密連線;沒有追蹤 Cookie;有效期與設定一致", () => {
    const t = sectionText("Cookie");
    expect(t).toContain("__Host-session");
    expect(t).toContain("HttpOnly");
    expect(t).toMatch(/沒有(任何)?追蹤/);
    expect(t).toContain(`${lim("session_idle_hours")} 小時`);
    expect(t).toContain(`${lim("session_absolute_days")} 天`);
  });

  it("保存多久:數字與設定的預設值一致(房間、空房間、安全事件、即時推送暫存約 3 天)", () => {
    const t = sectionText("保存多久");
    // 逐項比對:房間與安全事件預設都是 30 天,整段比對分不出是哪一項。
    const h2 = [...page().querySelectorAll("h2")].find((h) => h.textContent!.includes("保存多久"))!;
    const items = [...h2.nextElementSibling!.querySelectorAll("li")].map((li) => li.textContent!.replace(/\s+/g, " "));
    const item = (start: string) => { const x = items.find((s) => s.startsWith(start)); expect(x, `找不到「${start}」項`).toBeTruthy(); return x!; };
    expect(item("房間")).toContain(`超過 ${lim("room_cleanup_days")} 天沒有任何互動`);
    expect(item("房間")).toContain(`${lim("empty_room_cleanup_hours")} 小時後自動刪除`);
    expect(item("安全事件")).toBe(`安全事件:${lim("security_events_retention_days")} 天。`);
    expect(t).toContain("realtime.messages");
    expect(t).toMatch(/約 ?3 天/);
    expect(t).toMatch(/聊天/);
  });

  it("與誰共用:不出售、不共享;第三方只有 Cloudflare 與 Supabase;不使用分析、廣告、追蹤與第三方字型", () => {
    const t = sectionText("共用");
    expect(t).toMatch(/不(會)?出售/);
    expect(t).toContain("Cloudflare");
    expect(t).toContain("Supabase");
    expect(t).toMatch(/Turnstile/);
    expect(t).toMatch(/沒有其他第三方|除此之外沒有/);
    const all = bodyText();
    expect(all).toMatch(/不使用[^。]*分析/);
    expect(all).toMatch(/第三方字型/);
    for (const other of ["Google", "Facebook", "Meta", "Amazon", "Microsoft", "Twitter", "Sentry", "Mixpanel"]) expect(all, other).not.toContain(other);
  });

  it("提醒:房間內的人看得到暱稱與聊天(請勿放個資);共用網路的人共用同一個 IP 雜湊", () => {
    const t = sectionText("提醒");
    expect(t).toMatch(/看得到/);
    expect(t).toMatch(/個人資料|真實姓名/);
    expect(t).toMatch(/同一個網路|共用/);
  });
});

describe("首頁有隱私說明的連結", () => {
  it("index.html 的 footer 有連到 /privacy 的連結,文字是「隱私說明」;footer 在 #app 之外(沒有 JavaScript 也看得到)", () => {
    const doc = parse(readText(path.join(ROOT, "web/index.html")));
    const a = doc.querySelector('footer a[href="/privacy"]');
    expect(a, "footer 內找不到 /privacy 連結").toBeTruthy();
    expect(a!.textContent).toBe("隱私說明");
    expect(doc.querySelector("#app")!.contains(a!)).toBe(false);
  });
});

describe("建置結果(AC-SEC-05 整頁掃描)", () => {
  let out: string;
  beforeAll(() => { out = buildWeb(); }, 120000);

  it("建置輸出有 index.html 與 privacy.html;privacy.html 沒有 script,樣式表存在且是本站路徑", () => {
    expect(existsSync(path.join(out, "index.html"))).toBe(true);
    expect(existsSync(path.join(out, "privacy.html"))).toBe(true);
    const doc = parse(readText(path.join(out, "privacy.html")));
    expect(doc.querySelectorAll("script").length).toBe(0);
    const sheets = [...doc.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute("href")!);
    expect(sheets.length).toBe(1);
    expect(sheets[0]).toMatch(/^\/assets\/[^/]+\.css$/);
    expect(existsSync(path.join(out, sheets[0]))).toBe(true);
  });

  it("所有建置出的 HTML 與 CSS:沒有任何外部主機資源、沒有協定相對位址、沒有 CSS 匯入", () => {
    for (const f of walkFiles(out).filter((x) => /\.(html|css)$/.test(x))) {
      const src = readText(f);
      if (f.endsWith(".html")) {
        for (const el of parse(src).querySelectorAll("[src], [href], [action], [srcset], [poster], [data]"))
          for (const a of ["src", "href", "action", "poster", "data"]) {
            const v = el.getAttribute(a);
            if (v) expect(v, `${path.basename(f)} <${el.tagName.toLowerCase()} ${a}>`).toMatch(/^(\/(?!\/)|#|\.\/)/);
          }
      }
      expect(src, f).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
      expect(src, f).not.toMatch(/@import/);
    }
  });

  it("建置出的 CSS 的 font-family 全為系統字型堆疊", () => {
    // 壓縮器會去掉引號,所以比對時統一去引號。
    const allowed = new Set(["system-ui", "-apple-system", "Segoe UI", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", "sans-serif", "monospace", "ui-monospace", "inherit"]);
    let n = 0;
    for (const f of walkFiles(out).filter((x) => x.endsWith(".css"))) {
      for (const m of readText(f).matchAll(/font-family\s*:\s*([^;}]+)/g)) {
        n++;
        for (const fam of m[1].split(",").map((s) => s.trim().replace(/["']/g, ""))) expect(allowed.has(fam), `${fam} 不是系統字型`).toBe(true);
      }
    }
    expect(n).toBeGreaterThan(0);
  });
});
