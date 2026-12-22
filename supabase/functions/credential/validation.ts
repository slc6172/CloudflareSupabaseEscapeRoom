// 第二道輸入檢查(Worker 已經用執行期設定的精確界線檢查過一次)。
// 這裡只強制「設定信封」的絕對界線:暱稱最多 32 字、PIN 4 到 16 位數字;精確的長度由資料庫的設定再檢查。
export const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const NICKNAME_PATTERN = /^[\p{L}\p{N}_-]{1,32}$/u;
export const PIN_PATTERN = /^[0-9]{4,16}$/;
export const SESSION_HASH = /^[0-9a-f]{64}$/;
const RESERVED = ["system", "系統", "admin", "管理員"];

export const normalizeNicknameKey = (value: string): string => value.trim().normalize("NFKC").toLowerCase();

/** 回傳去除首尾空白後的暱稱;不合格回傳 null。 */
export function checkNickname(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!NICKNAME_PATTERN.test(trimmed)) return null;
  if (RESERVED.includes(normalizeNicknameKey(trimmed))) return null;
  return trimmed;
}

export const checkPin = (value: unknown): value is string => typeof value === "string" && PIN_PATTERN.test(value);
export const checkSessionHash = (value: unknown): value is string => typeof value === "string" && SESSION_HASH.test(value);
export const checkThemeId = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && SLUG.test(value);
/** 房間代碼:32 字元字集(去除 0 O 1 I),長度 8 到 12(設定信封的絕對界線)。 */
export const ROOM_CODE = /^[A-HJ-NP-Z2-9]{8,12}$/;
export const checkRoomCode = (value: unknown): value is string => typeof value === "string" && ROOM_CODE.test(value);
