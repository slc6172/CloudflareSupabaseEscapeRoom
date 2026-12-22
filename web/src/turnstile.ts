// Cloudflare Turnstile(不可見模式)的載入器。唯一允許的外部腳本,CSP 也只多允許這個網域。
// 沒有設定網站金鑰、腳本被擋下、逾時或驗證失敗時一律回傳空 token,由伺服端回 CAPTCHA_REQUIRED(固定訊息),不會卡住畫面。
export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export interface TurnstileApi {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

export interface TurnstileDeps {
  siteKey?: string;
  loadScript?: (src: string) => Promise<void>;
  getApi?: () => TurnstileApi | undefined;
  doc?: Document;
  timeoutMs?: number;
}

function defaultLoadScript(doc: Document): (src: string) => Promise<void> {
  return (src) =>
    new Promise<void>((resolve, reject) => {
      const el = doc.createElement("script");
      el.src = src;
      el.async = true;
      el.defer = true;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error("turnstile script failed"));
      doc.head.append(el);
    });
}

export function createTurnstile(deps: TurnstileDeps): () => Promise<string> {
  const doc = deps.doc ?? document;
  const load = deps.loadScript ?? defaultLoadScript(doc);
  const getApi = deps.getApi ?? (() => (window as unknown as { turnstile?: TurnstileApi }).turnstile);
  const timeoutMs = deps.timeoutMs ?? 30_000;
  let loading: Promise<void> | null = null;
  let widgetId: string | null = null;
  let pending: ((token: string) => void) | null = null;

  return async function getToken(): Promise<string> {
    if (!deps.siteKey) return "";
    try {
      loading ??= load(TURNSTILE_SCRIPT);
      await loading;
    } catch {
      loading = null; // 下次可以重試
      return "";
    }
    const api = getApi();
    if (!api) return "";

    return new Promise<string>((resolve) => {
      let done = false;
      const finish = (token: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(token);
      };
      const timer = setTimeout(() => finish(""), timeoutMs);
      pending = finish;
      if (widgetId === null) {
        const container = doc.createElement("div");
        container.className = "turnstile";
        doc.body.append(container);
        widgetId = api.render(container, {
          sitekey: deps.siteKey,
          execution: "execute",
          appearance: "interaction-only",
          callback: (t: string) => pending?.(t),
          "error-callback": () => pending?.(""),
          "expired-callback": () => pending?.(""),
        });
      } else {
        api.reset(widgetId); // token 只能用一次
      }
      api.execute(widgetId);
    });
  };
}
