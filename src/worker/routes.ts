import { z } from "zod";
import { ApiError, ERROR_CODES } from "../../shared/errors";
import type { Env, Route } from "./gateway";
import { roomRoutes } from "./rooms";
import { chatRoutes } from "./chat";
import { answerRoutes } from "./answer";
import { stageReviewRoutes } from "./stage-review";
import { realtimeRoutes } from "./realtime";
import { dbIsUp } from "./health";
import { recordSecurityEvent, type SecurityEventInput } from "./security-events";

const health: Route = {
  method: "GET",
  path: "/api/health",
  handler: async ({ env }) => {
    const ok = await dbIsUp(env);
    return Response.json({ ok }, { status: ok ? 200 : 503 });
  },
};

// 測試用的處理器執行次數:用來證明被拒絕的請求完全沒有進入處理器(AC-CONC-02)。
let handlerRuns = 0;

/** 只供測試框架驗證 gateway 行為;`ENABLE_TEST_ROUTES` 只由測試以 --var 開啟。 */
const testRoutes: Route[] = [
  {
    method: "POST", path: "/api/v1/_test/fail",
    schema: z.object({ code: z.enum(ERROR_CODES) }).strict(),
    handler: ({ body }) => { throw new ApiError((body as { code: (typeof ERROR_CODES)[number] }).code); },
  },
  {
    method: "POST", path: "/api/v1/_test/fail-raw",
    schema: z.object({ code: z.string() }).strict(),
    // 故意繞過型別,模擬程式把未知錯誤碼傳進 ApiError。
    handler: ({ body }) => { throw new ApiError((body as { code: string }).code as never); },
  },
  {
    method: "POST", path: "/api/v1/_test/echo",
    schema: (cfg) => z.object({ text: z.string().min(1).max(cfg.int("message_max")) }).strict(),
    handler: ({ body }) => { handlerRuns++; return { text: (body as { text: string }).text }; },
  },
  { method: "GET", path: "/api/v1/_test/counter", handler: () => ({ count: handlerRuns }) },
  {
    method: "GET", path: "/api/v1/_test/config",
    handler: async ({ getConfig }) => {
      const cfg = await getConfig();
      return { message_max: cfg.int("message_max"), chat_min_interval_ms: cfg.int("chat_min_interval_ms") };
    },
  },
  {
    // 故意把「整個請求本文」交給 recordSecurityEvent,驗證它只取白名單欄位。
    method: "POST", path: "/api/v1/_test/record-event",
    schema: z.object({ type: z.string() }).passthrough(),
    handler: (ctx) => { recordSecurityEvent(ctx, ctx.body as unknown as SecurityEventInput); return { recorded: true }; },
  },
  {
    // 需要工作階段的路由(目前沒有任何有效 session,所以一律 INVALID_TOKEN)。
    method: "POST", path: "/api/v1/_test/needs-session", auth: "session",
    schema: z.object({ roomCode: z.string().optional() }).strict(),
    handler: () => ({ ok: true }),
  },
  {
    // 身分一律來自工作階段;呼叫端在本文自稱的暱稱或玩家 ID 會被忽略。
    method: "POST", path: "/api/v1/_test/whoami", auth: "session",
    schema: z.object({}).passthrough(),
    handler: ({ session }) => ({ nickname: session!.nickname, roomCode: session!.roomCode }),
  },
  {
    method: "POST", path: "/api/v1/_test/boom",
    schema: z.object({}).strict(),
    handler: () => { throw new Error("SECRET_INTERNAL_PATH /srv/app/internal.ts:42"); },
  },
];

export function buildRoutes(env: Env): Route[] {
  const real = [health, ...roomRoutes, ...chatRoutes, ...answerRoutes, ...stageReviewRoutes, ...realtimeRoutes];
  return env.ENABLE_TEST_ROUTES === "1" ? [...real, ...testRoutes] : real;
}
