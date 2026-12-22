import type { ZodType } from "zod";
import { ApiError, HTTP_STATUS, type ErrorBody, type ErrorCode } from "../../shared/errors";
import { logEvent } from "./log";
import { loadConfig, type Config } from "./config";
import { normalizeRoomCode, containsUnstorableText } from "../../shared/validation";
import { recordSecurityEvent } from "./security-events";
import { SESSION_COOKIE, getCookie, resolveSession, type Session } from "./session";
import { isBraked, type LimiterName, type RateLimitBinding } from "./brake";

/** 單一請求本文的上限(位元組)。message_max 2000 字以 UTF-8 最多 8 KB,留餘裕。 */
export const MAX_BODY_BYTES = 16 * 1024;
export const CLIENT_HEADER = "x-escape-room-client";
export const CLIENT_HEADER_VALUE = "web";

export interface Env {
  REST_URL: string;
  SECRET_KEY: string;
  /** 設定快取時間(毫秒),預設 60000;只供測試縮短。 */
  CONFIG_CACHE_TTL_MS?: string;
  /** Credential Service(Supabase Edge Function)的網址;部署時由 SUPABASE_PROJECT_REF 帶入。 */
  CREDENTIAL_URL?: string;
  /** Cloudflare Turnstile 的伺服端密鑰(執行期密鑰,不經 CI)。 */
  TURNSTILE_SECRET_KEY?: string;
  /** 只供測試把 siteverify 指到假的伺服器;正式環境不設定(用 Cloudflare 的網址)。 */
  TURNSTILE_VERIFY_URL?: string;
  /** 安全事件的 IP 雜湊主密鑰(執行期密鑰,不經 CI)。沒有設定時 IP 雜湊為 NULL。 */
  IP_HASH_SECRET?: string;
  /** Realtime 的 JWT 簽章私鑰(ES256 的 JWK 字串,含 kid;執行期密鑰,不經 CI)。沒設定時 realtime-token 端點失敗即關閉。 */
  REALTIME_JWT_PRIVATE_JWK?: string;
  /** Supabase 的 publishable key(公開、非密鑰):給瀏覽器連線 Realtime 用,由部署流程以 `--var` 帶入。 */
  SUPABASE_PUBLISHABLE_KEY?: string;
  /** 只在測試由 `--var` 開啟;部署設定檔裡不可出現。 */
  ENABLE_TEST_ROUTES?: string;
  /** 只在測試由 `--var` 設為 1,關閉 Rate Limiting 煞車(否則既有測試的大量建房會誤觸發);部署設定檔裡不可出現。 */
  DISABLE_RATE_LIMIT?: string;
  /** Rate Limiting 綁定(wrangler.jsonc 的 ratelimits):一般、建房、加入。key 是 IP 雜湊。 */
  API_LIMITER?: RateLimitBinding;
  CREATE_LIMITER?: RateLimitBinding;
  JOIN_LIMITER?: RateLimitBinding;
}

export interface Ctx {
  request: Request;
  env: Env;
  requestId: string;
  /** 已通過嚴格 schema 驗證的 JSON 本文(GET 為 undefined)。 */
  body: unknown;
  /** 取得執行期設定(約 60 秒快取)。資料庫不可用且沒有舊值時拋出 UNAVAILABLE。 */
  getConfig: () => Promise<Config>;
  /** 在回應之後執行的背景工作(例如寫入安全事件)。 */
  waitUntil: (promise: Promise<unknown>) => void;
  /** 只有 auth: "session" 的路由才有值。 */
  session?: Session;
}

export interface Route {
  method: "GET" | "POST";
  path: string;
  /** schema 可以是函式,以便依執行期設定決定上限(例如 message_max)。 */
  schema?: ZodType | ((cfg: Config) => ZodType);
  /** "session":需要有效的工作階段,否則回 INVALID_TOKEN 並記錄安全事件。 */
  auth?: "session";
  /** 這個路由額外的 IP 煞車(在一般煞車之外);在驗證 CSRF、解析本文之前就判斷。 */
  limiter?: Exclude<LimiterName, "API_LIMITER">;
  /** 回傳 Response 則原樣送出;回傳其他值則包成 `{ ok: true, data }`。 */
  handler: (ctx: Ctx) => Promise<Response | unknown> | Response | unknown;
}

export function errorResponse(code: ErrorCode): Response {
  const body: ErrorBody = { ok: false, error: { code } };
  return Response.json(body, { status: HTTP_STATUS[code] });
}

export async function handle(
  request: Request, env: Env, routes: Route[], requestId: string, waitUntil: (p: Promise<unknown>) => void = () => {},
): Promise<Response> {
  try {
    // 第一道:一般煞車(所有 /api/*,包含不存在的路徑與錯誤的方法)。在任何解析、驗證、資料庫存取之前。
    if (await isBraked(request, env, "API_LIMITER", requestId)) return errorResponse("RATE_LIMITED");
    if (request.method !== "GET" && request.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    }
    const { pathname } = new URL(request.url);
    const matches = routes.filter((r) => r.path === pathname);
    if (matches.length === 0) return errorResponse("INVALID_INPUT");
    const route = matches.find((r) => r.method === request.method);
    if (!route) return new Response(null, { status: 405, headers: { allow: matches.map((r) => r.method).join(", ") } });
    // 第二道:建房與加入有各自更嚴的煞車(每個 IP 雜湊每 60 秒 10 與 30 次)。
    if (route.limiter && await isBraked(request, env, route.limiter, requestId)) return errorResponse("RATE_LIMITED");

    let body: unknown;
    if (route.method === "POST") {
      // 順序固定:CSRF → Content-Type → 大小 → JSON → schema。任何一步失敗都不會進入處理器。
      assertSameOriginBrowserRequest(request, requestId);
      assertJsonContentType(request);
      const raw = await readBodyLimited(request, MAX_BODY_BYTES);
      body = parseJsonObject(raw);
      // 資料庫無法儲存的字串(NUL、落單的代理字元)在這裡集中擋下,涵蓋所有路由(含未來新增的),不必等到資料庫才失敗成 INTERNAL。
      if (containsUnstorableText(body)) throw new ApiError("INVALID_INPUT");
      if (route.schema) {
        const schema = typeof route.schema === "function" ? route.schema(await loadConfig(env)) : route.schema;
        const parsed = schema.safeParse(body);
        if (!parsed.success) throw new ApiError("INVALID_INPUT");
        body = parsed.data;
      }
    }
    const ctx: Ctx = { request, env, requestId, body, getConfig: () => loadConfig(env), waitUntil };

    if (route.auth === "session") {
      // 在 CSRF、格式與 schema 驗證之後才檢查 session;session 原值絕不進入日誌或安全事件。
      const token = getCookie(request, SESSION_COOKIE);
      let session = token ? await resolveSession(env, token) : null;
      const claimed = typeof (body as { roomCode?: unknown } | undefined)?.roomCode === "string" ? normalizeRoomCode((body as { roomCode: string }).roomCode) : null;
      // 工作階段只對自己的房間有效:請求指定了別的房間(或不存在的房間)一律視為無效,而且回應與無效 session 相同。
      if (session && claimed !== null && claimed !== session.roomCode) session = null;
      if (!session) {
        recordSecurityEvent(ctx, { type: "INVALID_TOKEN", roomCode: claimed });
        logEvent("warn", "session_invalid", requestId);
        throw new ApiError("INVALID_TOKEN");
      }
      ctx.session = session;
    }

    const out = await route.handler(ctx);
    return out instanceof Response ? out : Response.json({ ok: true, data: out });
  } catch (e) {
    if (e instanceof ApiError) return errorResponse(e.code);
    // 只記錄例外名稱;例外訊息可能含內部細節,不寫進日誌。
    logEvent("error", "unhandled_exception", requestId, { name: e instanceof Error ? e.name : "unknown" });
    return errorResponse("INTERNAL");
  }
}

function assertSameOriginBrowserRequest(request: Request, requestId: string): void {
  const own = new URL(request.url).origin;
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  let reason: string | null = null;
  if (request.headers.get(CLIENT_HEADER) !== CLIENT_HEADER_VALUE) reason = "missing_client_header";
  else if (origin !== own) reason = "origin_mismatch";
  else if (site !== null && site !== "same-origin") reason = "cross_site";
  if (reason) {
    logEvent("warn", "csrf_rejected", requestId, { reason, origin, site });
    throw new ApiError("INVALID_INPUT");
  }
}

function assertJsonContentType(request: Request): void {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new ApiError("INVALID_INPUT");
}

async function readBodyLimited(request: Request, max: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > max) throw new ApiError("INVALID_INPUT");
  if (!request.body) throw new ApiError("INVALID_INPUT");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel(); throw new ApiError("INVALID_INPUT"); }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.byteLength; }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(all); } catch { throw new ApiError("INVALID_INPUT"); }
}

function parseJsonObject(text: string): Record<string, unknown> {
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new ApiError("INVALID_INPUT"); }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new ApiError("INVALID_INPUT");
  return v as Record<string, unknown>;
}
