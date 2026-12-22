// 聊天區:訊息記錄(依序號插入、每個序號只顯示一次)與輸入表單。
// 所有文字(暱稱與內容)只經 textContent / createTextNode,視為不可信的純文字(AC-SEC-04)。
import { createTextInput, h } from "./dom";
import { formHeading } from "./form-fields";
import { MESSAGES } from "./messages";

export interface ChatEvent {
  seq: number;
  type: "chat" | "system" | "session_replaced";
  nickname: string | null;
  content: string;
  createdAt: string;
  /** 只有 session_replaced 有:取代者的新世代。 */
  generation?: number;
}

export interface ChatPanel {
  element: HTMLElement;
  input: HTMLInputElement;
  /** 加入事件:已存在的序號略過,新的依序號插入。 */
  addEvents(events: ChatEvent[]): void;
  /** 初次載入完成後才啟用朗讀,避免把整段歷史逐則唸出來。 */
  enableAnnouncements(): void;
  setBusy(busy: boolean): void;
  clearInput(): void;
  focusInput(): void;
}

export function renderChat(opts: { messageMax: number; onSubmit: (content: string) => void }): ChatPanel {
  const { heading, id } = formHeading(MESSAGES.app.chatHeading);
  // role="log" 不能放在 <ol> 上(ARIA 不允許),所以外層 div 是朗讀區與捲動區,裡面才是清單。
  // tabindex="0":內容超出高度時,鍵盤使用者要能聚焦並用方向鍵捲動(WCAG 2.1.1)。
  const list = h("ol");
  const log = h("div", { role: "log", tabindex: "0", "aria-label": MESSAGES.app.chatLogLabel, "aria-relevant": "additions", class: "chat-log" }, list);
  const field = createTextInput({ name: "message", label: MESSAGES.app.chatInputLabel, maxLength: opts.messageMax });
  const button = h("button", { type: "submit" }, MESSAGES.app.chatSendButton);
  const form = h("form", { novalidate: "", "data-form": "chat", "aria-labelledby": id }, field.wrapper, button);
  const element = h("section", { class: "chat" }, heading, log, form);
  const known = new Set<number>();

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const content = field.input.value.trim();
    if (content === "") return; // 空白或純空白:不發請求
    opts.onSubmit(content);
  });

  const render = (ev: ChatEvent): HTMLLIElement => ev.type === "system"
    ? h("li", { class: "system", "data-seq": String(ev.seq) }, ev.content)
    : h("li", { class: "chat", "data-seq": String(ev.seq) }, h("strong", { class: "who" }, ev.nickname ?? ""), ": ", ev.content);

  return {
    element, input: field.input,
    addEvents(events) {
      // 原本就在底部(或還沒有任何訊息,例如第一次載入歷史)→ 新訊息加入後跟著到底;
      // 使用者正在往上看舊訊息時不搶走位置。距底 24 px 內視為在底部(小數點與捲軸誤差)。
      const stick = known.size === 0 || log.scrollHeight - log.scrollTop - log.clientHeight <= 24;
      let added = false;
      for (const ev of events) {
        if (known.has(ev.seq)) continue;
        known.add(ev.seq);
        if (ev.type === "session_replaced") continue; // 佔序號但不顯示(它是給客戶端判斷「我是不是被取代」的訊號)
        const li = render(ev);
        added = true;
        const after = [...list.children].find((c) => Number(c.getAttribute("data-seq")) > ev.seq);
        if (after) list.insertBefore(li, after); else list.append(li);
      }
      if (added && stick) log.scrollTop = log.scrollHeight;
    },
    enableAnnouncements() { log.setAttribute("aria-live", "polite"); },
    setBusy(busy) {
      button.disabled = busy;
      if (busy) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
    },
    clearInput() { field.input.value = ""; },
    focusInput() { field.input.focus(); },
  };
}
