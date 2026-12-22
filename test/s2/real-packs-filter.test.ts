// 真實的 content/packs 可能放了附圖的題庫(例如試用 image-demo)。
// 本機測試堆疊沒有 Storage,所以測試用的匯入要略過附圖的題庫;其餘題庫照常匯入。
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { packsWithoutImages } from "../support/real-packs";

const make = (files: string[]) => {
  const dir = mkdtempSync(path.join(tmpdir(), "rp-"));
  for (const f of files) { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), "x"); }
  return dir;
};

describe("packsWithoutImages", () => {
  it("有 media/ 資料夾的題庫被略過,沒有的照常保留", () => {
    const dir = make(["plain/pack.yaml", "withimg/pack.yaml", "withimg/media/a.png"]);
    const out = packsWithoutImages(dir);
    expect(existsSync(path.join(out, "plain/pack.yaml"))).toBe(true);
    expect(existsSync(path.join(out, "withimg"))).toBe(false);
    expect(out).not.toBe(dir); // 不改動原資料夾
    expect(existsSync(path.join(dir, "withimg/media/a.png"))).toBe(true);
  });
  it("沒有任何附圖題庫時,直接使用原資料夾", () => {
    const dir = make(["a/pack.yaml", "b/pack.yaml"]);
    expect(packsWithoutImages(dir)).toBe(dir);
  });
});
