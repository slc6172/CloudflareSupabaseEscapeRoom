// 第 21 張:wrangler.jsonc 的 Rate Limiting 綁定(IP 層煞車)必須存在且形狀正確。
// 規則來自 Cloudflare 文件:namespace_id 是正整數字串;simple.period 只能是 10 或 60;名稱要和 Worker 程式讀的名稱一致。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const text = readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
// 去掉整行註解再解析(本檔註解只有 // 開頭的整行)
const cfg = JSON.parse(text.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n"));
const byName = Object.fromEntries((cfg.ratelimits ?? []).map((r: any) => [r.name, r]));

describe("wrangler.jsonc 的 ratelimits", () => {
  it("有三個綁定:一般、建房、加入(名稱與程式讀的一致)", () => {
    expect(Object.keys(byName).sort()).toEqual(["API_LIMITER", "CREATE_LIMITER", "JOIN_LIMITER"]);
  });
  it("門檻:一般 600、建房 10、加入 30,週期都是 60 秒(P6 建議:寬鬆門檻,綁定不精確)", () => {
    expect(byName.API_LIMITER.simple).toEqual({ limit: 600, period: 60 });
    expect(byName.CREATE_LIMITER.simple).toEqual({ limit: 10, period: 60 });
    expect(byName.JOIN_LIMITER.simple).toEqual({ limit: 30, period: 60 });
  });
  it("namespace_id 是正整數字串,而且三個互不相同(不共用計數)", () => {
    const ids = Object.values<any>(byName).map((r) => r.namespace_id);
    for (const id of ids) expect(id).toMatch(/^[1-9][0-9]*$/);
    expect(new Set(ids).size).toBe(3);
  });
  it("週期只能是 10 或 60 秒", () => {
    for (const r of Object.values<any>(byName)) expect([10, 60]).toContain(r.simple.period);
  });
});
