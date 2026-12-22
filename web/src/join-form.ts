// 加入/重新登入表單:房間代碼、暱稱、PIN。即時驗證與伺服端用同一份規則(shared/validation)。
// 新暱稱是註冊,既有暱稱是重新登入;表單本身不需要區分。
import { LIMITS } from "../../shared/limits";
import { FIELD_MESSAGES, validateNickname, validatePin, validateRoomCode } from "../../shared/validation";
import { createPinInput, createTextInput, h } from "./dom";
import { attachError, formHeading, show } from "./form-fields";
import { MESSAGES } from "./messages";

export interface JoinValues { roomCode: string; nickname: string; pin: string }
export interface JoinForm {
  form: HTMLFormElement;
  pin: HTMLInputElement;
  button: HTMLButtonElement;
  setBusy(busy: boolean): void;
}

/** 貼上時前後可能帶空白,所以欄位容許比代碼長度多幾個字元;精確長度由驗證檢查(去空白、轉大寫之後)。 */
const ROOM_CODE_SLACK = 4;

export function renderJoinForm(onSubmit: (values: JoinValues) => void): JoinForm {
  const roomCode = createTextInput({ name: "roomCode", label: MESSAGES.app.roomCodeLabel, maxLength: LIMITS.room_code_length + ROOM_CODE_SLACK });
  roomCode.input.setAttribute("autocapitalize", "characters");
  roomCode.input.setAttribute("spellcheck", "false");
  const nickname = createTextInput({ name: "nickname", label: MESSAGES.app.nicknameLabel, maxLength: LIMITS.nickname_max });
  const pin = createPinInput({ name: "pin", label: MESSAGES.app.pinLabel, minLength: LIMITS.pin_min, maxLength: LIMITS.pin_max });
  const codeErr = attachError(roomCode);
  const nickErr = attachError(nickname);
  const pinErr = attachError(pin);
  const button = h("button", { type: "submit" }, MESSAGES.app.joinButton);
  const { heading, id } = formHeading(MESSAGES.app.joinHeading);
  // novalidate:驗證由我們的程式做,才能顯示固定的繁體中文訊息並管理焦點。
  const form = h("form", { novalidate: "", "data-form": "join", "aria-labelledby": id }, heading, roomCode.wrapper, nickname.wrapper, pin.wrapper, button);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const code = validateRoomCode(roomCode.input.value, LIMITS.room_code_length);
    const nick = validateNickname(nickname.input.value, LIMITS.nickname_max);
    const pinResult = validatePin(pin.input.value, LIMITS.pin_min, LIMITS.pin_max);
    const codeOk = show(roomCode, codeErr, code.ok ? code : { ok: false, message: FIELD_MESSAGES.roomCodeRule(LIMITS.room_code_length) });
    const nickOk = show(nickname, nickErr, nick);
    const pinOk = show(pin, pinErr, pinResult);
    if (!codeOk) { roomCode.input.focus(); return; }
    if (!nickOk) { nickname.input.focus(); return; }
    if (!pinOk) { pin.input.focus(); return; }
    if (!code.ok || !nick.ok) return;
    onSubmit({ roomCode: code.value, nickname: nick.value, pin: pin.input.value });
  });

  return {
    form, pin: pin.input, button,
    setBusy(busy) {
      button.disabled = busy;
      if (busy) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
    },
  };
}
