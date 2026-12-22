// Cloudflare Turnstile 伺服端驗證(SPEC §8):建房入口一律要求;失敗關閉(服務無回應不當作通過)。
import { ApiError } from "../../shared/errors";
import type { Env } from "./gateway";
import { logEvent } from "./log";

const DEFAULT_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** 回傳 true = 通過;false = token 缺少或無效。服務故障拋出 UNAVAILABLE;密鑰未設定拋出 INTERNAL。 */
export async function verifyTurnstile(env: Env, token: string | undefined, ip: string | null, requestId: string): Promise<boolean> {
  if (!env.TURNSTILE_SECRET_KEY) {
    logEvent("error", "turnstile_secret_missing", requestId);
    throw new ApiError("INTERNAL");
  }
  if (!token) return false;
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
  if (ip) form.set("remoteip", ip);
  let res: Response;
  try {
    res = await fetch(env.TURNSTILE_VERIFY_URL ?? DEFAULT_VERIFY_URL, { method: "POST", body: form, signal: AbortSignal.timeout(5000) });
  } catch {
    logEvent("warn", "turnstile_unreachable", requestId);
    throw new ApiError("UNAVAILABLE");
  }
  if (!res.ok) {
    logEvent("warn", "turnstile_error_status", requestId, { status: res.status });
    throw new ApiError("UNAVAILABLE");
  }
  let json: { success?: unknown } | null = null;
  try { json = (await res.json()) as { success?: unknown }; } catch { /* 下面處理 */ }
  if (json === null || typeof json !== "object") throw new ApiError("UNAVAILABLE");
  return json.success === true;
}
