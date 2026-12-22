// 熱路徑:Worker 直接以 fetch 呼叫 PostgREST 的 RPC(帶 secret key),不經 Edge Function、不使用 supabase-js。
// 資料庫的內部錯誤是 `app_error:<錯誤碼>`;只有明確允許的錯誤碼會對外,其餘一律 INTERNAL。
import { ApiError, isErrorCode, type ErrorCode } from "../../shared/errors";
import type { Ctx } from "./gateway";
import { logEvent } from "./log";

const RPC_TIMEOUT_MS = 10_000; // 房間列鎖的等待也在內

export async function callRpc<T>(ctx: Pick<Ctx, "env" | "requestId">, name: string, args: Record<string, unknown>, allowed: readonly ErrorCode[]): Promise<T> {
  const { env, requestId } = ctx;
  let res: Response;
  try {
    res = await fetch(`${env.REST_URL}/rpc/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: env.SECRET_KEY, authorization: `Bearer ${env.SECRET_KEY}` },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  } catch {
    logEvent("warn", "rpc_unreachable", requestId, { rpc: name });
    throw new ApiError("UNAVAILABLE");
  }
  if (res.ok) return (await res.json()) as T;
  let message = "";
  try { message = String(((await res.json()) as { message?: unknown }).message ?? ""); } catch { /* 非 JSON */ }
  const m = /app_error:([A-Z_]+)/.exec(message);
  const code = m?.[1];
  if (code && isErrorCode(code) && allowed.includes(code)) throw new ApiError(code);
  logEvent("error", "rpc_failed", requestId, { rpc: name, status: res.status, code: code ?? "none" });
  throw new ApiError("INTERNAL");
}
