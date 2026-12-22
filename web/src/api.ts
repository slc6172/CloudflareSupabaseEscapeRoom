// API client。伺服端的回應只在 readResult 這「單一位置」被讀取並解析成錯誤碼;
// 其餘程式碼只看得到錯誤碼,看不到伺服端的任何文字。
import { isErrorCode, type ErrorCode } from "../../shared/errors";

export type ApiResult<T = unknown> = { ok: true; data: T } | { ok: false; code: ErrorCode };

export interface Api {
  get<T = unknown>(path: string): Promise<ApiResult<T>>;
  post<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>>;
}

const fail = (code: ErrorCode): ApiResult<never> => ({ ok: false, code });
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

async function readResult<T>(res: Response): Promise<ApiResult<T>> {
  let json: unknown;
  try { json = await res.json(); } catch {
    // Worker 自己的回應一定是 JSON 信封;失敗狀態卻不是 JSON,只可能來自平台(額度用盡的錯誤頁、閘道錯誤等)→ 暫時無法使用。
    // 成功狀態卻不是 JSON 是壞掉的回應 → INTERNAL。兩種都不顯示任何伺服端內容。
    return fail(res.ok ? "INTERNAL" : "UNAVAILABLE");
  }
  if (isObject(json) && json.ok === true) return { ok: true, data: json.data as T };
  if (isObject(json) && json.ok === false && isObject(json.error) && isErrorCode(json.error.code)) return fail(json.error.code);
  return fail("INTERNAL");
}

export function createApi(deps: {
  fetch: typeof fetch;
  /** 每個請求的最終結果都回報一次(降級偵測用)。鉤子的例外不影響請求結果。 */
  onResult?: (result: ApiResult<unknown>) => void;
}): Api {
  const call = async <T>(path: string, init: RequestInit): Promise<ApiResult<T>> => {
    let result: ApiResult<T>;
    try {
      const res = await deps.fetch(path, { credentials: "same-origin", ...init });
      result = await readResult<T>(res);
    } catch { result = fail("UNAVAILABLE"); }
    try { deps.onResult?.(result); } catch { /* 鉤子的錯誤不影響請求 */ }
    return result;
  };
  return {
    get: (path) => call(path, { method: "GET" }),
    post: (path, body) => call(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-escape-room-client": "web" },
      body: JSON.stringify(body),
    }),
  };
}
