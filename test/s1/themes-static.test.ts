// themes.json 是靜態資產(首頁零 Worker 請求),隨前端部署(SPEC §5)。
import { describe, it, expect } from "vitest";
import { baseUrl } from "../support/stack";

describe("themes.json 的靜態投遞(S1)", () => {
  it("由資產層提供,內容是匯入後產生的公開清單(含示範題庫)", async () => {
    const res = await fetch(`${baseUrl()}/themes.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/json/);
    const list = (await res.json()) as any[];
    const demo = list.find((t) => t.theme_id === "demo-castle");
    expect(demo, "示範題庫應該在清單中").toBeTruthy();
    expect(demo.mode).toBe("random");
    expect(Object.keys(demo).sort()).toEqual(["description", "mode", "name", "pick", "theme_id"]);
  });

  it("內建的順序示範題庫:模式 sequential、公開題數 count、沒有 pick,也沒有題目或答案", async () => {
    const res = await fetch(`${baseUrl()}/themes.json`);
    const text = await res.text();
    const demo = (JSON.parse(text) as any[]).find((t) => t.theme_id === "demo-sequence");
    expect(demo, "順序示範題庫應該在清單中").toBeTruthy();
    expect(demo).toMatchObject({ mode: "sequential", count: 3 });
    expect(Object.keys(demo).sort()).toEqual(["count", "description", "mode", "name", "theme_id"]);
    expect(text).not.toContain("一年有幾個月");
  });

  it("不經過 Worker(沒有 x-request-id),但仍帶有安全標頭", async () => {
    const res = await fetch(`${baseUrl()}/themes.json`);
    expect(res.headers.get("x-request-id")).toBeNull();
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("不被長時間快取:更新題庫後使用者重新整理就能看到(no-cache)", async () => {
    const res = await fetch(`${baseUrl()}/themes.json`);
    expect(res.headers.get("cache-control") ?? "").toMatch(/no-cache|max-age=0|must-revalidate/);
  });
});
