// 安全事件類型(SPEC §17):登入失敗、被節流、工作階段無效、頻率超限、額滿、人機驗證失敗、ROOM_FULL。
export const SECURITY_EVENT_TYPES = [
  "LOGIN_FAILED", "LOGIN_THROTTLED", "INVALID_TOKEN", "RATE_LIMITED", "CAPACITY", "CAPTCHA_FAILED", "ROOM_FULL",
] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];
