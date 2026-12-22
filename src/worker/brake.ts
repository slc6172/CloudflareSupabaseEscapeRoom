// IP 層濫用煞車:Cloudflare Workers 的 Rate Limiting 綁定。
// 這只是「擋住明顯洪水」的粗略煞車,不是精確配額:各機房獨立計數、最終一致;突發時放行「設定值」或「設定值 + 1」,
// 持續流量比設定值多約 16% 到 30%(平台探測實測)。需要精確的限制(聊天、答題、登入失敗、容量)一律在資料庫。
// 被擋的請求立即回 RATE_LIMITED,不碰資料庫、不寫安全事件(否則洪水會變成資料庫寫入)。
import type { Ctx, Env } from "./gateway";
import { logEvent } from "./log";
import { requestIpHash } from "./security-events";

/** Cloudflare Rate Limiting 綁定的介面(只用到 limit())。 */
export interface RateLimitBinding { limit(options: { key: string }): Promise<{ success: boolean }> }
export type LimiterName = "API_LIMITER" | "CREATE_LIMITER" | "JOIN_LIMITER";

/** key 只放 IP 雜湊(月輪換、截斷);取不到 IP 或沒有密鑰時共用一個固定 key(不會因為沒有 IP 就繞過煞車)。 */
export async function brakeKey(ctx: Pick<Ctx, "request" | "env">): Promise<string> {
  return (await requestIpHash(ctx)) ?? "no-ip";
}

/**
 * 回傳 true 表示這個請求應該被擋下。綁定不存在(本機工具)、被測試關閉、或綁定本身出錯時一律放行:
 * 煞車壞掉不該讓整個遊戲跟著壞(失敗開放);精確的上限在資料庫。
 */
export async function isBraked(request: Request, env: Env, name: LimiterName, requestId: string): Promise<boolean> {
  if (env.DISABLE_RATE_LIMIT === "1") return false;
  const binding = env[name];
  if (!binding) return false;
  try {
    const { success } = await binding.limit({ key: await brakeKey({ request, env }) });
    if (success) return false;
    logEvent("warn", "rate_limit_brake", requestId, { limiter: name });
    return true;
  } catch {
    logEvent("warn", "rate_limit_binding_error", requestId, { limiter: name });
    return false;
  }
}
