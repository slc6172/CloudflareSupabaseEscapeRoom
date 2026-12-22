// 建房與工作階段續用的端點(SPEC §9、§11)。
import { z } from "zod";
import { ApiError, isErrorCode, type ErrorCode } from "../../shared/errors";
import { SLUG, normalizeNicknameKey, normalizeRoomCode, validateNickname, validatePin, validateRoomCode } from "../../shared/validation";
import type { Config } from "./config";
import { newSessionToken, sha256Hex } from "./crypto";
import type { Ctx, Route } from "./gateway";
import { logEvent } from "./log";
import { recordSecurityEvent, requestIpHash } from "./security-events";
import { callRpc } from "./rpc";
import { clearedSessionCookie, getCookie, SESSION_COOKIE, sessionCookie } from "./session";
import { verifyTurnstile } from "./turnstile";

/** 用戶端設定:只含展示用常數(AC-VAL-09)。絕不放金鑰、雜湊或任何內部資訊。 */
export function clientConfig(cfg: Config) {
  return {
    nicknameMax: cfg.int("nickname_max"),
    pinMin: cfg.int("pin_min"),
    pinMax: cfg.int("pin_max"),
    messageMax: cfg.int("message_max"),
    roomCodeLength: cfg.int("room_code_length"),
    chatMinIntervalMs: cfg.int("chat_min_interval_ms"),
    answerMinIntervalMs: cfg.int("answer_min_interval_ms"),
    fallbackPollSeconds: cfg.int("fallback_poll_seconds"),
  };
}

export interface DbMedia { kind: string; path: string; alt: string; width: number | null; height: number | null }
export interface DbRoomState {
  room_code: string; theme: { theme_id: string; name: string }; status: "active" | "solved";
  progress: number; total: number; question: string | null; last_seq: number;
  /** 已解關卡編號(1 到 P−1;破關後為全部),用來列出可回顧的關卡。 */
  solved_stages: number[];
  /** 目前這一關的附檔(只有抵達才有;沒有附圖或已破關是空陣列)。path 是隨機的發佈路徑。 */
  media: DbMedia[];
  /** 加入/登入時由資料庫回傳:玩家的顯示暱稱(重新登入時是第一次的暱稱)。 */
  nickname?: string;
}
export const roomView = (s: DbRoomState) => ({
  roomCode: s.room_code, theme: { id: s.theme.theme_id, name: s.theme.name },
  status: s.status, progress: s.progress, total: s.total, question: s.question, lastSeq: s.last_seq,
  solvedStages: s.solved_stages,
  media: s.media ?? [],
});

// 從 Credential Service 原樣對外的錯誤碼;其餘(包含它對呼叫者驗證失敗)一律視為內部錯誤。
const PASS_THROUGH = new Set<ErrorCode>(["INVALID_INPUT", "UNAVAILABLE", "CAPACITY", "ROOM_FULL", "RATE_LIMITED", "BAD_CREDENTIALS", "ROOM_NOT_FOUND", "THROTTLED", "CAPTCHA_REQUIRED"]);

async function callCredentialService(ctx: Ctx, payload: Record<string, unknown>): Promise<DbRoomState> {
  const { env, requestId } = ctx;
  if (!env.CREDENTIAL_URL) {
    logEvent("error", "credential_url_missing", requestId);
    throw new ApiError("INTERNAL");
  }
  let res: Response;
  try {
    res = await fetch(env.CREDENTIAL_URL, {
      method: "POST",
      // 只送 apikey:新式金鑰放在 Authorization 標頭,平台的 JWT 驗證(若開啟)會因為它不是 JWT 而拒絕。
      headers: { "content-type": "application/json", apikey: env.SECRET_KEY },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000), // PBKDF2 約 120 ms;留足冷啟動與網路餘裕
    });
  } catch {
    logEvent("warn", "credential_unreachable", requestId);
    throw new ApiError("UNAVAILABLE");
  }
  let json: { ok?: boolean; data?: DbRoomState; error?: { code?: unknown } } | null = null;
  try { json = await res.json(); } catch { /* 下面處理 */ }
  if (res.ok && json?.ok === true && json.data) return json.data;
  const code = json?.error?.code;
  if (isErrorCode(code) && PASS_THROUGH.has(code)) throw new ApiError(code);
  logEvent("error", "credential_failed", requestId, { status: res.status, code: typeof code === "string" ? code : "none" });
  throw new ApiError("INTERNAL");
}

const createSchema = (cfg: Config) =>
  z.object({
    themeId: z.string().max(40).regex(SLUG),
    nickname: z.string(),
    pin: z.string(),
    turnstileToken: z.string().max(2048).optional(),
  }).strict().superRefine((v, c) => {
    if (!validateNickname(v.nickname, cfg.int("nickname_max")).ok) c.addIssue({ code: "custom", message: "nickname", path: ["nickname"] });
    if (!validatePin(v.pin, cfg.int("pin_min"), cfg.int("pin_max")).ok) c.addIssue({ code: "custom", message: "pin", path: ["pin"] });
  });

const createRoom: Route = {
  method: "POST",
  path: "/api/v1/rooms",
  limiter: "CREATE_LIMITER",
  schema: createSchema,
  handler: async (ctx) => {
    const body = ctx.body as { themeId: string; nickname: string; pin: string; turnstileToken?: string };
    const cfg = await ctx.getConfig();
    const nickname = validateNickname(body.nickname, cfg.int("nickname_max"));
    if (!nickname.ok) throw new ApiError("INVALID_INPUT"); // schema 已檢查過,這裡只是讓型別縮窄

    // 順序固定:輸入驗證(便宜)→ 人機驗證 → 雜湊與寫入(昂貴)。
    const human = await verifyTurnstile(ctx.env, body.turnstileToken, ctx.request.headers.get("cf-connecting-ip"), ctx.requestId);
    if (!human) {
      recordSecurityEvent(ctx, { type: "CAPTCHA_FAILED", nicknameKey: normalizeNicknameKey(nickname.value) });
      throw new ApiError("CAPTCHA_REQUIRED");
    }

    const token = newSessionToken();
    let state: DbRoomState;
    try {
      state = await callCredentialService(ctx, {
        action: "create_room", themeId: body.themeId, nickname: nickname.value, pin: body.pin, sessionHash: await sha256Hex(token),
      });
    } catch (e) {
      // 額滿(總數、活躍數、每小時、每日)留下安全事件:沒有房間代碼(房間不存在)、也不含暱稱,只有類型與 IP 雜湊(AC-CAP-04)。
      if (e instanceof ApiError && e.code === "CAPACITY") recordSecurityEvent(ctx, { type: "CAPACITY" });
      throw e;
    }
    // 只有整個流程成功才發 cookie。
    return Response.json(
      { ok: true, data: { roomCode: state.room_code, room: roomView(state), player: { nickname: nickname.value }, client: clientConfig(cfg) } },
      { headers: { "set-cookie": sessionCookie(token) } },
    );
  },
};


/** 加入/登入失敗的錯誤碼 → 安全事件類型。 */
const JOIN_FAILURE_EVENTS: Partial<Record<ErrorCode, "ROOM_FULL" | "LOGIN_FAILED" | "LOGIN_THROTTLED" | "CAPTCHA_FAILED">> = {
  ROOM_FULL: "ROOM_FULL", BAD_CREDENTIALS: "LOGIN_FAILED", THROTTLED: "LOGIN_THROTTLED", CAPTCHA_REQUIRED: "CAPTCHA_FAILED",
};

const joinSchema = (cfg: Config) =>
  z.object({
    roomCode: z.string().max(40),
    nickname: z.string(),
    pin: z.string(),
    turnstileToken: z.string().max(2048).optional(),
  }).strict().superRefine((v, c) => {
    if (!validateRoomCode(v.roomCode, cfg.int("room_code_length")).ok) c.addIssue({ code: "custom", message: "roomCode", path: ["roomCode"] });
    if (!validateNickname(v.nickname, cfg.int("nickname_max")).ok) c.addIssue({ code: "custom", message: "nickname", path: ["nickname"] });
    if (!validatePin(v.pin, cfg.int("pin_min"), cfg.int("pin_max")).ok) c.addIssue({ code: "custom", message: "pin", path: ["pin"] });
  });

/** 加入/重新登入:新暱稱是註冊,既有暱稱是重新登入並輪換工作階段(SPEC §3、§11)。 */
const joinRoom: Route = {
  method: "POST",
  path: "/api/v1/rooms/join",
  limiter: "JOIN_LIMITER",
  schema: joinSchema,
  handler: async (ctx) => {
    const body = ctx.body as { roomCode: string; nickname: string; pin: string; turnstileToken?: string };
    const cfg = await ctx.getConfig();
    const nickname = validateNickname(body.nickname, cfg.int("nickname_max"));
    if (!nickname.ok) throw new ApiError("INVALID_INPUT"); // schema 已檢查過,這裡只是讓型別縮窄
    const roomCode = normalizeRoomCode(body.roomCode);
    const nicknameKey = normalizeNicknameKey(nickname.value);

    // 順序固定:輸入驗證(便宜)→ 人機驗證 → 節流檢查與雜湊、寫入(昂貴,在 Credential Service 與資料庫)。
    // 平常只驗證「有帶來的」token;沒帶不強制。某「房間 + 暱稱」彙總失敗達門檻後,資料庫會要求通過驗證
    // (回 CAPTCHA_REQUIRED),所以這裡把「token 是否通過」告訴 Credential Service。
    let captchaVerified = false;
    if (body.turnstileToken) {
      captchaVerified = await verifyTurnstile(ctx.env, body.turnstileToken, ctx.request.headers.get("cf-connecting-ip"), ctx.requestId);
      if (!captchaVerified) {
        recordSecurityEvent(ctx, { type: "CAPTCHA_FAILED", roomCode, nicknameKey });
        throw new ApiError("CAPTCHA_REQUIRED");
      }
    }

    const ipHash = await requestIpHash(ctx); // 失敗階梯以「房間 + 暱稱鍵 + IP 雜湊」為單位
    const token = newSessionToken();
    let state: DbRoomState;
    try {
      state = await callCredentialService(ctx, {
        action: "join_room", roomCode, nickname: nickname.value, pin: body.pin, sessionHash: await sha256Hex(token),
        ...(ipHash ? { ipHash } : {}), captchaVerified,
      });
    } catch (e) {
      // 每個失敗都留下一筆安全事件(不含 PIN、工作階段、完整 IP)。成功登入不記錄任何事件。
      const type = e instanceof ApiError ? JOIN_FAILURE_EVENTS[e.code] : undefined;
      if (type) recordSecurityEvent(ctx, { type, roomCode, nicknameKey });
      throw e;
    }
    // 只有整個流程成功才發 cookie(失敗時舊工作階段維持原樣)。
    return Response.json(
      { ok: true, data: { roomCode: state.room_code, room: roomView(state), player: { nickname: state.nickname ?? nickname.value }, client: clientConfig(cfg) } },
      { headers: { "set-cookie": sessionCookie(token) } },
    );
  },
};

/** 重新整理後續用:憑 cookie 取回所在房間的狀態(不需要重新輸入暱稱與 PIN)。 */
async function loadRoomState(ctx: Ctx, roomCode: string): Promise<DbRoomState> {
  const res = await fetch(`${ctx.env.REST_URL}/rpc/get_room_state`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: ctx.env.SECRET_KEY, authorization: `Bearer ${ctx.env.SECRET_KEY}` },
    body: JSON.stringify({ p_room_code: roomCode }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!res) throw new ApiError("UNAVAILABLE");
  if (!res.ok) {
    const m = /app_error:([A-Z_]+)/.exec(((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "");
    // 房間不見了(例如已被清除)= 這個工作階段已經沒有意義
    if (m?.[1] === "ROOM_NOT_FOUND") throw new ApiError("INVALID_TOKEN");
    throw new ApiError("UNAVAILABLE");
  }
  return (await res.json()) as DbRoomState;
}

const resume: Route = {
  method: "POST",
  path: "/api/v1/session/resume",
  auth: "session",
  schema: z.object({}).strict(),
  handler: async (ctx) => {
    const session = ctx.session!;
    const [state, cfg] = await Promise.all([loadRoomState(ctx, session.roomCode), ctx.getConfig()]);
    return { roomCode: state.room_code, room: roomView(state), player: { nickname: session.nickname }, client: clientConfig(cfg) };
  },
};

/** 登出:刪除伺服端工作階段並清除 cookie。之後用舊 cookie 呼叫任何入口都是 INVALID_TOKEN。 */
const logout: Route = {
  method: "POST",
  path: "/api/v1/session/logout",
  auth: "session",
  schema: z.object({}).strict(),
  handler: async (ctx) => {
    await callRpc<boolean>(ctx, "logout_session", { p_session_hash: ctx.session!.sessionHash }, []);
    return Response.json({ ok: true, data: { loggedOut: true } }, { headers: { "set-cookie": clearedSessionCookie() } });
  },
};

export const roomRoutes: Route[] = [createRoom, joinRoom, resume, logout];
export { SESSION_COOKIE, getCookie };
