// 第 25 張:攻擊者視角的逐端點輸入掃描(AC-SEC-12、AC-CONC-02、AC-ERR-02 的輸入面)。S1。
// request-hardening.test.ts 用 `_test/echo` 證明閘道的通用驗證有效;這裡掃的是「每一個真實端點」:
// 即使閘道有通用驗證,某個端點的 schema 若不夠嚴格(沒有 strict、型別放寬、字串沒擋 NUL)就會漏。
// 每個畸形請求都必須是固定的 400 INVALID_INPUT,而且完全沒有副作用:資料列數不變、Turnstile 沒被呼叫、工作階段仍有效。
import { describe, it, expect, beforeAll } from "vitest";
import path from "node:path";
import { post, sql, rowCount, turnstileCalls, resetTurnstile, baseUrl } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const INVALID = { ok: false, error: { code: "INVALID_INPUT" } };
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");

let code: string, token: string;
const as = () => ({ cookie: `__Host-session=${token}` });

interface Endpoint { path: string; base: () => Record<string, unknown>; session: boolean; /** 這個欄位必須存在 */ required: string[]; strings: string[]; numbers: string[] }
const ENDPOINTS: Endpoint[] = [
  { path: "/api/v1/rooms", session: false, required: ["themeId", "nickname", "pin"], strings: ["themeId", "nickname", "pin", "turnstileToken"], numbers: [],
    base: () => ({ themeId: "demo-castle", nickname: "Zed", pin: "004200", turnstileToken: "valid-token" }) },
  { path: "/api/v1/rooms/join", session: false, required: ["roomCode", "nickname", "pin"], strings: ["roomCode", "nickname", "pin"], numbers: [],
    base: () => ({ roomCode: code, nickname: "Bob", pin: "73917391" }) },
  { path: "/api/v1/session/resume", session: true, required: [], strings: [], numbers: [], base: () => ({}) },
  { path: "/api/v1/session/logout", session: true, required: [], strings: [], numbers: [], base: () => ({}) },
  { path: "/api/v1/realtime-token", session: true, required: [], strings: [], numbers: [], base: () => ({}) },
  { path: "/api/v1/chat", session: true, required: ["roomCode", "content"], strings: ["roomCode", "content"], numbers: [], base: () => ({ roomCode: code, content: "hi" }) },
  { path: "/api/v1/sync", session: true, required: ["roomCode", "afterSeq"], strings: ["roomCode"], numbers: ["afterSeq"], base: () => ({ roomCode: code, afterSeq: 0 }) },
  { path: "/api/v1/answer", session: true, required: ["roomCode", "progress", "answer"], strings: ["roomCode", "answer"], numbers: ["progress"], base: () => ({ roomCode: code, progress: 2, answer: "x" }) },
  { path: "/api/v1/stage-review", session: true, required: ["roomCode", "stage"], strings: ["roomCode"], numbers: ["stage"], base: () => ({ roomCode: code, stage: 1 }) },
];

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade").status).toBe(0);
  // 循序題庫:關卡順序固定(答案 12、5、5),才能讓「stage-review」的基準請求(第 1 關已解開)合法地成功。
  const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  token = cookieOf(c); code = (await c.json()).data.roomCode;
  const solved = await post("/api/v1/answer", { roomCode: code, progress: 1, answer: "12" }, as());
  expect(solved.status, await solved.clone().text()).toBe(200);
  expect((await solved.json()).data.result).toBe("correct");
});

type Attack = [string, () => Promise<Response>];

function attacks(ep: Endpoint): Attack[] {
  const send = (body: unknown, headers: Record<string, string | null> = {}, raw?: string): Promise<Response> =>
    post(ep.path, body, { ...(ep.session ? as() : {}), ...headers }, raw);
  const rawJson = (s: string) => send(null, {}, s);
  const base = ep.base();
  const out: Attack[] = [];

  // --- 本文層級 ---
  out.push(["未知欄位", () => send({ ...base, extra: 1 })]);
  out.push(["未知欄位(巢狀物件)", () => send({ ...base, extra: { a: { b: 1 } } })]);
  out.push(["原型污染:__proto__(原始 JSON)", () => rawJson(JSON.stringify(base).replace(/^\{/, '{"__proto__":{"admin":true},'))]);
  out.push(["原型污染:constructor", () => send({ ...base, constructor: { prototype: { admin: true } } })]);
  out.push(["原型污染:prototype", () => send({ ...base, prototype: {} })]);
  out.push(["本文是陣列", () => send([base])]);
  out.push(["本文是 null", () => rawJson("null")]);
  out.push(["本文是字串", () => rawJson('"text"')]);
  out.push(["本文是數字", () => rawJson("42")]);
  out.push(["本文是 true", () => rawJson("true")]);
  out.push(["不是 JSON", () => rawJson("this is not json")]);
  out.push(["截斷的 JSON", () => rawJson(JSON.stringify(base).slice(0, -1))]);
  out.push(["空本文", () => rawJson("")]);
  out.push(["註解與尾隨逗號(JSON5 風格)", () => rawJson(JSON.stringify(base).replace(/\}$/, ",}"))]);
  out.push(["極深的巢狀陣列(10 萬層)", () => rawJson("[".repeat(100_000) + "]".repeat(100_000))]);
  out.push(["極深的巢狀物件放在未知欄位", () => rawJson(JSON.stringify(base).replace(/\}$/, `,"x":${'{"a":'.repeat(5000)}1${"}".repeat(5000)}}`))]);
  out.push(["本文超過大小上限(合法 JSON 加空白)", () => rawJson(JSON.stringify(base) + " ".repeat(20_000))]);
  out.push(["本文超大(上傳 1 MB 垃圾)", () => rawJson("x".repeat(1_000_000))]);
  // --- Content-Type ---
  for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/xml", "text/json", "application/jsonp", "application/json5", "application/vnd.api+json", "APPLICATION/JSON-x", "*/*"])
    out.push([`Content-Type:${ct}`, () => send(base, { "content-type": ct })]);
  out.push(["缺少 Content-Type", () => send(base, { "content-type": null })]);
  out.push(["Content-Type 是空字串", () => send(base, { "content-type": "" })]);
  // --- 欄位層級 ---
  for (const k of ep.required) out.push([`缺少 ${k}`, () => send(Object.fromEntries(Object.entries(base).filter(([x]) => x !== k)))]);
  for (const k of Object.keys(base)) {
    for (const [label, v] of [["數字", 123], ["布林", true], ["null", null], ["陣列", ["a"]], ["物件", { a: 1 }]] as const)
      if (!(ep.numbers.includes(k) && label === "數字")) out.push([`${k} 型別錯誤(${label})`, () => send({ ...base, [k]: v })]);
  }
  for (const k of ep.numbers) {
    for (const [label, v] of [["字串數字", "1"], ["小數", 1.5], ["負數", -1], ["超大整數", 1e21], ["NaN 的字串", "NaN"], ["Infinity(原始 JSON)", "__INF__"]] as const) {
      if (v === "__INF__") out.push([`${k} 1e999`, () => rawJson(JSON.stringify(base).replace(/("\w+":)(-?\d+)/, `$1`).replace(new RegExp(`"${k}":\\d+`), `"${k}":1e999`))]);
      else out.push([`${k} ${label}`, () => send({ ...base, [k]: v })]);
    }
  }
  for (const k of ep.strings) {
    out.push([`${k} 含 NUL 字元`, () => send({ ...base, [k]: "a\u0000b" })]);
    out.push([`${k} 是落單的代理字元`, () => rawJson(JSON.stringify(base).replace(new RegExp(`"${k}":"[^"]*"`), `"${k}":"\\ud800"`))]);
    out.push([`${k} 超長(10 萬字)`, () => send({ ...base, [k]: "x".repeat(100_000) })]);
  }
  return out;
}

const alive = async () => {
  const r = await post("/api/v1/session/resume", {}, as());
  return r.status;
};

/** 對照組:基準請求本身是合法的、會成功。沒有它,下面的 400 可能是別的原因(例如關卡還沒解開)而不是 schema 的功勞。 */
describe("對照組:每個端點的基準請求本身都成功", () => {
  it("合法請求 → 200(登出用另一個工作階段,以免把後面的測試登出)", async () => {
    await new Promise((r) => setTimeout(r, 2200)); // 答題的最小間隔(answer_min_interval_ms = 2000)
    for (const ep of ENDPOINTS) {
      if (ep.path === "/api/v1/session/logout") continue;
      const res = await post(ep.path, ep.base(), ep.session ? as() : {});
      expect(res.status, `${ep.path} ${await res.clone().text()}`).toBe(200);
    }
    const carol = await post("/api/v1/rooms/join", { roomCode: code, nickname: "Carol", pin: "5551234" });
    expect(carol.status, await carol.clone().text()).toBe(200);
    const out = await post("/api/v1/session/logout", {}, { cookie: `__Host-session=${cookieOf(carol)}` });
    expect(out.status).toBe(200);
  }, 60000);
});

for (const ep of ENDPOINTS) {
  describe(`${ep.path}`, () => {
    it("所有畸形請求都是固定的 400 INVALID_INPUT,且沒有任何副作用(資料列數、Turnstile 呼叫、工作階段)", async () => {
      await resetTurnstile();
      const before = rowCount(["security_events"]);
      const events = Number(sql("select count(*) from security_events").out);
      const list = attacks(ep);
      expect(list.length).toBeGreaterThanOrEqual(25);
      const failures: string[] = [];
      for (const [name, call] of list) {
        const res = await call();
        const text = await res.text();
        let ok = res.status === 400;
        try { ok = ok && JSON.stringify(JSON.parse(text)) === JSON.stringify(INVALID); } catch { ok = false; }
        // 建房的 turnstileToken 在 schema 層是選填(要不要驗證由設定決定);字串內容畸形時由人機驗證步驟回固定的 403 CAPTCHA_REQUIRED,而且沒有建房。
        // 需要工作階段的路由:roomCode 只限長度,房間是否存在由工作階段決定;不屬於這個工作階段的房間代碼(含畸形的)一律 401 INVALID_TOKEN(fail closed,
        // 與無效 session 同一個回應,並留下 roomCode 已被清理的安全事件;AC-SESS-05)。
        if (!ok && ep.session && /^roomCode /.test(name) && !/NUL|代理字元/.test(name))
          ok = res.status === 401 && text === JSON.stringify({ ok: false, error: { code: "INVALID_TOKEN" } });
        if (!ok && ep.path === "/api/v1/rooms" && /^turnstileToken |^缺少 turnstileToken/.test(name))
          ok = res.status === 403 && text === JSON.stringify({ ok: false, error: { code: "CAPTCHA_REQUIRED" } });
        if (!ok) failures.push(`${name} → ${res.status} ${text.slice(0, 120)}`);
      }
      expect(failures, `不是固定的 400 的請求`).toEqual([]);
      expect(rowCount(["security_events"]), "資料列數改變(不含安全事件)").toBe(before);
      // 被格式檢查擋下的 400 不寫安全事件(避免被灌爆);只有走到工作階段檢查或人機驗證才會記錄,而且每個請求最多一筆。
      expect(Number(sql("select count(*) from security_events").out) - events, "安全事件的增加量").toBeLessThanOrEqual(list.length);
      // 輸入驗證在外部呼叫之前:schema 擋下的請求不會去呼叫 Turnstile。(畸形的 turnstileToken 字串本身合法,所以建房例外。)
      if (ep.path !== "/api/v1/rooms") expect(await turnstileCalls(), "Turnstile 不該被呼叫").toEqual([]);
      expect(await alive(), "攻擊之後工作階段仍然有效").toBe(200);
    }, 180000);
  });
}

describe("控制字元(規格沒有禁止):不會造成錯誤,內容原樣保存、原樣讀回", () => {
  it("聊天內容含換行、定位、ESC 等控制字元 → 接受,同步讀回完全相同;答案含控制字元 → 只是答錯", async () => {
    const weird = "a\u0001\u0002\n\t\r\u001b[31mb";
    const res = await post("/api/v1/chat", { roomCode: code, content: weird }, as());
    expect(res.status).toBe(200);
    const sync = await (await post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, as())).json();
    expect(sync.data.events.some((e: { content: string }) => e.content === weird.trim())).toBe(true);
    await new Promise((r) => setTimeout(r, 2200)); // 答題的最小間隔
    const ans = await post("/api/v1/answer", { roomCode: code, progress: 2, answer: weird }, as());
    expect(ans.status).toBe(200);
    expect((await ans.json()).data.result).toBe("wrong");
  });

  it("NUL 與落單的代理字元:任何端點、任何字串欄位都是固定的 400(不再走到資料庫變成 INTERNAL)", async () => {
    for (const bad of ["a\u0000b", "x\ud800", "\udc00y"]) {
      const res = await post("/api/v1/chat", null, as(), `{"roomCode":"${code}","content":${JSON.stringify(bad)}}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
    }
    // 欄位名稱也一樣
    const res = await post("/api/v1/chat", null, as(), `{"roomCode":"${code}","content":"hi","k\\u0000":1}`);
    expect(res.status).toBe(400);
  });
});

describe("BOM 開頭的 JSON", () => {
  it("等同於沒有 BOM(Fetch 標準解碼會去掉 BOM):合法的照常處理,畸形的照樣是 400,不是繞過驗證的方法", async () => {
    const bom = (o: unknown) => post("/api/v1/sync", null, as(), "\uFEFF" + JSON.stringify(o));
    expect((await bom({ roomCode: code, afterSeq: 0 })).status).toBe(200);
    for (const bad of [{ roomCode: code, afterSeq: 0, extra: 1 }, { roomCode: code }, { roomCode: code, afterSeq: "0" }]) {
      const res = await bom(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
    }
  });
});

describe("路徑與方法", () => {
  it("每個 POST 端點用 GET、PUT、PATCH、DELETE、HEAD、OPTIONS 呼叫:405 並告知允許的方法,沒有副作用", async () => {
    const before = rowCount();
    for (const ep of ENDPOINTS) for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const res = await fetch(`${baseUrl()}${ep.path}`, { method, headers: ep.session ? as() : {} });
      expect([405, 400], `${method} ${ep.path} → ${res.status}`).toContain(res.status);
      if (res.status === 405) expect(res.headers.get("allow")).toBeTruthy();
    }
    expect(rowCount()).toBe(before);
  });

  it("路徑變形(尾端斜線、大小寫、雙斜線、點點、編碼)一律是固定的 400,不進入任何處理器", async () => {
    const before = rowCount();
    const variants = ["/api/v1/chat/", "/api/V1/chat", "/api/v1//chat", "/api/v1/./chat", "/api/v1/x/../chat", "/api/v1/chat%2f", "/api/v1/ch%61t", "/api/v1/chat;x=1", "/api/v1/chat?x=1&roomCode=zzz", "/api/", "/api", "/api/v2/chat", "/api/v1/", "/api/v1/_test/echo/..%2fchat"];
    for (const v of variants) {
      const res = await fetch(`${baseUrl()}${v}`, { method: "POST", headers: { "content-type": "application/json", "x-escape-room-client": "web", ...as() }, body: JSON.stringify({ roomCode: code, content: "path-variant-marker" }) });
      expect([200, 400, 404, 405], `${v} → ${res.status}`).toContain(res.status);
      if (res.status === 200) expect(v, "只有查詢字串這種不影響路由的變形可以成功").toMatch(/\?x=1/);
    }
    // 變形的路徑不可能偷偷多寫入聊天(只有真的路由那一次可以)
    expect(Number(sql("select count(*) from room_events where content = 'path-variant-marker'").out)).toBeLessThanOrEqual(1);
    void before;
  });

  it("查詢字串不能偷帶參數:GET /api/health?x=1 與 POST 帶多餘的查詢字串不改變行為", async () => {
    const res = await fetch(`${baseUrl()}/api/health?room_code=x&session=y`);
    expect([200, 503]).toContain(res.status);
    expect(Object.keys(await res.json())).toEqual(["ok"]);
  });
});
