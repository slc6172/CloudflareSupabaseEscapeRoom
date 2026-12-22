// 離線的設定驗證(CI 第一道關)。資料庫會用「信封」再檢查一次(第二道關),兩邊的變數名單由測試比對是否一致。
export const INT_NAMES = [
  "max_players_per_room", "max_total_rooms", "max_active_rooms", "active_window_minutes",
  "max_room_creations_per_hour", "max_room_creations_per_day", "nickname_max", "pin_min", "pin_max",
  "message_max", "room_code_length", "chat_min_interval_ms", "answer_min_interval_ms",
  "login_lock_after_failures", "login_lock_base_seconds", "login_lock_max_seconds",
  "turnstile_after_aggregate_failures", "poll_max_messages", "max_chat_events_per_room",
  "fallback_poll_seconds", "realtime_jwt_ttl_minutes", "session_idle_hours", "session_absolute_days",
  "room_cleanup_days", "empty_room_cleanup_hours", "security_events_retention_days", "puzzle_version_retention_days", "usage_alert_percent",
  "puzzle_pick_min", "puzzle_pick_max", "max_sequential_puzzles",
  "media_max_bytes_image", "media_max_dimension_image",
];
export const SET_NAMES = ["media_allowed_kinds", "media_allowed_mimes"];
export const ENUM_NAMES = ["media_delivery"];
export const KNOWN_NAMES = [...INT_NAMES, ...SET_NAMES, ...ENUM_NAMES];

// 跨變數條件:[較小者, 較大者]。
const PAIRS = [
  ["pin_min", "pin_max"],
  ["puzzle_pick_min", "puzzle_pick_max"],
  ["login_lock_base_seconds", "login_lock_max_seconds"],
];

export function validateConfig(cfg) {
  const errors = [];
  const err = (name, msg) => errors.push(`config_invalid: ${name}: ${msg}`);
  const limits = cfg?.limits;
  if (limits === null || typeof limits !== "object" || Array.isArray(limits)) {
    return ["config_invalid: limits 必須是物件"];
  }
  for (const name of Object.keys(limits)) {
    if (!KNOWN_NAMES.includes(name)) err(name, "不是已知的設定變數");
  }
  for (const name of KNOWN_NAMES) {
    if (!(name in limits)) { err(name, "缺少這個變數"); continue; }
    const item = limits[name];
    if (item === null || typeof item !== "object") { err(name, "必須是物件"); continue; }
    if (INT_NAMES.includes(name)) {
      const { value, min, max } = item;
      if (![value, min, max].every(Number.isInteger)) { err(name, "value、min、max 都必須是整數"); continue; }
      if (min > max) { err(name, `界線不合理:min ${min} 大於 max ${max}`); continue; }
      if (value < min || value > max) err(name, `值 ${value} 超出界線 [${min}, ${max}]`);
    } else if (SET_NAMES.includes(name)) {
      if (!Array.isArray(item.value) || item.value.length === 0) { err(name, "value 必須是非空陣列"); continue; }
      if (!Array.isArray(item.allowed)) { err(name, "allowed 必須是陣列"); continue; }
      const outside = item.value.filter((x) => typeof x !== "string" || !item.allowed.includes(x));
      if (outside.length) err(name, `含有不在 allowed 內的成員:${outside.join(", ")}`);
      if (new Set(item.value).size !== item.value.length) err(name, "成員不可重複");
    } else {
      if (typeof item.value !== "string" || !Array.isArray(item.allowed) || !item.allowed.includes(item.value)) {
        err(name, `值必須是 allowed 其中之一(${JSON.stringify(item.allowed)})`);
      }
    }
  }
  for (const [lo, hi] of PAIRS) {
    const a = limits[lo]?.value, b = limits[hi]?.value;
    if (Number.isInteger(a) && Number.isInteger(b) && a > b) err(`${lo}/${hi}`, `${lo} (${a}) 不可大於 ${hi} (${b})`);
  }
  return errors;
}
