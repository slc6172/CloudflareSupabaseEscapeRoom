// 降級畫面:連續 API 失敗 → 固定的「暫時忙碌」畫面 + 退避重試。
// - 「失敗」= 暫時無法使用(UNAVAILABLE:連線失敗、資料庫不可用、平台錯誤頁如 Worker 額度用盡)。伺服端有回應(含任何錯誤碼)就是「連得上」,連續次數歸零。
// - 連續 DEGRADED_THRESHOLD 次失敗才出現;出現後以退避間隔(含 ±20% 隨機抖動,避免所有玩家同時重試)打 /api/health,
//   HTTP 200 且 {ok:true} 才算恢復;任何 API 請求成功(例如備援輪詢)也算恢復。分頁在背景時不探測,回到前景立即探測一次。
// - 畫面內容固定,不顯示錯誤碼、狀態碼、網址、伺服端文字或重試次數。下面的畫面設為 inert(鍵盤與螢幕閱讀器碰不到),
//   但沒有被拆掉:Realtime 連線不受 Worker 額度影響,事件照樣進入聊天記錄,恢復後立刻看得到。
// - 探測請求會計入 Worker 請求數(每位玩家最多每 60 秒一次,而且只有分頁在前景時);額度用盡時平台直接回錯誤頁。
import type { ApiResult } from "./api";
import { h } from "./dom";
import { MESSAGES } from "./messages";

export const DEGRADED_THRESHOLD = 3;
export const BACKOFF_MS = [2000, 4000, 8000, 16000, 32000, 60000] as const;
const JITTER = 0.2;

export interface Degraded {
  /** 回報每個 API 請求的最終結果。 */
  note(result: ApiResult<unknown>): void;
  active(): boolean;
}

export interface DegradedOptions {
  fetch: typeof fetch;
  root: HTMLElement;
  doc: Document;
  /** 忙碌畫面期間要設為 inert 的元素(下面的整個畫面)。 */
  inertTargets(): HTMLElement[];
  /** 恢復時原本的焦點已不存在,就把焦點移到這裡。 */
  fallbackFocus(): HTMLElement | null;
  random?: () => number;
  onRecover?(): void;
}

export function createDegraded(o: DegradedOptions): Degraded {
  const random = o.random ?? Math.random;
  let failures = 0;
  let attempt = 0;
  let screen: HTMLElement | null = null;
  let previousFocus: Element | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let probing = false;

  const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const onVisible = () => { if (screen && !o.doc.hidden) { clearTimer(); void probe(); } };

  function schedule(): void {
    clearTimer();
    if (!screen || o.doc.hidden) return; // 背景分頁不探測;回到前景時由 onVisible 立即探測
    const base = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    timer = setTimeout(() => { timer = null; void probe(); }, Math.round(base * (1 - JITTER + 2 * JITTER * random())));
  }

  async function probe(): Promise<void> {
    if (!screen || probing || o.doc.hidden) return;
    probing = true;
    let ok = false;
    try {
      const res = await o.fetch("/api/health", { credentials: "same-origin", cache: "no-store" });
      ok = res.status === 200 && ((await res.json()) as { ok?: unknown } | null)?.ok === true;
    } catch { ok = false; } finally { probing = false; }
    if (!screen) return; // 探測期間已經因為別的請求成功而恢復
    if (ok) recover(); else { attempt++; schedule(); }
  }

  function show(): void {
    previousFocus = o.doc.activeElement;
    const heading = h("h1", { id: "busy-heading", tabindex: "-1" }, MESSAGES.app.busyHeading);
    const body = h("p", { id: "busy-body" }, MESSAGES.app.busyBody);
    screen = h("div", {
      role: "alertdialog", "aria-modal": "true", "aria-labelledby": "busy-heading", "aria-describedby": "busy-body",
      "data-role": "busy-screen", class: "busy-screen",
    }, heading, body);
    o.root.append(screen);
    for (const t of o.inertTargets()) t.setAttribute("inert", "");
    heading.focus();
    attempt = 0;
    o.doc.addEventListener("visibilitychange", onVisible);
    schedule();
  }

  function recover(): void {
    clearTimer();
    o.doc.removeEventListener("visibilitychange", onVisible);
    screen?.remove();
    screen = null;
    failures = 0;
    attempt = 0;
    for (const t of o.inertTargets()) t.removeAttribute("inert");
    const back = previousFocus instanceof HTMLElement && previousFocus.isConnected && previousFocus !== o.doc.body ? previousFocus : o.fallbackFocus();
    back?.focus();
    previousFocus = null;
    o.onRecover?.();
  }

  return {
    active: () => screen !== null,
    note(result) {
      if (!result.ok && result.code === "UNAVAILABLE") {
        failures++;
        if (!screen && failures >= DEGRADED_THRESHOLD) show();
        return;
      }
      failures = 0; // 伺服端有回應:連得上
      if (screen) recover();
    },
  };
}
