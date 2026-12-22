// 即時推送的授權(SPEC §10):Worker 用自己持有的 ES256 私鑰簽發短效 JWT,claims 含房間與玩家,
// 不含任何 Supabase Auth 使用者。該金鑰以「匯入自己的簽章金鑰」方式註冊到 Supabase(Standby 即可,
// Supabase 只驗證、不簽發)。realtime.messages 的訂閱政策只放行 topic 等於 room:<JWT 的 room_id>。
import { z } from "zod";
import type { Env, Route } from "./gateway";

interface SigningKey { key: CryptoKey; kid: string }
let cached: { raw: string; key: SigningKey } | null = null;

/** 讀取並匯入私鑰;沒設定或格式不對就拋出(路由會回 INTERNAL,不簽發任何東西——失敗即關閉)。 */
async function signingKey(env: Env): Promise<SigningKey> {
  const raw = env.REALTIME_JWT_PRIVATE_JWK;
  if (!raw) throw new Error("realtime signing key not configured");
  if (cached && cached.raw === raw) return cached.key;
  const jwk = JSON.parse(raw) as JsonWebKey & { kid?: string };
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || !jwk.kid) throw new Error("realtime signing key must be an ES256 private JWK with kid");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  cached = { raw, key: { key, kid: jwk.kid } };
  return cached.key;
}

const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlJson = (v: unknown): string => b64url(new TextEncoder().encode(JSON.stringify(v)));

export interface RealtimeClaims { room_id: string; player_id: string }

/** 簽發 ES256 JWT(簽章是 IEEE P1363 的 r‖s,JWS 的要求;WebCrypto 的 ECDSA 預設就是這個格式)。 */
export async function signRealtimeJwt(env: Env, claims: RealtimeClaims, ttlSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): Promise<{ token: string; exp: number }> {
  const { key, kid } = await signingKey(env);
  const exp = nowSeconds + ttlSeconds;
  const head = b64urlJson({ alg: "ES256", typ: "JWT", kid });
  const body = b64urlJson({ role: "authenticated", aud: "authenticated", room_id: claims.room_id, player_id: claims.player_id, iat: nowSeconds, exp });
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`));
  return { token: `${head}.${body}.${b64url(sig)}`, exp };
}

/**
 * 換新端點:需要有效的工作階段(登出、過期、被取代的一律 INVALID_TOKEN,所以換不到新的 JWT)。
 * 房間與玩家完全由工作階段決定,請求本文不接受任何欄位。
 * 回傳連線所需的一切:token、到期時間、topic、世代(判斷「是不是自己被取代」)、Realtime 的網址與公開金鑰(publishable key)。
 */
const realtimeToken: Route = {
  method: "POST",
  path: "/api/v1/realtime-token",
  auth: "session",
  schema: z.object({}).strict(),
  handler: async (ctx) => {
    const session = ctx.session!;
    const cfg = await ctx.getConfig();
    const ttl = cfg.int("realtime_jwt_ttl_minutes") * 60;
    const { token, exp } = await signRealtimeJwt(ctx.env, { room_id: session.roomId, player_id: session.playerId }, ttl);
    return {
      token,
      expiresAt: new Date(exp * 1000).toISOString(),
      expiresInSeconds: ttl,
      topic: `room:${session.roomId}`,
      generation: session.generation,
      url: new URL(ctx.env.REST_URL).origin,
      apiKey: ctx.env.SUPABASE_PUBLISHABLE_KEY ?? "",
    };
  },
};

export const realtimeRoutes: Route[] = [realtimeToken];
