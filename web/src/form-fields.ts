// 表單欄位的共用輔助:即時驗證訊息(固定繁體中文、aria 關聯)。建房與加入表單共用。
import type { FieldResult } from "../../shared/validation";
import { h, setText, type Field } from "./dom";

export function attachError(field: Field): HTMLElement {
  const err = h("p", { class: "field-error", id: `${field.input.id}-error` });
  field.wrapper.append(err);
  return err;
}

/** 顯示或清除欄位的驗證訊息;回傳欄位是否通過。 */
export function show(field: Field, err: HTMLElement, result: FieldResult | { ok: boolean; message?: string }): boolean {
  if (result.ok) {
    setText(err, "");
    field.input.removeAttribute("aria-invalid");
    field.input.removeAttribute("aria-describedby");
    return true;
  }
  setText(err, (result as { message: string }).message);
  field.input.setAttribute("aria-invalid", "true");
  field.input.setAttribute("aria-describedby", err.id);
  return false;
}

let headingId = 0;
/** 表單標題:h2,並回傳 id 供 aria-labelledby 使用。 */
export function formHeading(text: string): { heading: HTMLHeadingElement; id: string } {
  const id = `form-heading-${++headingId}`;
  return { heading: h("h2", { id }, text), id };
}
