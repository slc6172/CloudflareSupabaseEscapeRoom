// 即時推送:訂閱房間的私有頻道,事件帶完整內容;序號缺口、重連、回前景時以同步端點補洞;
// 連線建立不了或中斷過久就退到備援輪詢,恢復後切回。JWT 在到期前向 Worker 換新(身分只來自 HttpOnly cookie)。
// 傳輸層(supabase 的 realtime-js)包在 Transport 後面,所以邏輯可以用假的傳輸測試。
import { RealtimeClient } from "@supabase/realtime-js";
import type { Api } from "./api";
import type { ChatEvent } from "./chat";
import type { RoomView } from "./room-view";

export interface RealtimeToken {
  token: string;
  expiresAt: string;
  expiresInSeconds: number;
  topic: string;
  /** 自己這個工作階段的世代:session_replaced 事件的世代比它大,代表自己被取代了。 */
  generation: number;
  url: string;
  apiKey: string;
}

export type ChannelStatus = "SUBSCRIBED" | "CLOSED" | "CHANNEL_ERROR" | "TIMED_OUT";
export const REALTIME_EVENTS = ["chat", "stage_solved", "session_replaced"] as const;

export interface Transport {
  connect(info: RealtimeToken, handlers: { onEvent(name: string, payload: unknown): void; onStatus(status: ChannelStatus): void }): void;
  /** 換新 JWT,訂閱不中斷。 */
  setAuth(token: string): void;
  close(): void;
}

/** 以 @supabase/realtime-js 實作的傳輸(與實測通過的版本相同:2.10.2)。 */
export function createSupabaseTransport(): Transport {
  let client: RealtimeClient | null = null;
  let channel: ReturnType<RealtimeClient["channel"]> | null = null;
  return {
    connect(info, handlers) {
      client = new RealtimeClient(`${info.url.replace(/^http/, "ws")}/realtime/v1`, { params: { apikey: info.apiKey } });
      client.setAuth(info.token);
      channel = client.channel(info.topic, { config: { private: true, broadcast: { self: false, ack: false } } });
      for (const name of REALTIME_EVENTS) channel.on("broadcast", { event: name }, (m: { payload?: unknown }) => handlers.onEvent(name, m.payload));
      channel.subscribe((status: string) => handlers.onStatus(status as ChannelStatus));
    },
    setAuth(token) { client?.setAuth(token); },
    close() { try { channel?.unsubscribe(); client?.disconnect(); } catch { /* 已關閉 */ } channel = null; client = null; },
  };
}

// ---- 伺服端的 snake_case → 前端的形狀(與 Worker 的 eventView、roomView 相同) ----
interface DbEvent { seq: number; type: ChatEvent["type"]; nickname: string | null; content: string; created_at: string; generation?: number }
interface DbRoom { room_code: string; theme: { theme_id: string; name: string }; status: "active" | "solved"; progress: number; total: number; question: string | null; last_seq: number; solved_stages?: number[] }
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const toEvent = (e: DbEvent): ChatEvent => ({
  seq: e.seq, type: e.type, nickname: e.nickname, content: e.content, createdAt: e.created_at,
  ...(e.type === "session_replaced" ? { generation: e.generation } : {}),
});
const toRoom = (r: DbRoom): RoomView => ({
  roomCode: r.room_code, theme: { id: r.theme.theme_id, name: r.theme.name }, status: r.status, progress: r.progress,
  total: r.total, question: r.question, lastSeq: r.last_seq, solvedStages: r.solved_stages,
});

export interface RealtimeOptions {
  api: Api;
  transport: Transport;
  /** 同步的序號介面(缺口時補洞)與備援輪詢開關。 */
  sync: { lastSeq(): number; advanceTo(seq: number): void; syncNow(): void; setPolling(on: boolean): void };
  /** 套用一則按序號到達的事件(換關事件附帶新的房間狀態)。 */
  apply(event: ChatEvent, room: RoomView | null): void;
  /** 這個工作階段被新的登入取代。 */
  onReplaced(): void;
  /** 換新 JWT 時伺服端說工作階段已失效。 */
  onInvalid(): void;
  /** 連線建立不了或中斷超過這麼久(毫秒)就退到備援輪詢。 */
  fallbackAfterMs?: number;
  /** 到期前多久換新(毫秒)。 */
  refreshBeforeMs?: number;
  /** 換新失敗後重試的間隔(毫秒)。 */
  retryMs?: number;
  now?: () => number;
}

export interface Realtime { start(): void; stop(): void }

export const DEFAULT_FALLBACK_AFTER_MS = 10_000;
export const DEFAULT_REFRESH_BEFORE_MS = 60_000;
export const DEFAULT_RETRY_MS = 15_000;

export function createRealtime(opts: RealtimeOptions): Realtime {
  const fallbackAfter = opts.fallbackAfterMs ?? DEFAULT_FALLBACK_AFTER_MS;
  const refreshBefore = opts.refreshBeforeMs ?? DEFAULT_REFRESH_BEFORE_MS;
  const retry = opts.retryMs ?? DEFAULT_RETRY_MS;
  const now = opts.now ?? Date.now;
  let stopped = false;
  let info: RealtimeToken | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let downTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDown = () => { if (downTimer !== null) { clearTimeout(downTimer); downTimer = null; } };
  /** 沒有在 fallbackAfter 內連上(或連上後中斷超過這麼久)就開啟備援輪詢。 */
  const armFallback = () => {
    if (downTimer !== null) return;
    downTimer = setTimeout(() => { downTimer = null; if (!stopped) opts.sync.setPolling(true); }, fallbackAfter);
  };

  function onStatus(status: ChannelStatus): void {
    if (stopped) return;
    if (status === "SUBSCRIBED") {
      clearDown();
      opts.sync.setPolling(false); // 即時連線正常:房間閒置時完全不送同步請求
      opts.sync.syncNow(); // 連上(或重連)的當下補齊可能漏掉的事件
    } else {
      armFallback();
    }
  }

  function onEvent(name: string, payload: unknown): void {
    if (stopped || !isObj(payload)) return;
    let event: ChatEvent;
    let room: RoomView | null = null;
    if (name === "stage_solved") {
      if (!isObj(payload.event) || !isObj(payload.room)) return;
      event = toEvent(payload.event as unknown as DbEvent);
      room = toRoom(payload.room as unknown as DbRoom);
    } else if (name === "chat" || name === "session_replaced") {
      event = toEvent(payload as unknown as DbEvent);
    } else return;
    if (typeof event.seq !== "number") return;
    // 被取代:事件的世代比自己的大。這個判斷與序號無關(缺口也一樣要立刻處理)。
    if (name === "session_replaced" && info && typeof event.generation === "number" && event.generation > info.generation) { opts.onReplaced(); return; }
    const last = opts.sync.lastSeq();
    if (event.seq <= last) return; // 重複(自己發的、或已補齊)
    if (event.seq === last + 1) { opts.sync.advanceTo(event.seq); opts.apply(event, room); return; }
    opts.sync.syncNow(); // 序號缺口:以同步端點補齊(不套用這則,避免跳號)
  }

  function scheduleRefresh(afterMs: number): void {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshTimer = null; void fetchToken(); }, Math.max(1_000, afterMs));
  }

  async function fetchToken(): Promise<void> {
    if (stopped) return;
    const result = await opts.api.post<RealtimeToken>("/api/v1/realtime-token", {});
    if (stopped) return;
    if (!result.ok) {
      if (result.code === "INVALID_TOKEN") { opts.onInvalid(); return; }
      armFallback();
      scheduleRefresh(retry);
      return;
    }
    const first = info === null;
    info = result.data;
    if (first) { armFallback(); opts.transport.connect(info, { onEvent, onStatus }); }
    else opts.transport.setAuth(info.token);
    const expiresIn = new Date(info.expiresAt).getTime() - now();
    scheduleRefresh(expiresIn - refreshBefore);
  }

  return {
    start() { void fetchToken(); },
    stop() {
      stopped = true;
      clearDown();
      if (refreshTimer !== null) { clearTimeout(refreshTimer); refreshTimer = null; }
      opts.transport.close();
    },
  };
}
