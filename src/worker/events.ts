// 聊天、答題、關卡回顧共用的事件形狀(資料庫的事件列 → 對外的 JSON)。
// session_replaced 多帶「新的世代」:客戶端用它判斷自己是被取代的舊連線,還是取代別人的新連線。
export interface DbEvent {
  seq: number;
  type: "chat" | "system" | "session_replaced";
  nickname: string | null;
  content: string;
  created_at: string;
  generation?: number;
}

export const eventView = (e: DbEvent) => ({
  seq: e.seq, type: e.type, nickname: e.nickname, content: e.content, createdAt: e.created_at,
  ...(e.type === "session_replaced" ? { generation: e.generation } : {}),
});
