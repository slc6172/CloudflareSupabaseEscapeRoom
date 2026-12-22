// 錯誤契約(SPEC §11):前後端共用。錯誤碼放在 JSON 本文,HTTP 狀態碼只表示類別。
export const ERROR_CODES = [
  "INVALID_TOKEN", "BAD_CREDENTIALS", "ROOM_NOT_FOUND", "INVALID_INPUT", "THROTTLED", "INTERNAL",
  "ROOM_FULL", "RATE_LIMITED", "CAPACITY", "CAPTCHA_REQUIRED", "UNAVAILABLE",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const HTTP_STATUS: Record<ErrorCode, number> = {
  INVALID_TOKEN: 401, BAD_CREDENTIALS: 401, ROOM_NOT_FOUND: 404, INVALID_INPUT: 400,
  THROTTLED: 429, INTERNAL: 500, ROOM_FULL: 409, RATE_LIMITED: 429,
  CAPACITY: 503, CAPTCHA_REQUIRED: 403, UNAVAILABLE: 503,
};

export function isErrorCode(x: unknown): x is ErrorCode {
  return typeof x === "string" && (ERROR_CODES as readonly string[]).includes(x);
}

/** 業務錯誤。建構未知錯誤碼是程式錯誤,立即失敗。 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    if (!isErrorCode(code)) throw new TypeError("unknown error code");
    super(code);
    this.code = code;
  }
}

/** 所有錯誤回應的唯一形狀。 */
export type ErrorBody = { ok: false; error: { code: ErrorCode } };
