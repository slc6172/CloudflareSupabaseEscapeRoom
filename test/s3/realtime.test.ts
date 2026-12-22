// 第 17 張(S3):即時推送控制器(假傳輸)。序號缺口與重複、被取代、換新 JWT、備援切換。
// AC-SYNC-08、AC-SYNC-09、AC-NEW-02、AC-NEW-03(前端部分)。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRealtime, type ChannelStatus, type RealtimeToken, type Transport } from "../../web/src/realtime";
import type { ApiResult } from "../../web/src/api";

const T0 = Date.parse("2026-11-27T00:00:00.000Z");
const tokenInfo = (over: Partial<RealtimeToken> = {}): RealtimeToken => ({
  token: "jwt-1", expiresAt: new Date(T0 + 900_000).toISOString(), expiresInSeconds: 900, topic: "room:abc", generation: 1,
  url: "https://x.supabase.co", apiKey: "sb_publishable_x", ...over,
});
const dbEvent = (seq: number, over: Record<string, unknown> = {}) => ({ seq, type: "chat", nickname: "Alice", content: `m${seq}`, created_at: "2026-11-27T00:00:00.000Z", ...over });
const dbRoom = (progress: number) => ({
  room_code: "ABCD2345", theme: { theme_id: "castle", name: "古堡" }, status: progress > 2 ? "solved" : "active", progress, total: 2,
  question: progress > 2 ? null : `Q${progress}`, last_seq: 5, solved_stages: Array.from({ length: Math.min(progress - 1, 2) }, (_, i) => i + 1),
});

function setup(over: { tokens?: Array<ApiResult<RealtimeToken>> } = {}) {
  const tokens = over.tokens ?? [{ ok: true, data: tokenInfo() }];
  let tokenCalls = 0;
  const posts: Array<{ path: string; body: unknown }> = [];
  const api = { post: vi.fn(async (path: string, body: unknown) => { posts.push({ path, body }); return tokens[Math.min(tokenCalls++, tokens.length - 1)]; }) };
  let handlers!: { onEvent(n: string, p: unknown): void; onStatus(s: ChannelStatus): void };
  const transport = { connect: vi.fn((_i: RealtimeToken, h: typeof handlers) => { handlers = h; }), setAuth: vi.fn(), close: vi.fn() };
  let last = 0;
  const sync = { lastSeq: () => last, advanceTo: vi.fn((s: number) => { if (s > last) last = s; }), syncNow: vi.fn(), setPolling: vi.fn() };
  const apply = vi.fn(); const onReplaced = vi.fn(); const onInvalid = vi.fn();
  const rt = createRealtime({ api: api as any, transport: transport as Transport, sync, apply, onReplaced, onInvalid });
  return {
    rt, api, posts, transport, sync, apply, onReplaced, onInvalid,
    setLast: (n: number) => { last = n; },
    emit: (n: string, p: unknown) => handlers.onEvent(n, p),
    status: (s: ChannelStatus) => handlers.onStatus(s),
    started: async () => { rt.start(); await vi.advanceTimersByTimeAsync(0); },
  };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

describe("連線", () => {
  it("開始 → 向 realtime-token 要 JWT(空本文)→ 以回傳的資訊連線", async () => {
    const s = setup();
    await s.started();
    expect(s.posts).toEqual([{ path: "/api/v1/realtime-token", body: {} }]);
    expect(s.transport.connect).toHaveBeenCalledTimes(1);
    expect(s.transport.connect.mock.calls[0][0]).toMatchObject({ token: "jwt-1", topic: "room:abc", url: "https://x.supabase.co" });
  });

  it("第一次就拿不到(工作階段失效)→ 通知失效、不連線", async () => {
    const s = setup({ tokens: [{ ok: false, code: "INVALID_TOKEN" } as any] });
    await s.started();
    expect(s.onInvalid).toHaveBeenCalledTimes(1);
    expect(s.transport.connect).not.toHaveBeenCalled();
  });
});

describe("事件的序號處理(AC-SYNC-08)", () => {
  it("接在最後序號之後 → 推進並套用;重複或更舊 → 忽略", async () => {
    const s = setup(); await s.started();
    s.setLast(3);
    s.emit("chat", dbEvent(4));
    expect(s.sync.advanceTo).toHaveBeenCalledWith(4);
    expect(s.apply).toHaveBeenCalledTimes(1);
    expect(s.apply.mock.calls[0][0]).toEqual({ seq: 4, type: "chat", nickname: "Alice", content: "m4", createdAt: "2026-11-27T00:00:00.000Z" });
    expect(s.apply.mock.calls[0][1]).toBeNull();
    s.emit("chat", dbEvent(4)); // 重複
    s.emit("chat", dbEvent(2)); // 更舊
    expect(s.apply).toHaveBeenCalledTimes(1);
    expect(s.sync.syncNow).not.toHaveBeenCalled();
  });

  it("序號缺口 → 立即以同步端點補齊,這一則不套用、不跳號", async () => {
    const s = setup(); await s.started();
    s.setLast(3);
    s.emit("chat", dbEvent(6));
    expect(s.sync.syncNow).toHaveBeenCalledTimes(1);
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.sync.advanceTo).not.toHaveBeenCalled();
  });

  it("換關事件:套用事件與新的房間狀態(snake_case 轉成前端形狀,含已解關卡)", async () => {
    const s = setup(); await s.started();
    s.setLast(4);
    s.emit("stage_solved", { event: dbEvent(5, { type: "system", nickname: null, content: "Alice 答對了,進入第 2 關" }), room: dbRoom(2), solved_stage: 1 });
    expect(s.apply).toHaveBeenCalledTimes(1);
    const [event, room] = s.apply.mock.calls[0];
    expect(event).toMatchObject({ seq: 5, type: "system", content: "Alice 答對了,進入第 2 關" });
    expect(room).toEqual({ roomCode: "ABCD2345", theme: { id: "castle", name: "古堡" }, status: "active", progress: 2, total: 2, question: "Q2", lastSeq: 5, solvedStages: [1] });
  });

  it("破關:房間狀態為 solved、沒有題目", async () => {
    const s = setup(); await s.started();
    s.setLast(4);
    s.emit("stage_solved", { event: dbEvent(5, { type: "system", nickname: null, content: "全部完成" }), room: dbRoom(3), solved_stage: 2 });
    expect(s.apply.mock.calls[0][1]).toMatchObject({ status: "solved", question: null, solvedStages: [1, 2] });
  });

  it("格式不對的事件一律忽略(不丟例外、不套用、不補洞)", async () => {
    const s = setup(); await s.started();
    for (const [name, payload] of [["chat", null], ["chat", "x"], ["chat", {}], ["chat", { seq: "5" }], ["stage_solved", { event: dbEvent(1) }], ["stage_solved", { room: dbRoom(1) }], ["unknown", dbEvent(1)], ["chat", []]] as const) {
      expect(() => s.emit(name, payload)).not.toThrow();
    }
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.sync.syncNow).not.toHaveBeenCalled();
  });
});

describe("被新登入取代(AC-NEW-02 的前端部分)", () => {
  it("事件的世代比自己的大 → 自己被取代;不套用", async () => {
    const s = setup(); await s.started();
    s.emit("session_replaced", dbEvent(2, { type: "session_replaced", content: "Alice", generation: 2 }));
    expect(s.onReplaced).toHaveBeenCalledTimes(1);
    expect(s.apply).not.toHaveBeenCalled();
  });

  it("即使有序號缺口,被取代也立刻處理", async () => {
    const s = setup(); await s.started();
    s.setLast(0);
    s.emit("session_replaced", dbEvent(9, { type: "session_replaced", generation: 2 }));
    expect(s.onReplaced).toHaveBeenCalledTimes(1);
  });

  it("世代與自己相同(取代別人的就是自己,例如補洞時看到歷史事件)→ 不處理為被取代,但照序號套用(佔序號、不顯示)", async () => {
    const s = setup({ tokens: [{ ok: true, data: tokenInfo({ generation: 2 }) }] }); await s.started();
    s.emit("session_replaced", dbEvent(1, { type: "session_replaced", generation: 2 }));
    expect(s.onReplaced).not.toHaveBeenCalled();
    expect(s.apply).toHaveBeenCalledTimes(1);
    expect(s.apply.mock.calls[0][0]).toMatchObject({ type: "session_replaced", generation: 2 });
  });

  it("世代比自己小的舊事件 → 不處理為被取代", async () => {
    const s = setup({ tokens: [{ ok: true, data: tokenInfo({ generation: 3 }) }] }); await s.started();
    s.emit("session_replaced", dbEvent(1, { type: "session_replaced", generation: 2 }));
    expect(s.onReplaced).not.toHaveBeenCalled();
  });
});

describe("備援輪詢的切換(AC-SYNC-09)", () => {
  it("連上 → 關閉備援輪詢並立即補齊一次", async () => {
    const s = setup(); await s.started();
    s.status("SUBSCRIBED");
    expect(s.sync.setPolling).toHaveBeenLastCalledWith(false);
    expect(s.sync.syncNow).toHaveBeenCalledTimes(1);
  });

  it("一直連不上:超過門檻(預設 10 秒)才開啟備援輪詢,之前不會", async () => {
    const s = setup(); await s.started();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(s.sync.setPolling).not.toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(s.sync.setPolling).toHaveBeenCalledWith(true);
  });

  it("連上後中斷:短暫(門檻內)恢復不開輪詢;中斷過久才開;恢復後再關並補齊", async () => {
    const s = setup(); await s.started();
    s.status("SUBSCRIBED");
    s.sync.setPolling.mockClear(); s.sync.syncNow.mockClear();
    s.status("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(4_000);
    s.status("SUBSCRIBED"); // 短暫中斷,在門檻內恢復
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.sync.setPolling).not.toHaveBeenCalledWith(true);
    expect(s.sync.syncNow).toHaveBeenCalledTimes(1); // 恢復那一刻補齊
    s.status("TIMED_OUT");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(s.sync.setPolling).toHaveBeenLastCalledWith(true);
    s.status("SUBSCRIBED");
    expect(s.sync.setPolling).toHaveBeenLastCalledWith(false);
    expect(s.sync.syncNow).toHaveBeenCalledTimes(2);
  });

  it("CLOSED 也算中斷", async () => {
    const s = setup(); await s.started();
    s.status("SUBSCRIBED"); s.sync.setPolling.mockClear();
    s.status("CLOSED");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(s.sync.setPolling).toHaveBeenCalledWith(true);
  });
});

describe("JWT 換新(AC-NEW-03 的前端部分)", () => {
  const second = tokenInfo({ token: "jwt-2", expiresAt: new Date(T0 + 1_800_000).toISOString() });

  it("到期前(預設提前 60 秒)換新:只換 JWT,不重新連線;再排下一次", async () => {
    const third = tokenInfo({ token: "jwt-3", expiresAt: new Date(T0 + 2_700_000).toISOString() });
    const s = setup({ tokens: [{ ok: true, data: tokenInfo() }, { ok: true, data: second }, { ok: true, data: third }] }); await s.started();
    await vi.advanceTimersByTimeAsync(838_000); // 到期前 62 秒:還沒換
    expect(s.posts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000); // 到期前 59 秒:已經換
    expect(s.posts).toHaveLength(2);
    expect(s.transport.setAuth).toHaveBeenCalledWith("jwt-2");
    expect(s.transport.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(900_000); // 第二個 JWT 也在到期前換新
    expect(s.posts).toHaveLength(3);
  });

  it("換新時伺服端說工作階段已失效(登出、過期、被取代)→ 通知失效,不再重試", async () => {
    const s = setup({ tokens: [{ ok: true, data: tokenInfo() }, { ok: false, code: "INVALID_TOKEN" } as any] }); await s.started();
    await vi.advanceTimersByTimeAsync(845_000);
    expect(s.onInvalid).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(s.posts).toHaveLength(2);
  });

  it("換新暫時失敗(資料庫不可用)→ 稍後(預設 15 秒)重試;重試成功就恢復", async () => {
    const s = setup({ tokens: [{ ok: true, data: tokenInfo() }, { ok: false, code: "UNAVAILABLE" } as any, { ok: true, data: second }] }); await s.started();
    await vi.advanceTimersByTimeAsync(845_000); // 840 秒時換新失敗,15 秒後(855 秒)重試
    expect(s.posts).toHaveLength(2);
    expect(s.onInvalid).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_000); // 854 秒:還沒重試
    expect(s.posts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000); // 856 秒:已重試
    expect(s.posts).toHaveLength(3);
    expect(s.transport.setAuth).toHaveBeenCalledWith("jwt-2");
  });
});

describe("停止", () => {
  it("停止後:關閉傳輸、不再換新、忽略後來的事件與狀態", async () => {
    const s = setup(); await s.started();
    s.status("SUBSCRIBED");
    s.rt.stop();
    expect(s.transport.close).toHaveBeenCalledTimes(1);
    s.sync.setPolling.mockClear(); s.sync.syncNow.mockClear();
    s.emit("chat", dbEvent(1));
    s.status("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(2_000_000);
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.sync.setPolling).not.toHaveBeenCalled();
    expect(s.posts).toHaveLength(1);
  });

  it("要 JWT 的回應回來之前就停止 → 不連線", async () => {
    const s = setup();
    s.rt.start();
    s.rt.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.transport.connect).not.toHaveBeenCalled();
  });
});
