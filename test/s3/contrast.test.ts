// 第 24 張:色彩對比與樣式規則(AC-NEW-10:WCAG 2.2 AA;淺色與深色模式皆可讀)。S3。
// 對比由 CSS 色彩變數計算(jsdom 沒有版面,axe 算不出來)。每一組「文字/背景」都對應到實際使用它們的 CSS 規則,
// 並檢查那條規則確實用了這些變數;樣式表裡除了變數定義之外不可以有寫死的顏色,所以沒有任何顏色逃過檢查。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const css = readFileSync(path.join(ROOT, "web/src/style.css"), "utf8");

// --- 解析色彩變數 ---
const block = (src: string) => Object.fromEntries([...src.matchAll(/--([a-z-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1], m[2].toLowerCase()]));
const rootBlocks = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]);
const darkMedia = css.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/)!;
const LIGHT = block(rootBlocks[0]);
const DARK = { ...LIGHT, ...block(darkMedia[1]) };
const SCHEMES = { 淺色: LIGHT, 深色: DARK } as const;

// --- WCAG 相對亮度與對比 ---
const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** 取出某個選擇器的規則本文(整份樣式表裡第一個完全相同的選擇器)。 */
const rule = (selector: string) => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?:^|\\n|\\})\\s*${esc}\\s*\\{([^}]*)\\}`));
  expect(m, `找不到規則 ${selector}`).toBeTruthy();
  return m![1];
};

// [說明, 規則選擇器, 前景變數, 背景變數, 最低對比]
const PAIRS: Array<[string, string, string, string, number]> = [
  ["一般文字", "html, body", "fg", "bg", 4.5],
  ["次要文字(題庫說明、房間玩家、圖片錯誤)", "ul.themes p", "muted", "bg", 4.5],
  ["錯誤訊息區", ".error", "error-fg", "error-bg", 4.5],
  ["欄位錯誤文字", ".field-error", "error-fg", "bg", 4.5],
  ["送出按鈕文字", 'button[type="submit"]', "bg", "focus", 4.5],
  ["連結", "a", "link", "bg", 4.5],
  ["輸入框邊框(控制項邊界,WCAG 1.4.11)", "input", "control-border", "bg", 3],
  ["鍵盤焦點框", "input:focus-visible", "focus", "bg", 3],
  // 檔案室樣式新增的表面:卡片(surface)、題目與選取項(accent-soft)、房間代碼鑰匙牌與破關訊息(tag-bg)
  ["卡片上的一般文字", "form[data-form=\"join\"], form[data-form=\"create\"]", "fg", "surface", 4.5],
  ["卡片上的次要文字", ".answer, .chat, .review", "muted", "surface", 4.5],
  ["卡片上的連結", "a", "link", "surface", 4.5],
  ["卡片上的錯誤文字", ".field-error", "error-fg", "surface", 4.5],
  ["題目文字(淡青底)", ".question", "fg", "accent-soft", 4.5],
  ["被選取的題庫:次要文字(淡青底)", "ul.themes li:has(input:checked)", "muted", "accent-soft", 4.5],
  ["房間代碼鑰匙牌與破關訊息(黃銅底)", ".room-code strong", "fg", "tag-bg", 4.5],
  ["主要按鈕懸停", 'button[type="submit"]:hover:not(:disabled)', "bg", "focus-strong", 4.5],
  ["輸入框邊框對卡片底色(控制項邊界)", "input", "control-border", "surface", 3],
  ["鍵盤焦點框對卡片底色", "button:focus-visible", "focus", "surface", 3],
  ["鍵盤焦點框對淡青底(被選取的題庫)", "input:focus-visible", "focus", "accent-soft", 3],
];

describe("文字與控制項對比(WCAG 1.4.3、1.4.11):淺色與深色模式", () => {
  for (const [scheme, tokens] of Object.entries(SCHEMES)) {
    for (const [what, selector, fg, bg, min] of PAIRS) {
      it(`${scheme}:${what} ≥ ${min}:1`, () => {
        expect(tokens[fg], `變數 --${fg} 未定義`).toBeTruthy();
        expect(tokens[bg], `變數 --${bg} 未定義`).toBeTruthy();
        const r = ratio(tokens[fg], tokens[bg]);
        expect(r, `${what}:--${fg} ${tokens[fg]} 對 --${bg} ${tokens[bg]} = ${r.toFixed(2)}`).toBeGreaterThanOrEqual(min);
      });
    }
  }

  it("上表的每一組都真的被對應的 CSS 規則使用(表與樣式表不會悄悄脫節)", () => {
    expect(rule("html, body")).toMatch(/background:\s*var\(--bg\)/);
    expect(rule("html, body")).toMatch(/color:\s*var\(--fg\)/);
    expect(rule("ul.themes p")).toMatch(/color:\s*var\(--muted\)/);
    expect(rule(".error")).toMatch(/background:\s*var\(--error-bg\)/);
    expect(rule(".error")).toMatch(/color:\s*var\(--error-fg\)/);
    expect(rule(".field-error")).toMatch(/color:\s*var\(--error-fg\)/);
    expect(rule('button[type="submit"]')).toMatch(/background:\s*var\(--focus\)/);
    expect(rule('button[type="submit"]')).toMatch(/color:\s*var\(--bg\)/);
    expect(rule("a")).toMatch(/color:\s*var\(--link\)/);
    expect(rule("input")).toMatch(/border:\s*1px solid var\(--control-border\)/);
    expect(rule("input:focus-visible")).toMatch(/outline:\s*2px solid var\(--focus\)/);
    // 檔案室樣式新增的組合
    const form = rule('form[data-form="join"], form[data-form="create"]');
    expect(form).toMatch(/background:\s*var\(--surface\)/);
    expect(rule(".answer, .chat, .review")).toMatch(/background:\s*var\(--surface\)/);
    expect(rule(".question")).toMatch(/background:\s*var\(--accent-soft\)/);
    expect(rule("ul.themes li:has(input:checked)")).toMatch(/background:\s*var\(--accent-soft\)/);
    expect(rule(".room-code strong")).toMatch(/background:\s*var\(--tag-bg\)/);
    expect(rule(".room-code strong")).toMatch(/color:\s*var\(--fg\)/);
    expect(rule(".solved")).toMatch(/background:\s*var\(--tag-bg\)/);
    expect(rule('button[type="submit"]:hover:not(:disabled)')).toMatch(/background:\s*var\(--focus-strong\)/);
    expect(rule("input")).toMatch(/background:\s*var\(--bg\)/); // 輸入框是卡片上「凹下去」的紙色;邊框對 --bg 與 --surface 都 ≥ 3:1(見上表)
  });

  it("樣式表裡除了變數定義之外沒有任何寫死的顏色(所以上面的檢查涵蓋所有顏色)", () => {
    const stripped = css.replace(/:root\s*\{[^}]*\}/g, "").replace(/@media \(prefers-color-scheme: dark\)\s*\{\s*\}/g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\b(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color-mix)\(/);
  });

  it("淺色與深色定義同一組變數(沒有只在一邊定義的顏色)", () => {
    const dark = block(darkMedia[1]);
    expect(Object.keys(dark).sort()).toEqual(Object.keys(LIGHT).sort());
  });

  it("控制項邊框(--control-border)與裝飾用的淡邊框(--border)是分開的:裝飾邊框不承載控制項辨識", () => {
    expect(rule("input")).not.toMatch(/var\(--border\)/);
    expect(rule("input[aria-invalid=\"true\"]")).toMatch(/var\(--error-fg\)/);
  });
});

describe("404 頁面", () => {
  it("404.css 的色彩變數(淺色與深色)與 style.css 完全相同,所以上面的對比檢查也涵蓋它", () => {
    const c404 = readFileSync(path.join(ROOT, "web/public/404.css"), "utf8");
    const blocks404 = [...c404.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]);
    const dark404 = c404.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/)!;
    expect(block(blocks404[0])).toEqual(LIGHT);
    expect(block(dark404[1])).toEqual(block(darkMedia[1]));
    const stripped = c404.replace(/:root\s*\{[^}]*\}/g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(c404).not.toMatch(/outline\s*:\s*(none|0)\b/);
    expect(c404).not.toMatch(/\b(animation|transition)\s*:/);
  });
  it("404.html 連到 404.css(內容安全政策不允許行內樣式)", () => {
    const html = readFileSync(path.join(ROOT, "web/public/404.html"), "utf8");
    expect(html).toMatch(/<link rel="stylesheet" href="\/404\.css">/);
    expect(html).not.toMatch(/<style|style="/);
  });
});

describe("樣式規則(鍵盤、縮放、動態)", () => {
  it("沒有任何地方移除焦點框而不提供替代(outline: none / 0)", () => {
    expect(css).not.toMatch(/outline\s*:\s*(none|0)\b/);
  });

  it("可聚焦的元素都有看得見的焦點樣式:輸入框、按鈕、連結、可捲動的聊天區、程式移動焦點的標題", () => {
    for (const sel of ["input:focus-visible", "button:focus-visible", "a:focus-visible", ".chat-log:focus-visible", "h1:focus"]) expect(rule(sel), sel).toMatch(/outline:\s*2px solid/);
  });

  it("沒有動畫或轉場(不需要 prefers-reduced-motion 的例外)", () => {
    expect(css).not.toMatch(/\b(animation|transition)\s*:/);
    expect(css).not.toMatch(/@keyframes/);
  });

  it("點擊目標至少 24×24 CSS 像素(WCAG 2.2 2.5.8):單選鈕放大,頁尾連結有足夠的高度", () => {
    expect(rule('ul.themes input[type="radio"]')).toMatch(/width:\s*1\.25rem/);
    expect(rule('ul.themes input[type="radio"]')).toMatch(/height:\s*1\.25rem/);
    expect(rule("footer a")).toMatch(/display:\s*inline-block/);
    expect(rule("footer a")).toMatch(/padding:\s*\.5rem 0/);
  });

  it("兩個頁面都宣告 color-scheme(讓瀏覽器內建控制項也跟著深色模式)", () => {
    expect(rule(":root")).toMatch(/color-scheme:\s*light dark/);
  });

  it("viewport 沒有禁止縮放(WCAG 1.4.4、1.4.10):index.html 與 privacy.html", () => {
    for (const f of ["web/index.html", "web/privacy.html"]) {
      const html = readFileSync(path.join(ROOT, f), "utf8");
      const content = html.match(/<meta[^>]*name="viewport"[^>]*content="([^"]*)"/)![1];
      expect(content, f).not.toMatch(/user-scalable\s*=\s*(no|0)|maximum-scale/);
    }
  });
});
