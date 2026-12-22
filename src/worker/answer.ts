// 答題端點。熱路徑:Worker 直接呼叫資料庫 RPC。
// 比對在資料庫內執行,答案從不離開資料庫(沒有任何回應含答案)。身分只來自 session。
import { z } from "zod";
import { ApiError } from "../../shared/errors";
import { normalizeNicknameKey, validateAnswer } from "../../shared/validation";
import type { Route } from "./gateway";
import { callRpc } from "./rpc";
import { recordSecurityEvent } from "./security-events";
import { roomView, type DbRoomState } from "./rooms";
import { eventView, type DbEvent } from "./events";

const answerSchema = z.object({
  roomCode: z.string().max(40),
  progress: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  answer: z.unknown(),
}).strict().superRefine((v, c) => {
  if (!validateAnswer(v.answer).ok) c.addIssue({ code: "custom", message: "answer", path: ["answer"] });
});

/**
 * 提交答案。結果是 correct / wrong / stale(沒有「過期」錯誤碼,錯誤碼清單是固定的):
 * stale 表示提交時所見進度已落後,不評分,回目前房間狀態讓客戶端重畫。
 */
const submitAnswer: Route = {
  method: "POST",
  path: "/api/v1/answer",
  auth: "session",
  schema: answerSchema,
  handler: async (ctx) => {
    const session = ctx.session!;
    const body = ctx.body as { progress: number; answer: unknown };
    const answer = validateAnswer(body.answer);
    if (!answer.ok) throw new ApiError("INVALID_INPUT"); // schema 已檢查過,這裡讓型別縮窄
    try {
      const r = await callRpc<{ result: "correct" | "wrong" | "stale"; room: DbRoomState; event?: DbEvent; last_seq: number }>(
        ctx, "submit_answer",
        { p_session_hash: session.sessionHash, p_room_code: session.roomCode, p_progress: body.progress, p_answer: answer.value },
        ["INVALID_INPUT", "INVALID_TOKEN", "RATE_LIMITED"]);
      return { result: r.result, room: roomView(r.room), ...(r.event ? { event: eventView(r.event) } : {}), lastSeq: r.last_seq };
    } catch (e) {
      // 被限制時留下安全事件:含房間代碼與暱稱鍵,不含答案。
      if (e instanceof ApiError && e.code === "RATE_LIMITED") {
        recordSecurityEvent(ctx, { type: "RATE_LIMITED", roomCode: session.roomCode, nicknameKey: normalizeNicknameKey(session.nickname) });
      }
      throw e;
    }
  },
};

export const answerRoutes: Route[] = [submitAnswer];
