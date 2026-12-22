// 聊天與同步端點。熱路徑:Worker 直接呼叫資料庫 RPC。
// 身分只來自 session(閘道先驗證,session 只對自己的房間有效);請求不能指定發送者。
import { z } from "zod";
import { ApiError } from "../../shared/errors";
import { normalizeNicknameKey, validateMessage } from "../../shared/validation";
import type { Config } from "./config";
import type { Route } from "./gateway";
import { callRpc } from "./rpc";
import { recordSecurityEvent } from "./security-events";
import { roomView, type DbRoomState } from "./rooms";
import { eventView, type DbEvent } from "./events";

const chatSchema = (cfg: Config) =>
  z.object({ roomCode: z.string().max(40), content: z.unknown() }).strict().superRefine((v, c) => {
    if (!validateMessage(v.content, cfg.int("message_max")).ok) c.addIssue({ code: "custom", message: "content", path: ["content"] });
  });

/** 發聊天:無效輸入在這裡就擋下(不進資料庫、不消耗額度);頻率限制與序號在資料庫的房間列鎖內。 */
const postChat: Route = {
  method: "POST",
  path: "/api/v1/chat",
  auth: "session",
  schema: chatSchema,
  handler: async (ctx) => {
    const session = ctx.session!;
    const cfg = await ctx.getConfig();
    const message = validateMessage((ctx.body as { content: unknown }).content, cfg.int("message_max"));
    if (!message.ok) throw new ApiError("INVALID_INPUT"); // schema 已檢查過,這裡讓型別縮窄
    try {
      const r = await callRpc<{ event: DbEvent; last_seq: number }>(
        ctx, "post_chat", { p_session_hash: session.sessionHash, p_room_code: session.roomCode, p_content: message.value },
        ["INVALID_INPUT", "INVALID_TOKEN", "RATE_LIMITED", "CAPACITY"]);
      return { event: eventView(r.event), lastSeq: r.last_seq };
    } catch (e) {
      // 被限制時留下安全事件:含房間代碼與暱稱鍵,不含訊息內容。
      if (e instanceof ApiError && e.code === "RATE_LIMITED") {
        recordSecurityEvent(ctx, { type: "RATE_LIMITED", roomCode: session.roomCode, nicknameKey: normalizeNicknameKey(session.nickname) });
      }
      throw e;
    }
  },
};

const syncSchema = z.object({
  roomCode: z.string().max(40),
  afterSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();

/** 同步:登入後首次載入、補洞與備援輪詢。唯讀;客戶端序號已追上時資料庫不讀事件表。 */
const syncRoom: Route = {
  method: "POST",
  path: "/api/v1/sync",
  auth: "session",
  schema: syncSchema,
  handler: async (ctx) => {
    const session = ctx.session!;
    const { afterSeq } = ctx.body as { afterSeq: number };
    const r = await callRpc<{ room: DbRoomState; events: DbEvent[]; last_seq: number; has_more: boolean }>(
      ctx, "sync_room", { p_session_hash: session.sessionHash, p_room_code: session.roomCode, p_after_seq: afterSeq },
      ["INVALID_INPUT", "INVALID_TOKEN"]);
    return { room: roomView(r.room), events: r.events.map(eventView), lastSeq: r.last_seq, hasMore: r.has_more };
  },
};

export const chatRoutes: Route[] = [postChat, syncRoom];
