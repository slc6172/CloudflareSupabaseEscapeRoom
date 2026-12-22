// 同步與備援輪詢:進入房間立即同步一次;備援輪詢開啟時依伺服端設定的間隔輪詢(分頁隱藏時暫停,回到前景立即同步);
// 任一時刻最多一個同步請求在途;hasMore 時立即續取下一頁。最後序號永遠以伺服端回報的為準。
// 請求只帶房間代碼與最後序號,不帶任何 token(身分來自 HttpOnly cookie)。
import type { Api, ApiResult } from "./api";
import type { ChatEvent } from "./chat";

export interface SyncData {
  room: unknown;
  events: ChatEvent[];
  lastSeq: number;
  hasMore: boolean;
}

export interface SyncOptions {
  api: Api;
  roomCode: string;
  /** 輪詢間隔(毫秒)。沒有(伺服端沒給)就不輪詢,只在進入房間與回到前景時同步。 */
  pollMs: number | null;
  doc: Document;
  /** 套用同步結果(只在這個同步仍然有效時呼叫)。 */
  apply(data: SyncData): void;
  /** 回報每次請求的結果(成功清除錯誤、失敗顯示固定訊息、INVALID_TOKEN 回登入)。只在這個同步仍然有效時呼叫。 */
  report(result: ApiResult<SyncData>): void;
}

export interface Sync {
  start(): void;
  /**
   * 開關備援輪詢。Realtime 正常時關閉(房間閒置就完全不送同步請求);連線建立不了或中斷過久時打開。
   * 預設開啟,所以沒有 Realtime 的環境維持原本的行為。
   */
  setPolling(on: boolean): void;
  stop(): void;
  /** 立即同步(進行中則忽略)。 */
  syncNow(): void;
  lastSeq(): number;
  /** 自己發的訊息序號正好接在最後序號之後時,不需要再同步。 */
  advanceTo(seq: number): void;
}

export function createSync(opts: SyncOptions): Sync {
  let lastSeq = 0;
  let inFlight = false;
  let stopped = false;
  let polling = true;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const schedule = () => {
    clearTimer();
    if (stopped || !polling || opts.pollMs === null || opts.doc.hidden) return;
    timer = setTimeout(() => { timer = null; void syncOnce(); }, opts.pollMs);
  };

  async function syncOnce(): Promise<void> {
    if (stopped || inFlight || opts.doc.hidden) return;
    inFlight = true;
    clearTimer();
    let more = false;
    try {
      const result = await opts.api.post<SyncData>("/api/v1/sync", { roomCode: opts.roomCode, afterSeq: lastSeq });
      if (stopped) return; // 已離開房間(或換了房間):忽略過期的回應
      opts.report(result);
      if (stopped) return; // report 可能因 INVALID_TOKEN 離開了房間
      if (result.ok) {
        lastSeq = result.data.lastSeq; // 伺服端為準(包含比客戶端小的情況)
        opts.apply(result.data);
        more = result.data.hasMore;
      }
    } finally {
      inFlight = false;
    }
    if (stopped) return;
    if (more) { void syncOnce(); return; } // 還有下一頁:立即續取,不等輪詢間隔
    schedule();
  }

  const onVisibility = () => {
    if (stopped) return;
    if (opts.doc.hidden) clearTimer(); else void syncOnce(); // 回到前景立即同步一次;之後恢復輪詢
  };

  return {
    start() { opts.doc.addEventListener("visibilitychange", onVisibility); void syncOnce(); },
    stop() { stopped = true; clearTimer(); opts.doc.removeEventListener("visibilitychange", onVisibility); },
    setPolling(on) {
      if (stopped || polling === on) return;
      polling = on;
      if (!on) clearTimer(); else if (!inFlight) schedule();
    },
    syncNow() { void syncOnce(); },
    lastSeq: () => lastSeq,
    advanceTo(seq) { if (seq > lastSeq) lastSeq = seq; },
  };
}
