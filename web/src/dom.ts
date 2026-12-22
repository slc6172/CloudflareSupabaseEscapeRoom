// DOM 輔助。伺服端與使用者提供的文字只經 textContent / createTextNode(AC-SEC-04),絕不進入標記解析。
type Child = Node | string;

export function setText(el: Element, text: string): void {
  el.textContent = text;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Record<string, string> = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

let nextId = 0;
export interface Field { wrapper: HTMLDivElement; input: HTMLInputElement }

function assertLength(n: number, what: string): void {
  if (!Number.isInteger(n) || n < 1) throw new Error(`${what} 必須是正整數`);
}

/** 文字欄位:一定要宣告 maxlength(AC-SEC-06),並有可存取的標籤。 */
export function createTextInput(opts: { name: string; label: string; maxLength: number }): Field {
  assertLength(opts.maxLength, "maxLength");
  const id = `f${++nextId}-${opts.name}`;
  const input = h("input", { id, name: opts.name, type: "text", maxlength: String(opts.maxLength), autocomplete: "off" });
  const wrapper = h("div", { class: "field" }, h("label", { for: id }, opts.label), input);
  return { wrapper, input };
}

/** PIN 欄位:向瀏覽器聲明最小與最大位數、數字輸入模式、不自動填入。 */
export function createPinInput(opts: { name: string; label: string; minLength: number; maxLength: number }): Field {
  assertLength(opts.minLength, "minLength");
  assertLength(opts.maxLength, "maxLength");
  if (opts.minLength > opts.maxLength) throw new Error("minLength 不可大於 maxLength");
  const id = `f${++nextId}-${opts.name}`;
  const input = h("input", {
    id, name: opts.name, type: "password", inputmode: "numeric", pattern: "[0-9]*",
    minlength: String(opts.minLength), maxlength: String(opts.maxLength), autocomplete: "off",
  });
  const wrapper = h("div", { class: "field" }, h("label", { for: id }, opts.label), input);
  return { wrapper, input };
}
