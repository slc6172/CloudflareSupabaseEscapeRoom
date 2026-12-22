// 安全事件的寫入端(SPEC §13、§17、§18)。
// - 只帶入白名單欄位:類型、房間代碼、暱稱鍵;其餘(session、PIN、聊天內容、完整 IP)絕不離開這個函式。
// - IP 只以 HMAC 截斷值記錄:每月的子密鑰 = HMAC(主密鑰, "ip-hash-month:YYYY-MM"),所以同一個 IP 每個月的雜湊都不同,
//   且沒有主密鑰就無法回推(IPv4 只有 32 位元,不加密鑰的雜湊可以被窮舉)。
// - 寫入是盡力而為:用 waitUntil 在回應之後送出,失敗只記一行日誌,不影響請求。
import { SECURITY_EVENT_TYPES, type SecurityEventType } from "../../shared/security-events";
import type { Ctx } from "./gateway";
import { logEvent } from "./log";

export interface SecurityEventInput {
  type: SecurityEventType;
  roomCode?: string | null;
  nicknameKey?: string | null;
}

const enc = new TextEncoder();
const MAX_INPUT = 200; // 送去資料庫前先截斷;資料庫會再清理一次

async function hmac(key: Uint8Array, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); // 轉型:測試專案(Node 型別)把 Uint8Array 視為 ArrayBufferLike,workerd 沒有這個差別
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(message)));
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export async function hashIp(secret: string, ip: string, now: Date): Promise<string> {
  const month = now.toISOString().slice(0, 7); // YYYY-MM
  const monthKey = await hmac(enc.encode(secret), `ip-hash-month:${month}`);
  return toHex(await hmac(monthKey, ip)).slice(0, 16);
}

function currentTime(ctx: Pick<Ctx, "request" | "env">): Date {
  // 只有測試環境可以用標頭指定時間(驗證每月輪換)。
  if (ctx.env.ENABLE_TEST_ROUTES === "1") {
    const t = ctx.request.headers.get("x-test-now");
    if (t && !Number.isNaN(Date.parse(t))) return new Date(t);
  }
  return new Date();
}

/** 這個請求的 IP 雜湊(每月輪換密鑰的 HMAC 截斷值,16 位十六進位);取不到 IP 或沒有密鑰時是 null。節流與安全事件共用。 */
export async function requestIpHash(ctx: Pick<Ctx, "request" | "env">): Promise<string | null> {
  const ip = ctx.request.headers.get("cf-connecting-ip");
  return ip && ctx.env.IP_HASH_SECRET ? hashIp(ctx.env.IP_HASH_SECRET, ip, currentTime(ctx)) : null;
}

const clip = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v.slice(0, MAX_INPUT) : null);

export function recordSecurityEvent(ctx: Pick<Ctx, "request" | "env" | "requestId" | "waitUntil">, input: SecurityEventInput): void {
  // 只取白名單欄位,忽略呼叫端多帶的任何東西。
  const { type } = input;
  if (!(SECURITY_EVENT_TYPES as readonly string[]).includes(type)) throw new TypeError("unknown security event type");
  const roomCode = clip(input.roomCode);
  const nicknameKey = clip(input.nicknameKey);

  const send = async (): Promise<void> => {
    const ipHash = await requestIpHash(ctx);
    const res = await fetch(`${ctx.env.REST_URL}/rpc/record_security_event`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: ctx.env.SECRET_KEY, authorization: `Bearer ${ctx.env.SECRET_KEY}` },
      body: JSON.stringify({ p_event_type: type, p_room_code: roomCode, p_nickname_key: nicknameKey, p_ip_hash: ipHash }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`record failed ${res.status}`);
  };
  ctx.waitUntil(send().catch(() => logEvent("warn", "security_event_failed", ctx.requestId, { type })));
}
