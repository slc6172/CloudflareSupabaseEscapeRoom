// 第 19 張(階段 1):圖片附檔的離線驗證(CI 的 verify 階段,不連資料庫)。S2。
// AC-CONTENT-02:只接受通過真實內容檢查的 PNG、JPEG、WebP;不符的圖片使整份匯入包驗證失敗(不是悄悄清空)。
// AC-CONTENT-06:缺少 alt、超過大小或尺寸上限、有未被引用的檔案 → 驗證失敗。
import { describe, it, expect } from "vitest";
import { runImport } from "./helpers";
import { makeMediaPacks, png, jpeg, webp, jpegWithExif, noisePng, svg, gif, truncated, animatedWebp, pngWithTrailingHtml } from "./media-helpers";

const check = (dir: string) => runImport(dir, ["--check"]);
const out = (r: { stdout: string; stderr: string }) => r.stderr + r.stdout;
const one = async (file: string, buf: Buffer, alt: string | null = "一張圖") =>
  makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file, alt }] }, { id: "p2" }], files: { [file]: buf } });

describe("接受的圖片(AC-CONTENT-02)", () => {
  it("PNG、JPEG、WebP(內容與副檔名相符)驗證通過", async () => {
    for (const [name, buf] of [["a.png", await png()], ["b.jpg", await jpeg()], ["c.jpeg", await jpeg()], ["d.webp", await webp()]] as const) {
      const r = check(await one(name, buf));
      expect(r.status, `${name}: ${out(r)}`).toBe(0);
    }
  });
  it("沒有附圖的匯入包照常通過(沒有 media 子資料夾也可以)", () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: {} });
    expect(check(dir).status).toBe(0);
  });
  it("一題可以有多張圖(最多 4 張),也可以多題共用同一個檔案", async () => {
    const b = await png();
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }, { file: "b.png" }] }, { id: "p2", media: [{ file: "a.png" }] }], files: { "a.png": b, "b.png": await png(41, 30) } });
    expect(check(dir).status, out(check(dir))).toBe(0);
  });
});

describe("不符的圖片使整份匯入包失敗(AC-CONTENT-02)", () => {
  const bad: Array<[string, string, () => Promise<Buffer>, RegExp]> = [
    ["SVG(即使副檔名是 png)", "x.png", async () => svg(), /SVG|svg|格式/],
    ["副檔名是 .svg", "x.svg", async () => svg(), /svg|SVG|格式|副檔名/],
    ["GIF", "x.gif", gif, /gif|GIF|格式|副檔名/],
    ["內容是 JPEG 但副檔名是 png", "x.png", jpeg, /副檔名|內容/],
    ["內容是 PNG 但副檔名是 jpg", "x.jpg", png, /副檔名|內容/],
    ["損毀(截斷)的 PNG", "x.png", truncated, /無法解碼|損毀|格式/],
    ["不是圖片的文字檔", "x.png", async () => Buffer.from("hello, not an image"), /無法解碼|格式|辨識/],
    ["動畫 WebP", "x.webp", animatedWebp, /動畫/],
  ];
  for (const [name, file, make, re] of bad) {
    it(`${name} → 驗證失敗,指出題目與檔名,不連資料庫`, async () => {
      const r = check(await one(file, await make()));
      expect(r.status).not.toBe(0);
      const o = out(r);
      expect(o).toMatch(re);
      expect(o).toContain("p1");
      expect(o).toContain(file);
      expect(o).toContain("未連線資料庫");
    });
  }
  it("不在白名單的副檔名(.bmp、.tiff、.txt、沒有副檔名):即使內容是合法的 PNG,也以「副檔名不允許」的明確訊息拒絕", async () => {
    for (const file of ["x.bmp", "x.tiff", "x.txt", "noext"]) {
      const r = check(await one(file, await png()));
      expect(r.status, file).not.toBe(0);
      expect(out(r), file).toMatch(/副檔名.*不允許/);
    }
  });
  it("一張壞圖會讓整份失敗:同一包裡其他好圖也不會被匯入(不是悄悄略過那一張)", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "ok.png" }] }, { id: "p2", media: [{ file: "bad.png" }] }], files: { "ok.png": await png(), "bad.png": svg() } });
    const r = check(dir);
    expect(r.status).not.toBe(0);
    expect(out(r)).toContain("p2");
    expect(out(r)).not.toContain("匯入包驗證通過");
  });
});

describe("alt、大小、尺寸與孤兒檔(AC-CONTENT-06)", () => {
  it("缺少 alt、alt 是空白、alt 超過 200 字 → 失敗並指出題目", async () => {
    for (const alt of [null, "", "   ", "字".repeat(201)]) {
      const r = check(await one("a.png", await png(), alt));
      expect(r.status, String(alt)).not.toBe(0);
      expect(out(r)).toMatch(/alt|替代文字/);
      expect(out(r)).toContain("p1");
    }
  });
  it("alt 剛好 200 字可以", async () => {
    expect(check(await one("a.png", await png(), "字".repeat(200))).status).toBe(0);
  });
  it("重新編碼後超過位元組上限(預設 200 KB)→ 失敗,指出大小", async () => {
    const r = check(await one("big.png", await noisePng(400, 400)));
    expect(r.status).not.toBe(0);
    expect(out(r)).toMatch(/大小|位元組|KB/);
    expect(out(r)).toContain("big.png");
  });
  it("長邊超過尺寸上限(預設 1600 px)→ 失敗;剛好 1600 可以", async () => {
    const tooWide = check(await one("wide.png", await png(1601, 10)));
    expect(tooWide.status).not.toBe(0);
    expect(out(tooWide)).toMatch(/尺寸|像素|px/);
    expect(check(await one("ok.png", await png(1600, 10))).status).toBe(0);
    const tooTall = check(await one("tall.png", await png(10, 1601)));
    expect(tooTall.status).not.toBe(0);
  });
  it("匯入包內有沒被任何題目引用的檔案 → 失敗,列出檔名", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() }, extraFiles: { "orphan.png": await png(50, 50), "notes.txt": Buffer.from("x") } });
    const r = check(dir);
    expect(r.status).not.toBe(0);
    expect(out(r)).toMatch(/未被引用|沒有被引用|孤兒/);
    expect(out(r)).toContain("orphan.png");
    expect(out(r)).toContain("notes.txt");
  });
  it("引用了不存在的檔案 → 失敗", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "missing.png" }] }, { id: "p2" }], files: {} });
    const r = check(dir);
    expect(r.status).not.toBe(0);
    expect(out(r)).toContain("missing.png");
    expect(out(r)).toMatch(/找不到|不存在/);
  });
});

describe("media 欄位本身的格式", () => {
  const withMedia = (mediaYaml: string) => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: { "a.png": Buffer.alloc(0) } });
    return { dir, yamlPatch: mediaYaml };
  };
  void withMedia;
  it("檔名不可含路徑(../、子資料夾、絕對路徑、反斜線)", async () => {
    for (const file of ["../a.png", "sub/a.png", "/etc/passwd", "a\\\\b.png", ".hidden.png"]) {
      const r = check(makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file }] }, { id: "p2" }], files: {} }));
      expect(r.status, file).not.toBe(0);
      expect(out(r)).toMatch(/檔名/);
    }
  });
  it("kind 目前只允許 image;audio、video 與未知的 kind 失敗並說明尚未支援", async () => {
    for (const kind of ["audio", "video", "pdf"]) {
      const r = check(makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png", kind }] }, { id: "p2" }], files: { "a.png": await png() } }));
      expect(r.status, kind).not.toBe(0);
      expect(out(r)).toMatch(/kind|image/);
    }
  });
  it("一題超過 4 張圖 → 失敗", async () => {
    const files: Record<string, Buffer> = {};
    const media = [];
    for (let i = 0; i < 5; i++) { files[`a${i}.png`] = await png(40 + i, 30); media.push({ file: `a${i}.png` }); }
    const r = check(makeMediaPacks({ puzzles: [{ id: "p1", media }, { id: "p2" }], files }));
    expect(r.status).not.toBe(0);
    expect(out(r)).toMatch(/最多 4|4 張/);
  });
  it("同一題重複引用同一個檔案 → 失敗", async () => {
    const r = check(makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }, { file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } }));
    expect(r.status).not.toBe(0);
    expect(out(r)).toMatch(/重複/);
  });
});

describe("重新編碼的結果(不是原檔直接放行)", () => {
  it("多語言檔案(PNG 後面接 HTML)與帶 EXIF 的 JPEG 都能通過驗證(內容會在匯入時被重新編碼丟掉),不因此失敗", async () => {
    expect(check(await one("poly.png", await pngWithTrailingHtml())).status).toBe(0);
    expect(check(await one("exif.jpg", await jpegWithExif())).status).toBe(0);
  });
});

describe("範例題庫 content/examples/image-demo", () => {
  it("通過離線驗證(使用者複製到 content/packs/ 就能試用)", async () => {
    const { ROOT } = await import("./helpers");
    const path = await import("node:path");
    const dir = path.join(ROOT, "content/examples");
    const r = runImport(dir, ["--check"]);
    expect(r.status, out(r)).toBe(0);
    expect(out(r)).toMatch(/1 張圖/);
  });
});
