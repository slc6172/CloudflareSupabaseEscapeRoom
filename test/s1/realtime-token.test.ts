// 第 17 張(S1,Worker):realtime-token 端點簽發 ES256 JWT。
// AC-NEW-02(換不到新 JWT)、AC-NEW-03(換新與失效)、AC-SEC-11(JWT 與訂閱政策)、事件與 JWT 不含祕密。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { post, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const CREATE = { themeId: "demo-castle", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" };
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const INVALID = { ok: false, error: { code: "INVALID_TOKEN" } };
const PUBLIC_JWK = () => JSON.parse(process.env.S1_REALTIME_PUBLIC_JWK!);
const b64json = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

function decode(token: string) {
  const [h, p, s] = token.split(".");
  return { header: b64json(h), payload: b64json(p), signed: `${h}.${p}`, sig: Buffer.from(s, "base64url") };
}
function signatureValid(token: string): boolean {
  const { signed, sig } = decode(token);
  const key = createPublicKey({ key: PUBLIC_JWK(), format: "jwk" });
  return cryptoVerify("sha256", Buffer.from(signed), { key, dsaEncoding: "ieee-p1363" }, sig);
}

let alice: string; let room: string;
const tokenReq = (cookie: string | null, body: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) =>
  post("/api/v1/realtime-token", body, { ...(cookie ? as(cookie) : {}), ...headers });

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  const c = await post("/api/v1/rooms", CREATE);
  expect(c.status).toBe(200);
  alice = cookieOf(c);
  room = (await c.json()).data.roomCode;
});
afterEach(() => { sql("update app_config set value = '15'::jsonb where name = 'realtime_jwt_ttl_minutes'"); });

const roomId = (code = room) => sql(`select room_id from rooms where room_code = '${code}'`).out;
const playerId = (code = room, key = "alice") => sql(`select player_id from players where room_code = '${code}' and nickname_key = '${key}'`).out;

describe("簽發 JWT(AC-NEW-03、AC-SEC-11)", () => {
  it("回傳 token、到期時間、topic、世代,以及連線所需的網址與公開金鑰", async () => {
    const res = await tokenReq(alice);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(Object.keys(body.data).sort()).toEqual(["apiKey", "expiresAt", "expiresInSeconds", "generation", "token", "topic", "url"]);
    expect(body.data.topic).toBe(`room:${roomId()}`);
    expect(body.data.generation).toBe(1);
    expect(body.data.expiresInSeconds).toBe(900);
    expect(body.data.apiKey).toBe("sb_publishable_local_test_key");
    expect(body.data.url).toBe(`http://127.0.0.1:54330`);
    expect(new Date(body.data.expiresAt).getTime()).toBeGreaterThan(Date.now() + 880_000);
  });

  it("JWT 是用我們的私鑰簽的 ES256:標頭有 kid,簽章用公鑰驗證通過", async () => {
    const { data } = await (await tokenReq(alice)).json();
    const { header } = decode(data.token);
    expect(header).toEqual({ alg: "ES256", typ: "JWT", kid: PUBLIC_JWK().kid });
    expect(signatureValid(data.token)).toBe(true);
    // 竄改任何一個字元都驗不過
    const parts = data.token.split(".");
    const forged = `${parts[0]}.${Buffer.from(JSON.stringify({ ...decode(data.token).payload, room_id: "x" })).toString("base64url")}.${parts[2]}`;
    expect(signatureValid(forged)).toBe(false);
  });

  it("claims 只有 role、aud、room_id、player_id、iat、exp;room_id 是內部房間 ID(不是房間代碼)", async () => {
    const { data } = await (await tokenReq(alice)).json();
    const { payload } = decode(data.token);
    expect(Object.keys(payload).sort()).toEqual(["aud", "exp", "iat", "player_id", "role", "room_id"]);
    expect(payload).toMatchObject({ role: "authenticated", aud: "authenticated", room_id: roomId(), player_id: playerId() });
    expect(payload.room_id).not.toBe(room);
    expect(Math.abs(payload.iat - Math.floor(Date.now() / 1000))).toBeLessThan(10);
    expect(payload.exp - payload.iat).toBe(900);
    const text = JSON.stringify(payload) + data.token;
    for (const secret of ["Alice", "0042", alice, room]) expect(text).not.toContain(secret);
  });

  it("有效期是設定(realtime_jwt_ttl_minutes):改成 5 分鐘 → 300 秒", async () => {
    expect(sql("update app_config set value = '5'::jsonb where name = 'realtime_jwt_ttl_minutes'").status).toBe(0);
    await new Promise((r) => setTimeout(r, 1300)); // 測試用 Worker 的設定快取是 1 秒
    const { data } = await (await tokenReq(alice)).json();
    expect(data.expiresInSeconds).toBe(300);
    const { payload } = decode(data.token);
    expect(payload.exp - payload.iat).toBe(300);
  });

  it("換新:再要一次得到新的有效 JWT(同房間、同玩家)", async () => {
    const a = (await (await tokenReq(alice)).json()).data;
    await new Promise((r) => setTimeout(r, 1100));
    const b = (await (await tokenReq(alice)).json()).data;
    expect(b.token).not.toBe(a.token);
    expect(decode(b.token).payload.iat).toBeGreaterThan(decode(a.token).payload.iat);
    expect(decode(b.token).payload.room_id).toBe(decode(a.token).payload.room_id);
    expect(signatureValid(b.token)).toBe(true);
  });

  it("不同房間的玩家得到不同的 room_id;房間由工作階段決定,請求不能指定", async () => {
    const other = await post("/api/v1/rooms", { ...CREATE, nickname: "Bob" });
    const bob = cookieOf(other);
    const bobCode = (await other.json()).data.roomCode;
    const a = decode((await (await tokenReq(alice)).json()).data.token).payload;
    const b = decode((await (await tokenReq(bob)).json()).data.token).payload;
    expect(a.room_id).not.toBe(b.room_id);
    expect(b.room_id).toBe(roomId(bobCode));
    for (const extra of [{ roomCode: room }, { room_id: roomId() }, { roomId: roomId() }]) {
      expect((await tokenReq(bob, extra)).status).toBe(400);
    }
  });
});

describe("沒有有效的工作階段就換不到 JWT(AC-NEW-02、AC-NEW-03)", () => {
  it("沒有 cookie、亂填的 cookie → INVALID_TOKEN", async () => {
    expect(await (await tokenReq(null)).json()).toEqual(INVALID);
    expect(await (await tokenReq("x".repeat(43))).json()).toEqual(INVALID);
  });

  it("登出後 → INVALID_TOKEN", async () => {
    expect((await post("/api/v1/session/logout", {}, as(alice))).status).toBe(200);
    expect(await (await tokenReq(alice)).json()).toEqual(INVALID);
  });

  it("工作階段過期(閒置或絕對上限)→ INVALID_TOKEN", async () => {
    expect(sql(`update sessions set last_seen_at = now() - interval '13 hours' where room_code = '${room}'`).status).toBe(0);
    expect(await (await tokenReq(alice)).json()).toEqual(INVALID);
  });

  it("被新登入取代後:舊工作階段換不到新的 JWT;新的可以,而且世代是 2", async () => {
    const re = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Alice", pin: "004200" });
    const fresh = cookieOf(re);
    expect(await (await tokenReq(alice)).json()).toEqual(INVALID);
    const ok = await (await tokenReq(fresh)).json();
    expect(ok.data.generation).toBe(2);
  });

  it("防跨站(AC-SESS-11):缺少自訂標頭或 Origin 不符 → 400,且不簽發", async () => {
    expect((await tokenReq(alice, {}, { "x-escape-room-client": null })).status).toBe(400);
    expect((await tokenReq(alice, {}, { origin: "https://evil.example" })).status).toBe(400);
    expect((await fetch(`${process.env.S1_BASE_URL}/api/v1/realtime-token`, { headers: as(alice) })).status).toBe(405);
  });
});

describe("簽發的 JWT 與資料庫訂閱政策一起運作(AC-SEC-11)", () => {
  const asAuthenticated = (claims: unknown, topic: string, stmt: string) =>
    sql(`begin; set local role authenticated; select set_config('request.jwt.claims', '${JSON.stringify(claims)}', true); select set_config('realtime.topic', '${topic}', true); ${stmt}; commit`);
  const lastLine = (r: { out: string }) => r.out.split("\n").filter(Boolean).at(-1);

  it("持簽發的 JWT claims 訂閱自己房間的頻道 → 讀得到事件;訂閱他房的頻道 → 讀不到", async () => {
    const other = await post("/api/v1/rooms", { ...CREATE, nickname: "Bob" });
    const bobCode = (await other.json()).data.roomCode;
    const bob = cookieOf(other);
    expect((await post("/api/v1/chat", { roomCode: room, content: "給 Alice 房間" }, as(alice))).status).toBe(200);
    expect((await post("/api/v1/chat", { roomCode: bobCode, content: "給 Bob 房間" }, as(bob))).status).toBe(200);
    const claims = decode((await (await tokenReq(alice)).json()).data.token).payload;
    expect(lastLine(asAuthenticated(claims, `room:${roomId()}`, "select count(*) from realtime.messages"))).not.toBe("0");
    expect(lastLine(asAuthenticated(claims, `room:${roomId(bobCode)}`, "select count(*) from realtime.messages"))).toBe("0");
  });
});
