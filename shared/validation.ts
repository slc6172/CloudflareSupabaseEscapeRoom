// 暱稱與 PIN 的驗證規則:前端(即時提示)與 Worker(最後防線)共用同一份,規則與訊息沿用舊版 Validation.gs。
// 伺服端對任何違規一律只回 INVALID_INPUT(不回傳這裡的訊息);訊息只由前端顯示。
export const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const RESERVED_NICKNAMES = ["system", "系統", "admin", "管理員"] as const;

/** 暱稱鍵:去前後空白、NFKC(全形半形)、小寫。同一房間內以它判斷是否同一個人。 */
export const normalizeNicknameKey = (v: string): string => v.trim().normalize("NFKC").toLowerCase();
export const normalizeRoomCode = (v: string): string => v.trim().toUpperCase();
/** 房間代碼:32 字元字集(去除 0 O 1 I),長度等於設定值(預設 8)。輸入先經 normalizeRoomCode(去空白、轉大寫)。 */
export const ROOM_CODE_ALPHABET = /^[A-HJ-NP-Z2-9]+$/;
export function validateRoomCode(value: string, length: number): { ok: true; value: string } | { ok: false; reason: "format" } {
  const v = normalizeRoomCode(value);
  return v.length === length && ROOM_CODE_ALPHABET.test(v) ? { ok: true, value: v } : { ok: false, reason: "format" };
}

export const FIELD_MESSAGES = {
  nicknameRule: (max: number) => `暱稱須為 1 到 ${max} 個中英數字、底線或連字號`,
  nicknameFormat: "暱稱格式不正確",
  nicknameReserved: "這個暱稱是保留字,請換一個",
  pinRule: (min: number, max: number) => `PIN 須為 ${min} 到 ${max} 位數字`,
  messageRule: (max: number) => `訊息長度須為 1 到 ${max} 字`,
  messageFormat: "訊息格式不正確",
  answerRule: (max: number) => `答案長度須為 1 到 ${max} 字`,
  answerFormat: "答案格式不正確",
  roomCodeRule: (length: number) => `房間代碼為 ${length} 碼英數字(不含 0、O、1、I)`,
} as const;

export type FieldResult = { ok: true; value: string } | { ok: false; message: string };

export function validateNickname(value: unknown, max: number): FieldResult {
  if (typeof value !== "string") return { ok: false, message: FIELD_MESSAGES.nicknameFormat };
  const trimmed = value.trim();
  const pattern = new RegExp(`^[\\p{L}\\p{N}_-]{1,${max}}$`, "u");
  if (!pattern.test(trimmed)) return { ok: false, message: FIELD_MESSAGES.nicknameRule(max) };
  if ((RESERVED_NICKNAMES as readonly string[]).includes(normalizeNicknameKey(trimmed))) {
    return { ok: false, message: FIELD_MESSAGES.nicknameReserved };
  }
  return { ok: true, value: trimmed };
}

export function validatePin(value: unknown, min: number, max: number): FieldResult {
  if (typeof value !== "string" || !new RegExp(`^[0-9]{${min},${max}}$`).test(value)) {
    return { ok: false, message: FIELD_MESSAGES.pinRule(min, max) };
  }
  return { ok: true, value };
}

/**
 * 聊天訊息:首尾空白去除後 1 到 max 字。字數以字元(Unicode code point)計,與資料庫的 char_length 一致,
 * 所以一個表情符號算 1 字(不是 JavaScript 的 2 個 UTF-16 單位)。
 */
/**
 * 資料庫無法儲存的字串:NUL(\u0000)與落單的代理字元(JSON 允許,但 PostgreSQL 的文字與 JSON 型別不接受)。
 * 讓它們走到資料庫只會得到 INTERNAL;在輸入驗證就擋下,對使用者是 INVALID_INPUT。
 * 其他控制字元(換行、定位、ESC 等)資料庫可以儲存,規格沒有禁止,所以不在此擋。
 */
export function hasUnstorableText(s: string): boolean {
  return /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
}

/** 解析後的 JSON 任何位置(字串值或欄位名稱)有無法儲存的字串就回 true。用迴圈而不是遞迴,極深的巢狀不會爆堆疊。 */
export function containsUnstorableText(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") { if (hasUnstorableText(v)) return true; continue; }
    if (v === null || typeof v !== "object") continue;
    if (Array.isArray(v)) { for (const x of v) stack.push(x); continue; }
    for (const [k, x] of Object.entries(v)) { if (hasUnstorableText(k)) return true; stack.push(x); }
  }
  return false;
}

export function validateMessage(value: unknown, max: number): FieldResult {
  if (typeof value !== "string" || hasUnstorableText(value)) return { ok: false, message: FIELD_MESSAGES.messageFormat };
  const trimmed = value.trim();
  const length = Array.from(trimmed).length;
  if (length < 1 || length > max) return { ok: false, message: FIELD_MESSAGES.messageRule(max) };
  return { ok: true, value: trimmed };
}

/** 答案輸入的長度上限(字元)。標準答案本身最長 100 字;提交容許較長是因為正規化(NFKC)可能改變長度。 */
export const ANSWER_INPUT_MAX = 200;

/** 提交的答案:首尾空白去除後 1 到 ANSWER_INPUT_MAX 字(以字元計,與資料庫一致)。比對本身只在資料庫內進行。 */
export function validateAnswer(value: unknown, max: number = ANSWER_INPUT_MAX): FieldResult {
  if (typeof value !== "string" || hasUnstorableText(value)) return { ok: false, message: FIELD_MESSAGES.answerFormat };
  const trimmed = value.trim();
  const length = Array.from(trimmed).length;
  if (length < 1 || length > max) return { ok: false, message: FIELD_MESSAGES.answerRule(max) };
  return { ok: true, value: trimmed };
}
