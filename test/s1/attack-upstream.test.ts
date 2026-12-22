// 第 25 張:上游亂回(AC-ERR-02 的真實路由版)。S1。
// error-contract.test.ts 用測試路由證明「例外 → 固定的 INTERNAL」;這裡對 9 個真實路由,
// 把 Worker 的資料庫(PostgREST)與 Credential Service 換成會亂回的假上游:
// 回非 JSON、錯誤形狀的 JSON、null、詳細的資料庫錯誤、驗證錯誤、斷線、空回應。
// 每個路由、每種亂回都必須:是固定的錯誤信封、狀態碼與錯誤碼對得上、絕不會變成成功(ok:true)、不含上游的任何字串。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { startExtraWorker } from "../support/stack";

const MARK = "UPSTREAM-SECRET-9d41c7";
let mode = "html";
const upstream = (port: number) => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      switch (mode) {
        case "html": res.writeHead(200, { "content-type": "text/html" }); res.end(`<html>${MARK} at /srv/db.ts:1</html>`); break;
        case "wrong-shape": res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ leak: MARK, ok: true, data: { roomCode: "ZZZZZZZZ" } })); break;
        case "null": res.writeHead(200, { "content-type": "application/json" }); res.end("null"); break;
        case "array": res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify([{ session_hash: MARK, room_code: "ZZZZZZZZ", nickname: MARK }])); break;
        default:
          if (mode.startsWith("sess:")) { // 工作階段列:其餘欄位都合法,只破壞一個欄位
            const [, kind, field] = mode.split(":");
            const row: Record<string, unknown> = { player_id: "00000000-0000-0000-0000-000000000001", room_code: "ABCD2345", nickname: "Eve", room_id: "00000000-0000-0000-0000-000000000002", generation: 1 };
            if (kind === "missing") delete row[field];
            else if (kind === "null") row[field] = null;
            else if (kind === "empty") row[field] = "";
            else if (kind === "number") row[field] = 7;
            else if (kind === "string") row[field] = "7";
            else if (kind === "float") row[field] = 1.5;
            else if (kind === "negative") row[field] = -1;
            else if (kind === "toolong") row[field] = "x".repeat(300);
            else if (kind === "array") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify([row])); break; }
            res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(row)); break;
          }
          res.writeHead(500); res.end(MARK);
          break;
        case "empty": res.writeHead(200); res.end(""); break;
        case "db-error-500": res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ code: "42P01", message: `relation "${MARK}" does not exist`, details: MARK, hint: MARK })); break;
        case "db-error-400": res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ code: "P0001", message: MARK, details: MARK })); break;
        case "auth-401": res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ message: `JWT expired ${MARK}`, code: "PGRST301" })); break;
        case "forbidden-403": res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify({ message: `permission denied for table ${MARK}`, code: "42501" })); break;
        case "gateway-502": res.writeHead(502, { "content-type": "text/plain" }); res.end(`Bad gateway ${MARK}`); break;
        case "reset": req.socket.destroy(); break;
      }
    });
  });
  return new Promise<http.Server>((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
};

const STRING_FIELDS = ["player_id", "room_code", "nickname", "room_id"];
const SESSION_MODES = [
  ...["player_id", "room_code", "nickname", "room_id", "generation"].flatMap((f) => [`sess:missing:${f}`, `sess:null:${f}`]),
  ...STRING_FIELDS.flatMap((f) => [`sess:empty:${f}`, `sess:number:${f}`, `sess:toolong:${f}`]),
  "sess:string:generation", "sess:float:generation", "sess:negative:generation", "sess:array:player_id",
];
const MODES = [...SESSION_MODES, "html", "wrong-shape", "null", "array", "empty", "db-error-500", "db-error-400", "auth-401", "forbidden-403", "gateway-502", "reset"]; // gitleaks:allow 模式名稱含 auth 字樣被通用規則誤判,不是密鑰
const TOKEN = "A".repeat(43);
const BODIES: Array<[string, boolean, Record<string, unknown>]> = [
  ["/api/v1/rooms", false, { themeId: "demo-castle", nickname: "Zed", pin: "004200", turnstileToken: "valid-token" }],
  ["/api/v1/rooms/join", false, { roomCode: "ABCD2345", nickname: "Bob", pin: "73917391" }],
  ["/api/v1/session/resume", true, {}],
  ["/api/v1/session/logout", true, {}],
  ["/api/v1/realtime-token", true, {}],
  ["/api/v1/chat", true, { roomCode: "ABCD2345", content: "hi" }],
  ["/api/v1/sync", true, { roomCode: "ABCD2345", afterSeq: 0 }],
  ["/api/v1/answer", true, { roomCode: "ABCD2345", progress: 1, answer: "x" }],
  ["/api/v1/stage-review", true, { roomCode: "ABCD2345", stage: 1 }],
];

// 路由自己明確回傳的、對使用者有意義的錯誤碼(上游亂回時最終只會是這幾種);其餘一律是 INTERNAL 或 UNAVAILABLE。
const ALLOWED = new Set(["INTERNAL", "UNAVAILABLE", "INVALID_TOKEN"]);

let rest: http.Server, cred: http.Server, w: { url: string; stop: () => void };
beforeAll(async () => {
  rest = await upstream(8796); cred = await upstream(8797);
  w = await startExtraWorker(8830, ["--var", "REST_URL:http://127.0.0.1:8796", "--var", "CREDENTIAL_URL:http://127.0.0.1:8797"]);
}, 120000);
afterAll(() => { w?.stop(); rest?.close(); cred?.close(); });

async function call(p: string, session: boolean, body: unknown) {
  const res = await fetch(`${w.url}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url, ...(session ? { cookie: `__Host-session=${TOKEN}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

describe("上游亂回:每個真實路由都是固定的錯誤信封,絕不成功,不洩漏上游內容", () => {
  for (const m of MODES) {
    it(`上游模式「${m}」`, async () => {
      mode = m;
      const bad: string[] = [];
      for (const [p, session, body] of BODIES) {
        const r = await call(p, session, body);
        let parsed: any = null;
        try { parsed = JSON.parse(r.text); } catch { /* 下面會被抓到 */ }
        const ok = parsed && parsed.ok === false && Object.keys(parsed).sort().join() === "error,ok" && Object.keys(parsed.error).join() === "code"
          && ALLOWED.has(parsed.error.code) && r.status >= 400 && r.status < 600;
        if (!ok) bad.push(`${p} → ${r.status} ${r.text.slice(0, 140)}`);
        if (r.text.includes(MARK) || /ZZZZZZZZ|relation|PGRST|42P01|permission denied|JWT|\/srv\//.test(r.text)) bad.push(`${p} 洩漏上游內容:${r.text.slice(0, 140)}`);
      }
      expect(bad, `上游模式 ${m}`).toEqual([]);
    }, 90000);
  }

  it("工作階段列形狀異常(任何欄位缺少、null、型別錯、空字串、過長、陣列):需要工作階段的路由一律是 500 INTERNAL,不是 INVALID_TOKEN(上游的 bug 要被看見,不要悄悄把使用者登出)", async () => {
    for (const m of SESSION_MODES) {
      mode = m;
      for (const [p, session, body] of BODIES.filter((b) => b[1])) {
        const r = await call(p, session, body);
        expect({ m, p, status: r.status, body: r.text }, `${m} ${p}`).toEqual({ m, p, status: 500, body: JSON.stringify({ ok: false, error: { code: "INTERNAL" } }) });
      }
    }
  }, 180000);

  it("狀態碼與錯誤碼一致:INTERNAL 是 500、UNAVAILABLE 是 503、INVALID_TOKEN 是 401", async () => {
    for (const m of ["html", "db-error-500", "gateway-502"]) {
      mode = m;
      for (const [p, session, body] of BODIES) {
        const r = await call(p, session, body);
        const code = JSON.parse(r.text).error.code as string;
        expect(r.status, `${m} ${p} ${code}`).toBe({ INTERNAL: 500, UNAVAILABLE: 503, INVALID_TOKEN: 401 }[code]);
      }
    }
  }, 90000);
});
