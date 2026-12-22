// PIN 雜湊:HMAC-SHA256(pepper, PBKDF2-HMAC-SHA256(PIN, 每位玩家獨立的鹽, 600,000 次))。
// 迭代次數依第 02 張在 Supabase Edge Function 的實測(約 114 ms,2 秒 CPU 上限的 6%)。
// pepper 只存在於 Edge Function 的執行期密鑰,絕不進資料庫、日誌或 CI。
const enc = new TextEncoder();

export const PBKDF2_ITERATIONS = 600_000;
export const PIN_PARAMS = `pbkdf2-sha256:${PBKDF2_ITERATIONS}+hmac-sha256`;

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^([0-9a-f]{2})+$/.test(hex)) throw new TypeError("invalid hex");
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function newSaltHex(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

export async function hashPin(pin: string, saltHex: string, pepper: string): Promise<string> {
  const pinKey = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations: PBKDF2_ITERATIONS }, pinKey, 256);
  const macKey = await crypto.subtle.importKey("raw", enc.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", macKey, derived));
}
