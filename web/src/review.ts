// 關卡回顧面板:只列出已解開的關卡;點選後顯示該關題目與當時的聊天(一律純文字)。
// 鍵盤:每個關卡都是按鈕;載入後焦點移到回顧標題;關閉後焦點回到原本的按鈕;載入完成以 role=status 宣告。
import type { ChatEvent } from "./chat";
import { h, setText } from "./dom";
import { formHeading } from "./form-fields";
import { MESSAGES } from "./messages";
import { renderMedia, type MediaItem } from "./media";

export interface ReviewData { stage: number; question: string; media?: MediaItem[]; events: ChatEvent[]; truncated: boolean }

export interface ReviewPanel {
  /** 面板本身(有已解關卡時才放進畫面,由呼叫者決定)。 */
  element: HTMLElement;
  /** 補上新解開的關卡按鈕:只新增缺少的,不重建既有按鈕(焦點與開啟狀態不受影響)。 */
  setStages(stages: number[]): void;
  /** 顯示回顧(取代目前開啟的那一個)並把焦點移到標題。 */
  show(data: ReviewData): void;
}

export function renderReview(onOpen: (stage: number) => void): ReviewPanel {
  const { heading, id } = formHeading(MESSAGES.app.reviewHeading);
  const group = h("div", { class: "review-stages", role: "group", "aria-labelledby": id });
  const statusEl = h("p", { role: "status", "data-role": "review-status", class: "review-status" });
  const slot = h("div", { class: "review-slot" });
  const element = h("section", { "data-role": "review", class: "review" }, heading, group, slot, statusEl);
  const buttons = new Map<number, HTMLButtonElement>();
  let openStage: number | null = null;

  const markOpen = (stage: number | null) => {
    openStage = stage;
    for (const [n, b] of buttons) { if (n === stage) b.setAttribute("aria-expanded", "true"); else b.setAttribute("aria-expanded", "false"); }
  };
  const close = () => {
    const stage = openStage;
    slot.replaceChildren();
    setText(statusEl, "");
    markOpen(null);
    if (stage !== null) buttons.get(stage)?.focus(); // 焦點回到原本開啟它的按鈕
  };

  return {
    element,
    setStages(stages) {
      for (const n of stages) {
        if (buttons.has(n)) continue;
        const b = h("button", { type: "button", "data-role": "review-stage", "aria-expanded": "false", "aria-controls": `${id}-view` }, MESSAGES.app.reviewStageButton(n));
        b.addEventListener("click", () => onOpen(n));
        buttons.set(n, b);
        // 依關卡編號插入(通常是附加在最後)
        const after = [...buttons.entries()].filter(([k]) => k > n).sort((a, c) => a[0] - c[0])[0];
        if (after) group.insertBefore(b, after[1]); else group.append(b);
      }
    },
    show(data) {
      const title = h("h3", { id: `${id}-title`, tabindex: "-1" }, MESSAGES.app.reviewTitle(data.stage));
      const question = h("p", { class: "review-question" }, MESSAGES.app.reviewQuestionLabel, data.question);
      const media = renderMedia(data.media); // 同一個規則:只有本站路徑、不傳送來源、壞的不顯示
      const chat = data.events.length === 0
        ? h("p", { class: "review-empty" }, MESSAGES.app.reviewNoChat)
        : h("ol", { class: "chat-log" }, ...data.events.map((e) => h("li", { class: "chat", "data-seq": String(e.seq) }, h("strong", { class: "who" }, e.nickname ?? ""), ": ", e.content)));
      const closeBtn = h("button", { type: "button", "data-role": "review-close" }, MESSAGES.app.reviewClose);
      closeBtn.addEventListener("click", close);
      const view = h("div", { id: `${id}-view`, role: "region", "aria-labelledby": title.id, "data-role": "review-view", class: "review-view" },
        title, question, ...(media ? [media] : []), chat, ...(data.truncated ? [h("p", { class: "review-truncated" }, MESSAGES.app.reviewTruncated)] : []), closeBtn);
      slot.replaceChildren(view);
      markOpen(data.stage);
      setText(statusEl, MESSAGES.app.reviewLoaded(data.stage));
      title.focus();
    },
  };
}
