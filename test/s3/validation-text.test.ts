// 第 25 張:資料庫無法儲存的字串(NUL、落單的代理字元)在輸入驗證就被擋下,前端與伺服端共用同一個判斷。
import { describe, it, expect } from "vitest";
import { hasUnstorableText, containsUnstorableText, validateMessage, validateAnswer } from "../../shared/validation";

describe("hasUnstorableText", () => {
  it.each([
    ["NUL", "a\u0000b"],
    ["開頭的 NUL", "\u0000"],
    ["落單的高代理字元(結尾)", "abc\ud800"],
    ["落單的高代理字元(後面不是低代理)", "\ud800x"],
    ["落單的低代理字元", "\udc00abc"],
    ["低代理在高代理前面(順序顛倒)", "\udc00\ud800"],
    ["兩個高代理連續", "\ud800\ud800\udc00"],
  ])("拒絕:%s", (_n, s) => expect(hasUnstorableText(s)).toBe(true));

  it.each([
    ["一般中文", "你好,世界"],
    ["emoji(成對的代理字元)", "😀 逃脫 🔑"],
    ["換行、定位、ESC 等控制字元(資料庫可以儲存,規格沒有禁止)", "a\n\t\r\u0001\u001bb"],
    ["空字串", ""],
    ["全形、組合字元", "ＡＢＣ é"],
    ["最大的 emoji 碼位", "\u{10FFFF}"],
  ])("接受:%s", (_n, s) => expect(hasUnstorableText(s)).toBe(false));
});

describe("validateMessage 與 validateAnswer 拒絕無法儲存的字串", () => {
  it("訊息:NUL、落單的代理字元 → 格式不正確(不是長度錯誤);emoji 正常、控制字元照舊接受", () => {
    for (const bad of ["a\u0000b", "x\ud800", "\udc00"]) {
      const r = validateMessage(bad, 500);
      expect(r).toEqual({ ok: false, message: "訊息格式不正確" });
    }
    expect(validateMessage("😀", 500)).toEqual({ ok: true, value: "😀" });
    expect(validateMessage("a\u001bb", 500).ok).toBe(true);
  });
  it("答案:同上,訊息是「答案格式不正確」", () => {
    for (const bad of ["a\u0000b", "x\ud800", "\udc00"]) expect(validateAnswer(bad)).toEqual({ ok: false, message: "答案格式不正確" });
    expect(validateAnswer("答案 😀").ok).toBe(true);
  });
});

describe("containsUnstorableText:整個解析後的 JSON", () => {
  it("字串值、欄位名稱、陣列與巢狀物件裡的無法儲存字串都找得到", () => {
    expect(containsUnstorableText({ a: "x\u0000" })).toBe(true);
    expect(containsUnstorableText({ ["k\u0000"]: 1 })).toBe(true);
    expect(containsUnstorableText({ a: [1, { b: ["ok", "\ud800"] }] })).toBe(true);
    expect(containsUnstorableText(["\udc00"])).toBe(true);
    expect(containsUnstorableText("\u0000")).toBe(true);
  });
  it("正常內容(含 emoji、控制字元、數字、布林、null)都是 false", () => {
    expect(containsUnstorableText({ a: "你好 😀", b: [1, true, null, { c: "\n\t\u001b" }] })).toBe(false);
    expect(containsUnstorableText({})).toBe(false);
    expect(containsUnstorableText(null)).toBe(false);
  });
  it("極深的巢狀不會爆堆疊(用迴圈走訪)", () => {
    let deep: unknown = "ok";
    for (let i = 0; i < 200_000; i++) deep = [deep];
    expect(containsUnstorableText(deep)).toBe(false);
    let bad: unknown = "bad\u0000";
    for (let i = 0; i < 200_000; i++) bad = { a: bad };
    expect(containsUnstorableText(bad)).toBe(true);
  });
});
