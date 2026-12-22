// 關卡回顧端點。熱路徑:Worker 直接呼叫資料庫 RPC。唯讀、不取鎖。
// 只能回顧已解開的關卡(未解開 → INVALID_INPUT,不能提前偷看);回傳題目與「該關討論期間」的聊天,不含答案。
import { z } from "zod";
import type { Route } from "./gateway";
import { callRpc } from "./rpc";
import type { DbMedia } from "./rooms";
import { eventView, type DbEvent } from "./events";

const reviewSchema = z.object({
  roomCode: z.string().max(40),
  stage: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
}).strict();

const stageReview: Route = {
  method: "POST",
  path: "/api/v1/stage-review",
  auth: "session",
  schema: reviewSchema,
  handler: async (ctx) => {
    const session = ctx.session!;
    const { stage } = ctx.body as { stage: number };
    const r = await callRpc<{ stage: number; question: string; media: DbMedia[]; events: DbEvent[]; truncated: boolean }>(
      ctx, "get_stage_review", { p_session_hash: session.sessionHash, p_room_code: session.roomCode, p_stage: stage },
      ["INVALID_INPUT", "INVALID_TOKEN"]);
    return { stage: r.stage, question: r.question, media: r.media ?? [], events: r.events.map(eventView), truncated: r.truncated };
  },
};

export const stageReviewRoutes: Route[] = [stageReview];
