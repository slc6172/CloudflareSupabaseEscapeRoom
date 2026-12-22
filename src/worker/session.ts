// 工作階段:cookie 只存隨機值,資料庫只存它的 SHA-256(SPEC §7)。
import { logEvent } from "./log";
import { ApiError } from "../../shared/errors";
import { sha256Hex } from "./crypto";
import type { Env } from "./gateway";

export const SESSION_COOKIE = "__Host-session";
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** sessionHash:資料庫只認它(SHA-256);原值絕不離開 cookie 與這個函式。 */
export interface Session { playerId: string; roomCode: string; nickname: string; sessionHash: string; roomId: string; generation: number }

/** 會話 cookie:HttpOnly、Secure、SameSite=Strict、__Host- 前綴(Path=/、無 Domain)、沒有到期時間。 */
export const sessionCookie = (token: string): string => `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`;

/** 登出時清除 cookie:同名、同屬性、立即到期(Max-Age=0),值為空。 */
export const clearedSessionCookie = (): string => `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

/**
 * 解析工作階段。格式不對或不存在 → null;資料庫無法確認 → UNAVAILABLE
 * (不要因為資料庫的短暫故障就把人當成「已登出」)。
 */
export async function resolveSession(env: Env, token: string): Promise<Session | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const sessionHash = await sha256Hex(token);
  let res: Response;
  try {
    res = await fetch(`${env.REST_URL}/rpc/resolve_session`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: env.SECRET_KEY, authorization: `Bearer ${env.SECRET_KEY}` },
      body: JSON.stringify({ p_session_hash: sessionHash }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new ApiError("UNAVAILABLE");
  }
  if (!res.ok) throw new ApiError("UNAVAILABLE");
  const json: unknown = await res.json();
  if (json === null) return null; // 沒有這個工作階段
  // 上游回了「不是 null」的東西:必須是完整、型別正確的工作階段列,否則視為上游違反約定(INTERNAL),
  // 絕不用 undefined 欄位拼出一個「看起來已驗證」的工作階段(驗證不可以在形狀異常時放行)。
  const row = parseSessionRow(json);
  if (!row) { logEvent("error", "resolve_session_bad_shape", "-", {}); throw new ApiError("INTERNAL"); }
  return { playerId: row.player_id, roomCode: row.room_code, nickname: row.nickname, sessionHash, roomId: row.room_id, generation: row.generation };
}

interface SessionRow { player_id: string; room_code: string; nickname: string; room_id: string; generation: number }
const nonEmptyString = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
function parseSessionRow(x: unknown): SessionRow | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  const r = x as Record<string, unknown>;
  if (!nonEmptyString(r.player_id, 64) || !nonEmptyString(r.room_code, 40) || !nonEmptyString(r.nickname, 100) || !nonEmptyString(r.room_id, 64)) return null;
  if (typeof r.generation !== "number" || !Number.isSafeInteger(r.generation) || r.generation < 0) return null;
  return { player_id: r.player_id, room_code: r.room_code, nickname: r.nickname, room_id: r.room_id, generation: r.generation };
}
