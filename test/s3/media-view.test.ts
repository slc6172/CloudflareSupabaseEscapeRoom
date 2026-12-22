// @vitest-environment jsdom
// 第 19 張(階段 5):前端圖片。S3。
// AC-SEC-07:圖片帶不傳送來源的參照政策;位址只在單一輔助函式指派、且只允許本站路徑;換關與回顧遵守同一規則。
// 另:題目沒有附圖時不出現破圖;圖片有替代文字;載入失敗時以文字(替代文字)取代,不留破圖。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createApp, type App } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const A = "/media/" + "a".repeat(32) + ".png", B = "/media/" + "b".repeat(32) + ".jpg", C = "/media/" + "c".repeat(32) + ".webp";
const img = (p: string, alt: string, extra: Record<string, unknown> = {}) => ({ kind: "image", path: p, alt, width: 400, height: 300, ...extra });
const room = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABCD2345", theme: { id: "castle", name: "古堡驚魂" }, status: "active", progress: 1, total: 3,
  question: "看圖回答", lastSeq: 0, solvedStages: [], media: [img(A, "一把生鏽的鑰匙")], ...over,
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 7 };
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const imgs = (scope: ParentNode = root) => [...scope.querySelectorAll<HTMLImageElement>("img")];

function start(r: Record<string, unknown>, handlers: { sync?: () => unknown; review?: (b: any) => unknown } = {}): App {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    await Promise.resolve();
    if (url === "/themes.json") return json([]);
    if (url === "/api/v1/sync") return json({ ok: true, data: handlers.sync ? handlers.sync() : { room: r, events: [], lastSeq: 0, hasMore: false } });
    if (url === "/api/v1/stage-review") return json({ ok: true, data: handlers.review!(JSON.parse(String(init!.body))) });
    throw new Error("unexpected " + url);
  });
  const app = createApp(root, { fetch: f as unknown as typeof fetch });
  app.showRoom(r as any, CLIENT as any, "Alice");
  return app;
}

describe("題目圖片的顯示", () => {
  it("有附圖:img 帶替代文字、不傳送來源的參照政策、本站路徑、寬高、非同步解碼;在題目下面", async () => {
    start(room()); await flush();
    const [im] = imgs();
    expect(imgs().length).toBe(1);
    expect(im.getAttribute("alt")).toBe("一把生鏽的鑰匙");
    expect(im.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(im.getAttribute("src")).toBe(A);
    expect(im.getAttribute("width")).toBe("400");
    expect(im.getAttribute("height")).toBe("300");
    expect(im.getAttribute("decoding")).toBe("async");
    expect(im.hasAttribute("crossorigin")).toBe(false);
    // 在房間內容裡,且在題目之後
    const body = root.querySelector(".room")!;
    expect(body.contains(im)).toBe(true);
    expect(body.querySelector(".question")!.compareDocumentPosition(im) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it("多張圖依序顯示", async () => {
    start(room({ media: [img(A, "第一張"), img(B, "第二張"), img(C, "第三張")] })); await flush();
    expect(imgs().map((i) => i.getAttribute("alt"))).toEqual(["第一張", "第二張", "第三張"]);
    expect(imgs().map((i) => i.getAttribute("src"))).toEqual([A, B, C]);
  });
  it("沒有附圖(空陣列、沒有 media 欄位、null):沒有 img、沒有空的圖片容器(不會有破圖)", async () => {
    for (const media of [[], undefined, null]) {
      document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!;
      start(room({ media })); await flush();
      expect(imgs().length).toBe(0);
      expect(root.querySelector('[data-role="media"]')).toBeNull();
    }
  });
  it("破關後沒有題目,也沒有圖", async () => {
    start(room({ status: "solved", question: null, progress: 4, media: [] })); await flush();
    expect(imgs().length).toBe(0);
  });
  it("只允許本站的 /media/<32 位十六進位>.<png|jpg|webp>:其他位址一律不顯示(不留破圖)", async () => {
    const bad = [
      "https://evil.example/x.png", "//evil.example/x.png", "http://localhost/media/" + "a".repeat(32) + ".png", "data:image/png;base64,AAAA", "javascript:alert(1)",
      "/api/v1/answer", "/media/../secret.png", "/media/" + "a".repeat(31) + ".png", "/media/" + "A".repeat(32) + ".png", "/media/" + "a".repeat(32) + ".svg",
      "/media/" + "a".repeat(32) + ".gif", "/media/" + "a".repeat(32) + ".png?x=1", "/media/" + "a".repeat(32) + ".png#f", "media/" + "a".repeat(32) + ".png", "/media/x/" + "a".repeat(32) + ".png", "", "\\\\evil\\x.png",
    ];
    start(room({ media: [...bad.map((p) => img(p, "壞的")), img(B, "好的")] })); await flush();
    expect(imgs().map((i) => i.getAttribute("src"))).toEqual([B]);
  });
  it("kind 不是 image(audio、video)的項目不顯示", async () => {
    start(room({ media: [img(A, "聲音", { kind: "audio" }), img(B, "影片", { kind: "video" }), img(C, "圖")] })); await flush();
    expect(imgs().map((i) => i.getAttribute("src"))).toEqual([C]);
  });
  it("替代文字只當文字:含標記的 alt 不會產生元素", async () => {
    start(room({ media: [img(A, '"><img src=x onerror=alert(1)><b>粗體</b>')] })); await flush();
    expect(imgs().length).toBe(1);
    expect(root.querySelector("b")).toBeNull();
    expect(imgs()[0].getAttribute("alt")).toBe('"><img src=x onerror=alert(1)><b>粗體</b>');
  });
  it("寬高不合理(0、負數、非數字、過大)就不設寬高屬性,圖仍顯示", async () => {
    start(room({ media: [img(A, "x", { width: 0, height: -5 }), img(B, "y", { width: "abc", height: 99999 }), img(C, "z", { width: null, height: null })] })); await flush();
    for (const i of imgs()) { expect(i.hasAttribute("width")).toBe(false); expect(i.hasAttribute("height")).toBe(false); }
    expect(imgs().length).toBe(3);
  });
  it("載入失敗(error 事件):以文字取代,內容是固定句型加替代文字;不留破圖", async () => {
    start(room()); await flush();
    imgs()[0].dispatchEvent(new Event("error"));
    expect(imgs().length).toBe(0);
    const fb = root.querySelector('[data-role="media-error"]')!;
    expect(fb.textContent).toBe(MESSAGES.app.mediaLoadFailed("一把生鏽的鑰匙"));
    expect(fb.textContent).toContain("一把生鏽的鑰匙");
  });
});

describe("換關與回顧遵守同一規則(AC-SEC-07)", () => {
  it("換關重繪:新一關的圖取代舊的,舊圖不留在畫面上", async () => {
    let r: any = room();
    start(r, { sync: () => ({ room: r, events: [], lastSeq: 0, hasMore: false }) }); await flush();
    expect(imgs().map((i) => i.getAttribute("src"))).toEqual([A]);
    r = room({ progress: 2, question: "第二關", solvedStages: [1], media: [img(B, "第二關的圖")] });
    await tick(8000);
    expect(root.textContent).toContain("第二關");
    expect(imgs().map((i) => i.getAttribute("src"))).toEqual([B]);
    r = room({ progress: 3, question: "第三關", solvedStages: [1, 2], media: [] });
    await tick(8000);
    expect(imgs().length).toBe(0);
  });
  it("換關後新一關的壞路徑也不會顯示", async () => {
    let r: any = room();
    start(r, { sync: () => ({ room: r, events: [], lastSeq: 0, hasMore: false }) }); await flush();
    r = room({ progress: 2, question: "第二關", solvedStages: [1], media: [img("https://evil.example/p.png", "壞")] });
    await tick(8000);
    expect(imgs().length).toBe(0);
  });
  it("回顧:顯示該關的圖(同樣的屬性);壞路徑不顯示;沒有圖就沒有 img", async () => {
    const r = room({ progress: 3, solvedStages: [1, 2], media: [] });
    start(r, { review: (b) => ({ stage: b.stage, question: `第 ${b.stage} 關`, events: [], truncated: false, media: b.stage === 1 ? [img(A, "第一關的鑰匙"), img("//evil.example/y.png", "壞")] : [] }) });
    await flush();
    const open = (n: number) => root.querySelectorAll<HTMLButtonElement>('[data-role="review-stage"]')[n - 1].click();
    open(1); await flush();
    const view = root.querySelector<HTMLElement>('[data-role="review-view"]')!;
    const ims = imgs(view);
    expect(ims.length).toBe(1);
    expect(ims[0].getAttribute("src")).toBe(A);
    expect(ims[0].getAttribute("alt")).toBe("第一關的鑰匙");
    expect(ims[0].getAttribute("referrerpolicy")).toBe("no-referrer");
    open(2); await flush();
    expect(imgs(root.querySelector<HTMLElement>('[data-role="review-view"]')!).length).toBe(0);
  });
});

describe("靜態規則(frontendStatic):圖片位址只在單一輔助函式指派", () => {
  const dir = path.resolve(__dirname, "../../web/src");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  const src = (f: string) => readFileSync(path.join(dir, f), "utf8");
  it("只有 media.ts 會指派 src / srcset;其他檔案沒有 .src =、setAttribute(\"src\")、srcset、innerHTML、outerHTML、insertAdjacentHTML", () => {
    for (const f of files) {
      const t = src(f);
      if (f !== "media.ts") {
        // 唯一的例外:turnstile.ts 設定載入 Turnstile 的 <script> 位址(固定的 Cloudflare 網址,不是圖片)。
        const assigns = [...t.matchAll(/([\w$.]+)\.src\s*=[^=]/g)].map((m) => m[1]);
        const isScriptLoader = f === "turnstile.ts" && /createElement\(\s*["']script["']\s*\)/.test(t) && !/createElement\(\s*["']img["']/.test(t);
        const allowed = isScriptLoader ? assigns.filter((a) => a !== "el") : assigns;
        expect(allowed, `${f} 不可指派 src`).toEqual([]);
        expect(t, `${f} 不可 setAttribute src`).not.toMatch(/setAttribute\(\s*["'](src|srcset)["']/);
        expect(t, `${f}`).not.toMatch(/srcset/i);
      }
      expect(t, `${f}`).not.toMatch(/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML/);
    }
  });
  it("media.ts 內「指派位址」只有一處,而且在檢查路徑之後;並設定不傳送來源的參照政策", () => {
    const t = src("media.ts");
    const assigns = t.match(/\.src\s*=[^=]|setAttribute\(\s*["']src["']/g) ?? [];
    expect(assigns.length).toBe(1);
    expect(t).toMatch(/no-referrer/);
    expect(t.indexOf("isMediaPath(")).toBeLessThan(t.indexOf(assigns[0]!));
    expect(t).toMatch(/export function setImageSource/);
  });
  it("前端沒有任何地方建立 Image、video、audio、iframe、embed、object 元素(沒有其他載入外部內容的路徑)", () => {
    for (const f of files) {
      const t = src(f);
      expect(t, f).not.toMatch(/new Image\(|createElement\(\s*["'](video|audio|iframe|embed|object|source)["']|h\(\s*["'](video|audio|iframe|embed|object|source)["']/);
    }
  });
});
