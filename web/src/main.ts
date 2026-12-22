import "./style.css";
import { createApp } from "./app";
import { createSupabaseTransport } from "./realtime";
import { createTurnstile } from "./turnstile";

// 網站金鑰是公開值,建置時由 GitHub Variable TURNSTILE_SITE_KEY 帶入;沒有設定時人機驗證取不到 token,伺服端會回 CAPTCHA_REQUIRED。
const getTurnstileToken = createTurnstile({ siteKey: import.meta.env.VITE_TURNSTILE_SITE_KEY });

createApp(document.getElementById("app")!, {
  fetch: window.fetch.bind(window),
  getTurnstileToken,
  restoreSession: true,
  realtimeTransport: createSupabaseTransport,
});
