// 前端殼層:畫面狀態機(登入 ↔ 房間)、統一的錯誤顯示、建房、重新整理後恢復。
import { createApi, type ApiResult } from "./api";
import { createDegraded, type Degraded } from "./degraded";
import { renderCreateForm, type CreateValues } from "./create-form";
import { renderJoinForm, type JoinValues } from "./join-form";
import { renderAnswer, type AnswerPanel } from "./answer";
import { renderChat, type ChatEvent, type ChatPanel } from "./chat";
import { renderReview, type ReviewData, type ReviewPanel } from "./review";
import { h, setText } from "./dom";
import { MESSAGES } from "./messages";
import { renderRoomBody, type RoomView } from "./room-view";
import { createRealtime, type Realtime, type Transport } from "./realtime";
import { createSync, type Sync, type SyncData } from "./sync";
import { loadThemes } from "./themes";
import { LIMITS } from "../../shared/limits";

export type Screen = "login" | "room";

/** 伺服端隨登入與恢復回傳的用戶端設定:輸入長度上限與輪詢間隔都來自這裡,前端不硬編碼。 */
export interface ClientConfig { messageMax: number; fallbackPollSeconds?: number }

export interface AppDeps {
  /** 提供時,登入畫面會載入並顯示題庫清單與建房表單。 */
  fetch?: typeof fetch;
  /** 取得 Turnstile token;沒有提供時視為取不到(送出空的)。 */
  getTurnstileToken?: () => Promise<string>;
  /** 退避重試的隨機來源(測試注入固定值);預設 Math.random。 */
  random?: () => number;
  /** 啟動時憑 cookie 恢復工作階段(重新整理後不必重新輸入)。 */
  restoreSession?: boolean;
  /** 建立即時推送的傳輸層。沒有提供時只用輪詢(測試與沒有 Realtime 的環境)。 */
  realtimeTransport?: () => Transport;
}

export interface App {
  /** 目前畫面的非同步載入(工作階段恢復、題庫清單)完成時 resolve。 */
  readonly ready: Promise<void>;
  /** 進行中的送出完成時 resolve(沒有進行中的送出則已 resolve)。 */
  readonly busy: Promise<void>;
  screen(): Screen;
  goTo(screen: Screen): void;
  /** 顯示房間。有伺服端設定(client)時才有聊天區與同步;換房間或離開時一律停止上一個房間的同步。 */
  showRoom(room: RoomView, client?: ClientConfig, nickname?: string): void;
  /** 執行一個 API 動作:失敗只顯示錯誤碼對映的固定訊息;INVALID_TOKEN 一律回登入畫面。 */
  run<T>(action: () => Promise<ApiResult<T>>): Promise<ApiResult<T>>;
}

interface CreatedRoom { roomCode: string; room: RoomView; player?: { nickname: string }; client?: ClientConfig }
interface JoinedRoom { roomCode: string; room: RoomView; player?: { nickname: string }; client?: ClientConfig }

export function createApp(root: HTMLElement, deps: AppDeps = {}): App {
  let current: Screen = "login";
  let room: RoomView | null = null;
  let clientConfig: ClientConfig | undefined;
  /** 自己的暱稱(伺服端回傳的顯示暱稱);沒有就不顯示。 */
  let myNickname: string | undefined;
  // 目前房間的同步與聊天;換房間或離開時停止(過期的回應一律忽略)。
  let sync: Sync | null = null;
  let realtime: Realtime | null = null;
  let chatBusy = false;
  let answerBusy = false;
  let reviewBusy = false;
  let logoutBusy = false;
  const stopSync = () => { realtime?.stop(); realtime = null; sync?.stop(); sync = null; };
  let loadPromise: Promise<void> = Promise.resolve();
  let busyPromise: Promise<void> = Promise.resolve();
  let inFlight = false;
  // 登入畫面上所有表單共用同一個忙碌狀態:任何一個在處理時,全部停用、不能再送出。
  let busyListeners: Array<(busy: boolean) => void> = [];
  const setAllBusy = (busy: boolean) => { for (const l of busyListeners) l(busy); };
  let renderId = 0;
  let degraded: Degraded | null = null; // 連續失敗 → 固定的「暫時忙碌」畫面
  const api = deps.fetch ? createApi({ fetch: deps.fetch, onResult: (r) => degraded?.note(r) }) : null;

  const alertBox = h("div", { role: "alert", class: "error" });
  const status = h("div", { role: "status", "aria-live": "polite", "aria-label": MESSAGES.app.statusLabel, class: "status" });
  const view = h("section", { class: "screen" });
  root.replaceChildren(alertBox, view, status);
  if (deps.fetch) {
    degraded = createDegraded({
      fetch: deps.fetch, root, doc: root.ownerDocument, random: deps.random,
      inertTargets: () => [alertBox, view, status],
      fallbackFocus: () => view.querySelector<HTMLElement>("h1"),
      // 恢復:清掉過期的錯誤訊息、朗讀「已恢復連線」,並立即同步一次補回忙碌期間錯過的事件。
      onRecover: () => { setText(alertBox, ""); setText(status, MESSAGES.app.recovered); sync?.syncNow(); },
    });
  }

  const app: App = {
    get ready() { return loadPromise; },
    get busy() { return busyPromise; },
    screen: () => current,
    goTo(screen) { stopSync(); current = screen; if (screen === "login") { room = null; myNickname = undefined; } render(true); },
    showRoom(next, client, nickname) { stopSync(); setText(status, ""); room = next; clientConfig = client; myNickname = nickname; current = "room"; render(true); },
    async run(action) {
      const result = await action();
      if (result.ok) {
        setText(alertBox, "");
      } else {
        setText(alertBox, MESSAGES.errors[result.code]);
        if (result.code === "INVALID_TOKEN") app.goTo("login");
      }
      return result;
    },
  };

  /** 取得人機驗證 token;取不到時回傳空字串(是否強制由伺服端決定)。 */
  async function tryToken(): Promise<string> {
    try { return await (deps.getTurnstileToken ?? (async () => ""))(); } catch { return ""; }
  }

  /** 送出一個登入類動作(建房或加入)。共用:防重複送出、忙碌狀態、成功後清除 PIN 再切換畫面。 */
  async function submitLogin<T extends { room: RoomView; player?: { nickname: string }; client?: ClientConfig }>(pin: HTMLInputElement, send: () => Promise<ApiResult<T>>): Promise<void> {
    if (inFlight || !api) return; // 處理中不重複送出
    inFlight = true;
    setAllBusy(true);
    try {
      const result = await app.run<T>(send);
      if (result.ok) {
        pin.value = ""; // 成功後立即清除 PIN,再切換畫面
        app.showRoom(result.data.room, result.data.client, result.data.player?.nickname);
      }
    } finally {
      inFlight = false;
      setAllBusy(false);
    }
  }

  function submitCreate(values: CreateValues, pin: HTMLInputElement): Promise<void> {
    return submitLogin<CreatedRoom>(pin, async () => {
      let token = "";
      try { token = await (deps.getTurnstileToken ?? (async () => ""))(); } catch { return { ok: false as const, code: "CAPTCHA_REQUIRED" as const }; }
      return api!.post<CreatedRoom>("/api/v1/rooms", { themeId: values.themeId, nickname: values.nickname, pin: values.pin, ...(token ? { turnstileToken: token } : {}) });
    });
  }

  function submitJoin(values: JoinValues, pin: HTMLInputElement): Promise<void> {
    return submitLogin<JoinedRoom>(pin, async () => {
      const token = await tryToken();
      return api!.post<JoinedRoom>("/api/v1/rooms/join", { roomCode: values.roomCode, nickname: values.nickname, pin: values.pin, ...(token ? { turnstileToken: token } : {}) });
    });
  }

  /** 目前房間畫面的各個區塊。 */
  interface RoomUi { roomBody: HTMLElement; panel: ChatPanel; answer: AnswerPanel | null; review: ReviewPanel; reviewSlot: HTMLElement }

  /** 回顧面板只在有已解關卡時才放進畫面;新解開的關卡只補按鈕(不重建,焦點不受影響)。 */
  function syncReviewStages(ui: RoomUi, current: RoomView): void {
    const stages = current.solvedStages ?? [];
    ui.review.setStages(stages);
    if (stages.length === 0) ui.reviewSlot.replaceChildren();
    else if (!ui.reviewSlot.contains(ui.review.element)) ui.reviewSlot.replaceChildren(ui.review.element);
  }

  /**
   * 套用新的房間狀態(自己答對、過期的回應、或同步得知別人換關)。
   * - 進度改變:答案輸入與狀態清除(那是上一關的答案),焦點留在原處(不搶走、不遺失)。
   * - 已破關:移除答題表單;焦點原本在表單內時移到破關訊息,避免焦點掉回頁面最上方。
   */
  function applyRoom(ui: RoomUi, next: RoomView): void {
    const prev = room;
    room = next;
    ui.roomBody.replaceChildren(renderRoomBody(next, myNickname));
    syncReviewStages(ui, next);
    const solved = next.status === "solved" || next.question === null;
    if (solved) {
      if (ui.answer) {
        const hadFocus = ui.answer.contains(root.ownerDocument.activeElement);
        ui.answer.element.remove();
        ui.answer = null;
        if (hadFocus) focusRoomTarget(ui);
      }
    } else if (ui.answer && prev && prev.progress !== next.progress) {
      ui.answer.clearInput();
      ui.answer.setStatus("");
    }
  }

  /** 換關或破關時把焦點移到新的題目(或破關訊息)。 */
  const focusRoomTarget = (ui: RoomUi) => ui.roomBody.querySelector<HTMLElement>(".question, .solved")?.focus();

  /** 開始這個房間的同步(進入房間立即同步一次,之後備援輪詢)。 */
  function startSync(current: RoomView, client: ClientConfig, ui: RoomUi): void {
    let first = true;
    const s = createSync({
      api: api!,
      roomCode: current.roomCode,
      pollMs: client.fallbackPollSeconds ? client.fallbackPollSeconds * 1000 : null,
      doc: root.ownerDocument,
      report: (result) => {
        if (result.ok) { setText(alertBox, ""); return; }
        setText(alertBox, MESSAGES.errors[result.code]);
        if (result.code === "INVALID_TOKEN") app.goTo("login"); // 停止同步、回到登入畫面
      },
      apply: (data: SyncData) => {
        ui.panel.addEvents(data.events);
        if (first) { first = false; ui.panel.enableAnnouncements(); }
        const next = data.room as RoomView;
        if (room && JSON.stringify(next) !== JSON.stringify(room)) applyRoom(ui, next);
      },
    });
    sync = s;
    s.start();
    if (deps.realtimeTransport) {
      // 被取代或工作階段失效:與輪詢收到 INVALID_TOKEN 的處理相同(停止同步、回登入畫面、顯示固定訊息)。
      const leave = () => { setText(alertBox, MESSAGES.errors.INVALID_TOKEN); app.goTo("login"); };
      realtime = createRealtime({
        api: api!,
        transport: deps.realtimeTransport(),
        sync: s,
        apply: (event, nextRoom) => {
          ui.panel.addEvents([event]);
          if (nextRoom && room && JSON.stringify(nextRoom) !== JSON.stringify(room)) applyRoom(ui, nextRoom);
        },
        onReplaced: leave,
        onInvalid: leave,
      });
      realtime.start();
    }
  }

  /** 把自己發出的事件(聊天或換關公告)放進記錄;序號正好接在最後序號之後就不必再同步,有缺口就立即補齊。 */
  function noteOwnEvent(mine: Sync, ui: RoomUi, event: ChatEvent): void {
    ui.panel.addEvents([event]);
    if (event.seq <= mine.lastSeq()) return; // 即時推送已經先到了
    if (event.seq === mine.lastSeq() + 1) mine.advanceTo(event.seq); else mine.syncNow();
  }

  /** 送出聊天:處理中不重複送出;失敗只顯示固定訊息並保留輸入;確認後清空並把焦點放回輸入框。 */
  async function sendChat(ui: RoomUi, content: string): Promise<void> {
    const mine = sync;
    if (chatBusy || !api || !room || !mine) return;
    chatBusy = true;
    ui.panel.setBusy(true);
    try {
      const result = await app.run<{ event: ChatEvent; lastSeq: number }>(() => api.post("/api/v1/chat", { roomCode: room!.roomCode, content }));
      // 聊天額滿(CAPACITY)用房間專用訊息:通用的「請稍後再試」會誤導,因為等再久這個房間的聊天也不會恢復。
      if (sync === mine && !result.ok && result.code === "CAPACITY") setText(alertBox, MESSAGES.app.chatFull);
      if (sync !== mine || !result.ok) return; // 已離開房間,或失敗(輸入保留)
      ui.panel.clearInput();
      ui.panel.focusInput();
      noteOwnEvent(mine, ui, result.data.event);
    } finally {
      chatBusy = false;
      ui.panel.setBusy(false);
    }
  }

  /**
   * 登出:只送空的請求(身分來自 cookie)。成功、或伺服端說這個工作階段早就失效(INVALID_TOKEN),
   * 都代表「已經登出」:回登入畫面(焦點移到標題)並朗讀「已登出。」,房間與聊天內容從畫面移除。
   * 其他失敗(連線不通、資料庫暫時不可用)代表伺服端的工作階段可能還有效,所以不假裝已登出:
   * 留在房間、顯示固定訊息、按鈕恢復可用並拿回焦點,讓使用者重試。
   */
  async function logout(button: HTMLButtonElement): Promise<void> {
    if (logoutBusy || !api) return;
    logoutBusy = true;
    button.disabled = true;
    try {
      const result = await api.post("/api/v1/session/logout", {});
      if (result.ok || result.code === "INVALID_TOKEN") {
        setText(alertBox, "");
        app.goTo("login");
        setText(status, MESSAGES.app.loggedOut);
        return;
      }
      setText(alertBox, MESSAGES.errors[result.code]);
      button.disabled = false;
      button.focus();
    } finally {
      logoutBusy = false;
    }
  }

  /** 開啟某一關的回顧:只送房間與關卡編號;失敗只顯示固定訊息(已開啟的回顧維持不變)。 */
  async function openReview(ui: RoomUi, stage: number): Promise<void> {
    const mine = sync;
    if (reviewBusy || !api || !room || !mine) return;
    reviewBusy = true;
    try {
      const result = await app.run<ReviewData>(() => api.post("/api/v1/stage-review", { roomCode: room!.roomCode, stage }));
      if (sync !== mine || !result.ok) return; // 已離開房間,或失敗(固定訊息已顯示)
      ui.review.show(result.data);
    } finally {
      reviewBusy = false;
    }
  }

  interface AnswerResult { result: "correct" | "wrong" | "stale"; room: RoomView; event?: ChatEvent; lastSeq: number }

  /**
   * 送出答案。請求帶「我看到的進度」,讓伺服端判斷是否過期;比對只在伺服端。
   * correct:換關(或破關)、公告進入聊天、焦點移到新題目;wrong:保留輸入並選取;stale:重畫目前房間。
   */
  async function sendAnswer(ui: RoomUi, text: string): Promise<void> {
    const mine = sync;
    const answer = ui.answer;
    if (answerBusy || !api || !room || !mine || !answer) return;
    answerBusy = true;
    answer.setBusy(true);
    try {
      const result = await app.run<AnswerResult>(() => api.post("/api/v1/answer", { roomCode: room!.roomCode, progress: room!.progress, answer: text }));
      if (sync !== mine) return; // 已離開房間:忽略
      answer.setStatus("");
      if (!result.ok) return; // 失敗:固定訊息已顯示,輸入保留
      const data = result.data;
      if (data.result === "wrong") {
        answer.setStatus(MESSAGES.app.answerWrong);
        answer.selectInput();
        return;
      }
      applyRoom(ui, data.room);
      if (data.result === "correct") {
        if (data.event) noteOwnEvent(mine, ui, data.event);
        answer.clearInput();
        answer.setStatus(MESSAGES.app.answerCorrect);
        focusRoomTarget(ui);
      } else {
        // 過期:有人先答對了。公告由同步取得;輸入清空,焦點留在輸入框(如果表單還在)。
        answer.clearInput();
        answer.setStatus(MESSAGES.app.answerStale);
        if (ui.answer) answer.focusInput(); else focusRoomTarget(ui);
        mine.syncNow();
      }
    } finally {
      answerBusy = false;
      answer.setBusy(false);
    }
  }

  function render(moveFocus: boolean): Promise<void> {
    const myRender = ++renderId;
    const h1 = h("h1", { tabindex: "-1" }, current === "login" ? MESSAGES.app.loginHeading : MESSAGES.app.roomHeading);
    if (current === "room") {
      if (room && api && clientConfig) {
        const ui: RoomUi = {
          roomBody: h("div", { class: "room-body" }, renderRoomBody(room, myNickname)),
          panel: renderChat({ messageMax: clientConfig.messageMax || LIMITS.message_max, onSubmit: (content) => { void sendChat(ui, content); } }),
          answer: room.status === "active" && room.question !== null ? renderAnswer((text) => { void sendAnswer(ui, text); }) : null,
          review: renderReview((stage) => { void openReview(ui, stage); }),
          reviewSlot: h("div", { class: "review-slot-host" }),
        };
        syncReviewStages(ui, room);
        const logoutButton = h("button", { type: "button", "data-role": "logout", class: "logout" }, MESSAGES.app.logoutButton);
        logoutButton.addEventListener("click", () => { void logout(logoutButton); });
        // 版面:窄螢幕單欄由上而下;寬螢幕並排(題目、答題、回顧在左,聊天在右),整個房間盡量在一頁內。
        const main = h("div", { class: "room-main" }, ui.roomBody, ...(ui.answer ? [ui.answer.element] : []), ui.reviewSlot);
        const side = h("div", { class: "room-side" }, ui.panel.element);
        view.replaceChildren(h1, logoutButton, h("div", { class: "room-layout" }, main, side));
        startSync(room, clientConfig, ui);
      } else {
        view.replaceChildren(h1, room ? renderRoomBody(room, myNickname) : h("p", {}, MESSAGES.app.roomHint));
      }
      if (moveFocus) h1.focus();
      loadPromise = Promise.resolve();
      return loadPromise;
    }
    const slot = h("div", { class: "themes-slot" });
    busyListeners = [];
    // 加入不需要題庫,所以不等題庫載入就先顯示。
    const join = renderJoinForm((values) => {
      if (!inFlight) busyPromise = submitJoin(values, join.pin); // 處理中的重複送出不覆蓋進行中的 promise
    });
    busyListeners.push(join.setBusy);
    view.replaceChildren(h1, h("p", {}, MESSAGES.app.loginHint), join.form, slot);
    if (moveFocus) h1.focus();
    loadPromise = Promise.resolve();
    if (deps.fetch) {
      loadPromise = loadThemes(deps.fetch).then((r) => {
        if (myRender !== renderId) return; // 畫面已切換,放棄過期的結果
        if (!r.ok) { setText(alertBox, MESSAGES.errors.UNAVAILABLE); return; }
        if (r.themes.length === 0) { slot.replaceChildren(h("p", {}, MESSAGES.app.themesEmpty)); return; }
        const form = renderCreateForm(r.themes, (values) => {
          if (!inFlight) busyPromise = submitCreate(values, form.pin); // 處理中的重複送出不覆蓋進行中的 promise
        });
        busyListeners.push(form.setBusy);
        slot.replaceChildren(form.form);
      });
    }
    return loadPromise;
  }

  async function boot(): Promise<void> {
    if (deps.restoreSession && api) {
      const r = await api.post<{ room: RoomView; player?: { nickname: string }; client?: ClientConfig }>("/api/v1/session/resume", {});
      if (r.ok) { app.showRoom(r.data.room, r.data.client, r.data.player?.nickname); return; }
      // 沒有工作階段是正常情況,安靜地顯示登入畫面;其他錯誤才提示。
      if (r.code !== "INVALID_TOKEN") setText(alertBox, MESSAGES.errors[r.code]);
    }
    await render(false);
  }

  loadPromise = boot();
  return app;
}
