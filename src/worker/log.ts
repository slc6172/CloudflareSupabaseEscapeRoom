// 結構化日誌:一行一個 JSON;使用者可控的字串一律先去除控制字元並截斷。絕不記錄請求本文。
const MAX_FIELD = 100;

export function sanitize(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .slice(0, MAX_FIELD);
}

export function logEvent(level: "info" | "warn" | "error", event: string, rid: string, fields: Record<string, unknown> = {}): void {
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) safe[k] = sanitize(v);
  const line = JSON.stringify({ level, event, rid, ...safe });
  (level === "error" ? console.error : console.log)(line);
}
