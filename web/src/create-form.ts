// 建房表單:題庫選擇、暱稱、PIN。即時驗證用與伺服端相同的規則(shared/validation),訊息沿用舊版。
import { LIMITS } from "../../shared/limits";
import { validateNickname, validatePin } from "../../shared/validation";
import { createPinInput, createTextInput, h } from "./dom";
import { attachError, formHeading, show } from "./form-fields";
import { MESSAGES } from "./messages";
import { renderThemes, type ThemeInfo } from "./themes";

export interface CreateValues { themeId: string; nickname: string; pin: string }
export interface CreateForm {
  form: HTMLFormElement;
  pin: HTMLInputElement;
  button: HTMLButtonElement;
  setBusy(busy: boolean): void;
}

export function renderCreateForm(themes: ThemeInfo[], onSubmit: (values: CreateValues) => void): CreateForm {
  const nickname = createTextInput({ name: "nickname", label: MESSAGES.app.nicknameLabel, maxLength: LIMITS.nickname_max });
  const pin = createPinInput({ name: "pin", label: MESSAGES.app.pinLabel, minLength: LIMITS.pin_min, maxLength: LIMITS.pin_max });
  const nickErr = attachError(nickname);
  const pinErr = attachError(pin);
  const button = h("button", { type: "submit" }, MESSAGES.app.createButton);
  // novalidate:驗證由我們的程式做,才能顯示固定的繁體中文訊息並管理焦點。
  const { heading, id } = formHeading(MESSAGES.app.createHeading);
  const form = h("form", { novalidate: "", "data-form": "create", "aria-labelledby": id }, heading, renderThemes(themes), nickname.wrapper, pin.wrapper, button);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const nick = validateNickname(nickname.input.value, LIMITS.nickname_max);
    const pinResult = validatePin(pin.input.value, LIMITS.pin_min, LIMITS.pin_max);
    const nickOk = show(nickname, nickErr, nick);
    const pinOk = show(pin, pinErr, pinResult);
    if (!nickOk) { nickname.input.focus(); return; }
    if (!pinOk) { pin.input.focus(); return; }
    const checked = form.querySelector<HTMLInputElement>('input[name="theme"]:checked');
    if (!checked || !nick.ok) return;
    onSubmit({ themeId: checked.value, nickname: nick.value, pin: pin.input.value });
  });

  return {
    form, pin: pin.input, button,
    setBusy(busy) {
      button.disabled = busy;
      if (busy) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
    },
  };
}
