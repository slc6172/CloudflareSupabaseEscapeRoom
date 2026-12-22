// 日誌脫敏(第 07 張):使用者可控的字串進日誌前要去控制字元並截斷;內部例外不把訊息寫進日誌。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { post, workerLog } from "../support/stack";

async function logLinesFor(requestId: string): Promise<string[]> {
  for (let i = 0; i < 40; i++) {
    const lines = readFileSync(workerLog(), "utf8").split("\n").filter((l) => l.includes(requestId));
    if (lines.length > 0) return lines;
    await new Promise((r) => setTimeout(r, 100));
  }
  return [];
}

describe("結構化日誌(S1,透過 Worker 日誌輸出觀察)", () => {
  it("被 CSRF 拒絕的請求會記錄,且使用者可控的 Origin 被截斷並去除控制字元", async () => {
    const hostile = "https://evil.example/" + "A".repeat(1000) + "\tTAB";
    const res = await post("/api/v1/_test/echo", { text: "x" }, { origin: hostile });
    const rid = res.headers.get("x-request-id")!;
    const lines = await logLinesFor(rid);
    expect(lines.length, "找不到這個請求的日誌").toBeGreaterThan(0);
    const joined = lines.join("\n");
    expect(joined).toContain("csrf_rejected");
    expect(joined).not.toContain("A".repeat(200));
    expect(joined).not.toContain("\tTAB");
  });

  it("未預期的例外只記錄例外名稱與請求 id,不記錄例外訊息", async () => {
    const res = await post("/api/v1/_test/boom", {});
    const rid = res.headers.get("x-request-id")!;
    const lines = await logLinesFor(rid);
    expect(lines.length, "找不到這個請求的日誌").toBeGreaterThan(0);
    const joined = lines.join("\n");
    expect(joined).toContain("Error");
    expect(joined).not.toContain("SECRET_INTERNAL_PATH");
  });

  it("日誌不含請求本文", async () => {
    const res = await post("/api/v1/_test/echo", { text: "BODY_MARKER_SHOULD_NOT_APPEAR", extra: 1 });
    const rid = res.headers.get("x-request-id")!;
    await new Promise((r) => setTimeout(r, 500));
    const all = readFileSync(workerLog(), "utf8");
    expect(all).not.toContain("BODY_MARKER_SHOULD_NOT_APPEAR");
    expect(rid).toBeTruthy();
  });
});
