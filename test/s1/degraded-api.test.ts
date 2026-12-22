// 第 24 張:降級(AC-CAP-05,S1)。上游(資料庫)不可用時,Worker 的每一個 /api 路由都回固定的 503 UNAVAILABLE,
// 本文恰好是固定的錯誤信封,沒有任何技術細節(主機名稱、堆疊、資料庫訊息、金鑰)。
// 逐路由的細節已在各自的測試裡驗證過;這裡是「全路由掃描」:新增路由卻忘了處理降級,這個測試會失敗。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { post, sql, stopRest, startRest, baseUrl, restUrl } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";
import { readFileSync } from "node:fs";

const FIXED = { ok: false, error: { code: "UNAVAILABLE" } };
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });

let room: string, alice: string;
beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade").status).toBe(0);
  const c = await post("/api/v1/rooms", { themeId: "demo-castle", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  alice = cookieOf(c); room = (await c.json()).data.roomCode;
});
afterAll(() => { startRest(); });

/** 每個 /api 路由與一個「對該路由而言有效」的請求。路由清單以原始碼為準(下面有一個測試比對)。 */
const requests = (): Array<{ path: string; call: () => Promise<Response> }> => [
  { path: "/api/v1/rooms", call: () => post("/api/v1/rooms", { themeId: "demo-castle", nickname: "Zed", pin: "004200", turnstileToken: "valid-token" }) },
  { path: "/api/v1/rooms/join", call: () => post("/api/v1/rooms/join", { roomCode: room, nickname: "Bob", pin: "73917391" }) },
  { path: "/api/v1/session/resume", call: () => post("/api/v1/session/resume", {}, as(alice)) },
  { path: "/api/v1/session/logout", call: () => post("/api/v1/session/logout", {}, as(alice)) },
  { path: "/api/v1/chat", call: () => post("/api/v1/chat", { roomCode: room, content: "hi" }, as(alice)) },
  { path: "/api/v1/sync", call: () => post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(alice)) },
  { path: "/api/v1/answer", call: () => post("/api/v1/answer", { roomCode: room, progress: 1, answer: "x" }, as(alice)) },
  { path: "/api/v1/stage-review", call: () => post("/api/v1/stage-review", { roomCode: room, stage: 1 }, as(alice)) },
  { path: "/api/v1/realtime-token", call: () => post("/api/v1/realtime-token", {}, as(alice)) },
];

describe("上游不可用 → 每個 /api 路由都是固定的 503 UNAVAILABLE(AC-CAP-05)", () => {
  it("掃描清單涵蓋原始碼裡所有正式路由(不含測試路由)", () => {
    const src = ["answer", "chat", "realtime", "rooms", "stage-review", "routes"]
      .map((f) => readFileSync(path.join(ROOT, `src/worker/${f}.ts`), "utf8")).join("\n");
    const real = [...src.matchAll(/path:\s*"(\/api\/[^"]+)"/g)].map((m) => m[1]).filter((p) => !p.includes("/_test/") && p !== "/api/health");
    expect(requests().map((r) => r.path).sort()).toEqual([...new Set(real)].sort());
  });

  it("資料庫停止:每個路由回 503,本文恰好是固定的錯誤信封(沒有任何技術細節)", async () => {
    stopRest();
    try {
      for (const r of requests()) {
        const res = await r.call();
        const text = await res.text();
        expect(res.status, `${r.path} ${text}`).toBe(503);
        expect(JSON.parse(text), r.path).toEqual(FIXED);
        for (const leak of ["127.0.0.1", "localhost", "ECONNREFUSED", "postgrest", "PGRST", "stack", "at ", restUrl()])
          expect(text, `${r.path} 不應含 ${leak}`).not.toContain(leak);
      }
    } finally { startRest(); }
  }, 120000);

  it("健康檢查在資料庫停止時回 503 與 {ok:false}(前端的退避重試靠它判斷恢復)", async () => {
    stopRest();
    try {
      const res = await fetch(`${baseUrl()}/api/health`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false });
    } finally { startRest(); }
  }, 60000);

  it("資料庫恢復後同一批請求立即可用(降級不留下殘留狀態)", async () => {
    const res = await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(alice));
    expect(res.status, await res.clone().text()).toBe(200);
  });
});
