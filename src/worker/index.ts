import { handle, type Env } from "./gateway";
import { buildRoutes } from "./routes";
import { keepAlive } from "./health";

function withApiHeaders(res: Response, requestId: string): Response {
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "no-store");
  out.headers.set("x-content-type-options", "nosniff");
  out.headers.set("x-request-id", requestId);
  return out;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    return withApiHeaders(await handle(request, env, buildRoutes(env), requestId, (p) => ctx.waitUntil(p)), requestId);
  },
  // 每日保活(wrangler.jsonc 的 triggers.crons):只碰一次資料庫;失敗就拋出,讓這次排程執行被標為失敗。
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await keepAlive(env);
  },
} satisfies ExportedHandler<Env>;
