// @vitest-environment jsdom
// 首頁題庫清單(第 09 張完成定義;SPEC 使用者故事 1、2)。S3:畫面行為。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createApp } from "../../web/src/app";
import { MESSAGES } from "../../web/src/messages";
import { loadThemes, themeSizeLabel } from "../../web/src/themes";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const THEMES = [
  { theme_id: "a-theme", name: "古堡驚魂", description: "十個小謎題", mode: "random", pick: 5 },
  { theme_id: "b-theme", name: "圖書館", description: "依序解開", mode: "sequential", count: 12 },
];

describe("題數顯示規則(故事 2)", () => {
  it("隨機題庫顯示「N 題」,順序題庫顯示「共 N 關」", () => {
    expect(themeSizeLabel(THEMES[0] as any)).toBe("5 題");
    expect(themeSizeLabel(THEMES[1] as any)).toBe("共 12 關");
  });
});

describe("載入 themes.json", () => {
  it("成功:回傳清單,請求的是同源的 /themes.json", async () => {
    const f = vi.fn(async () => json(THEMES));
    const r = await loadThemes(f as any);
    expect(r).toEqual({ ok: true, themes: THEMES });
    expect((f.mock.calls[0] as any)[0]).toBe("/themes.json");
  });
  const failures: Array<[string, () => Promise<Response>]> = [
    ["連線失敗", async () => { throw new TypeError("Failed to fetch"); }],
    ["HTTP 500", async () => new Response("boom", { status: 500 })],
    ["不是 JSON", async () => new Response("<html>", { status: 200 })],
    ["不是陣列", async () => json({ not: "an array" })],
    ["項目缺少必要欄位", async () => json([{ theme_id: "x" }])],
    ["模式不合法", async () => json([{ theme_id: "x", name: "n", description: "d", mode: "chaos", pick: 1 }])],
  ];
  for (const [name, f] of failures) {
    it(`${name} → ok:false(不回傳半套資料)`, async () => {
      expect(await loadThemes(f as any)).toEqual({ ok: false });
    });
  }
});

describe("登入畫面的題庫清單", () => {
  it("顯示每個題庫的名稱、簡介與題數,結構是有標題的清單", async () => {
    const app = createApp(root, { fetch: (async () => json(THEMES)) as any });
    await app.ready;
    const items = root.querySelectorAll("ul.themes > li");
    expect(items.length).toBe(2);
    expect(items[0].textContent).toContain("古堡驚魂");
    expect(items[0].textContent).toContain("十個小謎題");
    expect(items[0].textContent).toContain("5 題");
    expect(items[1].textContent).toContain("共 12 關");
    // 登入畫面現在還有加入表單的標題:題庫標題是其中之一,且緊接在題庫清單之前
    expect([...root.querySelectorAll("h2")].map((x) => x.textContent)).toContain(MESSAGES.app.themesHeading);
    expect(root.querySelector("ul.themes")!.previousElementSibling!.textContent).toBe(MESSAGES.app.themesHeading);
  });

  it("名稱與簡介含標記字元時以純文字顯示", async () => {
    const hostile = [{ theme_id: "x", name: '<img src=x onerror="alert(1)">', description: "<script>alert(2)</script>", mode: "random", pick: 1 }];
    const app = createApp(root, { fetch: (async () => json(hostile)) as any });
    await app.ready;
    expect(root.querySelector("ul.themes img")).toBeNull();
    expect(root.querySelector("ul.themes script")).toBeNull();
    expect(root.querySelector("ul.themes li")!.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("沒有任何題庫 → 顯示固定的說明,不顯示空清單", async () => {
    const app = createApp(root, { fetch: (async () => json([])) as any });
    await app.ready;
    expect(root.querySelector("ul.themes")).toBeNull();
    expect(root.textContent).toContain(MESSAGES.app.themesEmpty);
  });

  it("載入失敗 → 只顯示固定的錯誤訊息(UNAVAILABLE),不顯示任何技術細節", async () => {
    const app = createApp(root, { fetch: (async () => new Response("Traceback /srv/x.ts", { status: 500 })) as any });
    await app.ready;
    expect(root.querySelector('[role="alert"]')!.textContent).toBe(MESSAGES.errors.UNAVAILABLE);
    expect(root.textContent).not.toContain("Traceback");
    expect(root.querySelector("ul.themes")).toBeNull();
  });

  it("沒有提供 fetch 時不載入(殼層單獨使用)", async () => {
    const app = createApp(root);
    await app.ready;
    expect(root.querySelector("ul.themes")).toBeNull();
  });

  it("切到房間畫面再回登入畫面,清單仍在且不重複", async () => {
    const f = vi.fn(async () => json(THEMES));
    const app = createApp(root, { fetch: f as any });
    await app.ready;
    app.goTo("room");
    expect(root.querySelector("ul.themes")).toBeNull();
    app.goTo("login");
    await app.ready;
    expect(root.querySelectorAll("ul.themes").length).toBe(1);
    expect(root.querySelectorAll("ul.themes > li").length).toBe(2);
  });
});
