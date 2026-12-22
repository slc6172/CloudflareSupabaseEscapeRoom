// 答題區:答案輸入與送出、結果狀態(role=status)。比對只在伺服端進行,前端從不持有答案。
import { ANSWER_INPUT_MAX, validateAnswer } from "../../shared/validation";
import { createTextInput, h, setText } from "./dom";
import { attachError, formHeading, show } from "./form-fields";
import { MESSAGES } from "./messages";

export interface AnswerPanel {
  element: HTMLElement;
  input: HTMLInputElement;
  setBusy(busy: boolean): void;
  clearInput(): void;
  focusInput(): void;
  /** 答錯後:保留輸入並選取,方便直接修改再送。 */
  selectInput(): void;
  /** 結果狀態(固定訊息);空字串清除。 */
  setStatus(text: string): void;
  contains(node: Node | null): boolean;
}

export function renderAnswer(onSubmit: (answer: string) => void): AnswerPanel {
  const { heading, id } = formHeading(MESSAGES.app.answerHeading);
  const field = createTextInput({ name: "answer", label: MESSAGES.app.answerInputLabel, maxLength: ANSWER_INPUT_MAX });
  const error = attachError(field);
  const button = h("button", { type: "submit" }, MESSAGES.app.answerSubmitButton);
  const statusEl = h("p", { role: "status", "data-role": "answer-status", class: "answer-status" });
  // novalidate:驗證由我們的程式做,才能顯示固定的繁體中文訊息並管理焦點。
  const form = h("form", { novalidate: "", "data-form": "answer", "aria-labelledby": id }, field.wrapper, button, statusEl);
  const element = h("section", { class: "answer" }, heading, form);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const result = validateAnswer(field.input.value);
    if (!show(field, error, result)) { field.input.focus(); return; } // 空白或超長:不發請求
    onSubmit(result.ok ? result.value : "");
  });

  return {
    element, input: field.input,
    setBusy(busy) {
      button.disabled = busy;
      if (busy) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
    },
    clearInput() { field.input.value = ""; },
    focusInput() { field.input.focus(); },
    selectInput() { field.input.focus(); field.input.select(); },
    setStatus(text) { setText(statusEl, text); },
    contains: (node) => (node ? element.contains(node) : false),
  };
}
