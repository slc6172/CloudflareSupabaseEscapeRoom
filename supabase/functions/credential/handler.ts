// Credential Service:PIN 雜湊與寫入資料庫的唯一入口(SPEC §2、§8)。
// Worker 的 CPU 上限(免費方案每次 10 ms)不夠做 PBKDF2,所以雜湊在這裡做。
// 以 apikey 標頭驗證呼叫者(平台的 JWT 驗證已關閉,見 supabase/config.toml)。
import { hashPin, newSaltHex, PIN_PARAMS } from "./hash.ts";
import { checkNickname, checkPin, checkRoomCode, checkSessionHash, checkThemeId, normalizeNicknameKey } from "./validation.ts";

export interface Deps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
}

const CODES = new Set([
  "INVALID_TOKEN", "BAD_CREDENTIALS", "ROOM_NOT_FOUND", "INVALID_INPUT", "THROTTLED", "INTERNAL",
  "ROOM_FULL", "RATE_LIMITED", "CAPACITY", "CAPTCHA_REQUIRED", "UNAVAILABLE",
]);
const STATUS: Record<string, number> = {
  INVALID_TOKEN: 401, BAD_CREDENTIALS: 401, ROOM_NOT_FOUND: 404, INVALID_INPUT: 400, THROTTLED: 429, INTERNAL: 500,
  ROOM_FULL: 409, RATE_LIMITED: 429, CAPACITY: 503, CAPTCHA_REQUIRED: 403, UNAVAILABLE: 503,
};
const MAX_BODY = 4096;
const MIN_PEPPER = 32;
// 各動作只接受自己的欄位;呼叫者不能自己帶雜湊、鹽、暱稱鍵等任何其他東西。
const FIELDS: Record<string, string[]> = {
  create_room: ["action", "themeId", "nickname", "pin", "sessionHash"],
  join_room: ["action", "roomCode", "nickname", "pin", "sessionHash", "ipHash", "captchaVerified"],
};
/** 並行註冊同一暱稱時,資料庫會回報鹽已變(CREDENTIAL_STALE);最多嘗試這麼多次(讀憑證 → 雜湊 → 提交)。 */
const MAX_JOIN_ATTEMPTS = 2;

function fail(code: string): Response {
  return Response.json({ ok: false, error: { code } }, { status: STATUS[code] ?? 500, headers: { "cache-control": "no-store" } });
}

/** 定時間字串比較(避免從回應時間推測金鑰)。 */
function constantTimeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

/** 呼叫者必須帶著 SUPABASE_SECRET_KEYS 裡「具名」金鑰的值(預設名稱 worker,可用 CREDENTIAL_KEY_NAMES 覆寫)。 */
function authorized(req: Request, env: Deps["env"]): boolean {
  const key = req.headers.get("apikey");
  if (!key) return false;
  let keys: Record<string, string>;
  try { keys = JSON.parse(env.SUPABASE_SECRET_KEYS ?? "{}"); } catch { return false; }
  const names = (env.CREDENTIAL_KEY_NAMES ?? "worker").split(",").map((s) => s.trim()).filter(Boolean);
  let ok = false;
  for (const name of names) {
    const expected = keys[name];
    if (typeof expected === "string" && expected.length > 0 && constantTimeEqual(key, expected)) ok = true;
  }
  return ok;
}

async function readBody(req: Request): Promise<unknown> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY) throw new Error("too large");
  const text = await req.text();
  if (text.length > MAX_BODY) throw new Error("too large");
  return JSON.parse(text);
}

interface RpcResult { ok: true; json: unknown }
interface RpcFailure { ok: false; code: string }

/** 呼叫資料庫 RPC。內部錯誤以 app_error:<碼> 回報;其餘一律視為 INTERNAL。 */
async function callRpc(deps: Deps, apikey: string, name: string, args: Record<string, unknown>): Promise<RpcResult | RpcFailure> {
  const restUrl = deps.env.REST_URL ?? `${deps.env.SUPABASE_URL}/rest/v1`;
  let res: Response;
  try {
    res = await deps.fetch(`${restUrl}/rpc/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey, authorization: `Bearer ${apikey}` },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, code: "UNAVAILABLE" };
  }
  const text = await res.text();
  let json: { message?: string } | null = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const m = /app_error:([A-Z_]+)/.exec(json?.message ?? "");
    const code = m && (CODES.has(m[1]) || m[1] === "CREDENTIAL_STALE") ? m[1] : "INTERNAL";
    console.error(JSON.stringify({ level: "warn", event: "rpc_rejected", rpc: name, code, status: res.status }));
    return { ok: false, code };
  }
  return { ok: true, json };
}

const done = (json: unknown) => Response.json({ ok: true, data: json }, { headers: { "cache-control": "no-store" } });

interface StoredCredential { pin_salt: string; pin_hash: string; pin_params: string }
interface CredentialLookup { player: StoredCredential | null; throttled?: boolean; captcha_required?: boolean }

/** Worker 帶來的 IP 雜湊(每月輪換密鑰的 HMAC 截斷值);沒有就是 undefined(資料庫用共同的一列)。 */
const IP_HASH = /^[0-9a-f]{1,64}$/;

async function joinRoom(deps: Deps, apikey: string, pepper: string, input: { roomCode: string; nickname: string; pin: string; sessionHash: string; ipHash?: string; captchaVerified: boolean }): Promise<Response> {
  const nicknameKey = normalizeNicknameKey(input.nickname);
  for (let attempt = 0; attempt < MAX_JOIN_ATTEMPTS; attempt++) {
    // 1. 鎖外讀取憑證:沒有玩家 = 註冊(新鹽);有玩家 = 用他自己的鹽重算並比對。
    const cred = await callRpc(deps, apikey, "get_player_credential", { p_room_code: input.roomCode, p_nickname_key: nicknameKey, p_ip_hash: input.ipHash ?? null });
    if (!cred.ok) return fail(cred.code);
    const lookup = (cred.json ?? { player: null }) as CredentialLookup;
    // 等待期間與需要人機驗證時,連 PBKDF2 都不做(資料庫在鎖內會再檢查一次,這裡只是省下昂貴的雜湊)。
    if (lookup.throttled === true) return fail("THROTTLED");
    if (lookup.captcha_required === true && !input.captchaVerified) return fail("CAPTCHA_REQUIRED");
    const stored = lookup.player ?? null;
    if (stored !== null && stored.pin_params !== PIN_PARAMS) {
      console.error(JSON.stringify({ level: "error", event: "unsupported_pin_params" }));
      return fail("INTERNAL");
    }
    const salt = stored?.pin_salt ?? newSaltHex();
    // 2. 昂貴的 PBKDF2 在取鎖之前完成。
    const hash = await hashPin(input.pin, salt, pepper);
    // 3. 提交:資料庫在房間列鎖內只做比對與寫入。
    const res = await callRpc(deps, apikey, "join_room", {
      p_room_code: input.roomCode, p_nickname: input.nickname, p_nickname_key: nicknameKey,
      p_pin_salt: salt, p_pin_hash: hash, p_pin_params: PIN_PARAMS, p_session_hash: input.sessionHash,
      p_ip_hash: input.ipHash ?? null, p_captcha_verified: input.captchaVerified,
    });
    // BAD_CREDENTIALS 是「結果」而不是例外(例外會把剛寫入的失敗紀錄一起回滾)。
    if (res.ok) {
      const err = (res.json as { error?: unknown } | null)?.error;
      if (typeof err === "string") return fail(CODES.has(err) ? err : "INTERNAL");
      return done(res.json);
    }
    if (res.code !== "CREDENTIAL_STALE") return fail(res.code);
    // 並行註冊了同一暱稱:重新取得(現在存在的)憑證再試一次。
  }
  return fail("UNAVAILABLE");
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const { env } = deps;
  try {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    if (!authorized(req, env)) return fail("INVALID_TOKEN");

    if ((req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return fail("INVALID_INPUT");
    let body: unknown;
    try { body = await readBody(req); } catch { return fail("INVALID_INPUT"); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return fail("INVALID_INPUT");
    const b = body as Record<string, unknown>;
    const action = typeof b.action === "string" && Object.hasOwn(FIELDS, b.action) ? b.action : null;
    if (action === null) return fail("INVALID_INPUT");
    if (Object.keys(b).some((k) => !FIELDS[action].includes(k))) return fail("INVALID_INPUT");

    // 先做便宜的檢查:無效輸入不進行 PBKDF2、不碰資料庫。
    const nickname = checkNickname(b.nickname);
    if (nickname === null || !checkPin(b.pin) || !checkSessionHash(b.sessionHash)) return fail("INVALID_INPUT");
    if (action === "create_room" && !checkThemeId(b.themeId)) return fail("INVALID_INPUT");
    if (action === "join_room" && !checkRoomCode(b.roomCode)) return fail("INVALID_INPUT");
    if (action === "join_room" && b.ipHash !== undefined && !(typeof b.ipHash === "string" && IP_HASH.test(b.ipHash))) return fail("INVALID_INPUT");
    if (action === "join_room" && b.captchaVerified !== undefined && typeof b.captchaVerified !== "boolean") return fail("INVALID_INPUT");

    // pepper 缺少或太短:失敗關閉,絕不退回成沒有 pepper 的雜湊。
    const pepper = env.PIN_PEPPER ?? "";
    if (pepper.length < MIN_PEPPER) {
      console.error(JSON.stringify({ level: "error", event: "pepper_missing_or_short" }));
      return fail("INTERNAL");
    }
    const apikey = req.headers.get("apikey")!;

    if (action === "join_room") {
      return await joinRoom(deps, apikey, pepper, {
        roomCode: b.roomCode as string, nickname, pin: b.pin, sessionHash: b.sessionHash,
        ipHash: b.ipHash as string | undefined, captchaVerified: b.captchaVerified === true,
      });
    }

    const salt = newSaltHex();
    const hash = await hashPin(b.pin, salt, pepper);
    const res = await callRpc(deps, apikey, "create_room", {
      p_theme_id: b.themeId, p_nickname: nickname, p_nickname_key: normalizeNicknameKey(nickname),
      p_pin_salt: salt, p_pin_hash: hash, p_pin_params: PIN_PARAMS, p_session_hash: b.sessionHash,
    });
    return res.ok ? done(res.json) : fail(res.code);
  } catch {
    console.error(JSON.stringify({ level: "error", event: "unhandled" }));
    return fail("INTERNAL");
  }
}
