// Supabase Storage(題目圖片的正本)。bucket 是私有的,只有 CI 的 secret key 能寫、讀。
// 新式金鑰(sb_secret_...)不是 JWT:閘道只檢查 apikey 標頭,所以只送 apikey,不送 Authorization。
export const BUCKET = "puzzle-media";

export function storageConfig(env = process.env) {
  const key = env.CI_IMPORT_KEY;
  if (!key) throw new Error("缺少環境變數 CI_IMPORT_KEY");
  let url = env.STORAGE_URL;
  if (!url) {
    const m = /^(https?:\/\/[^/]+)\/rest\/v1\/?$/.exec(env.REST_URL ?? "");
    url = m ? `${m[1]}/storage/v1` : "";
  }
  if (!url) throw new Error("缺少環境變數 STORAGE_URL(例如 https://<專案代碼>.supabase.co/storage/v1),也無法由 REST_URL 推得");
  return { url: url.replace(/\/+$/, ""), key };
}

const enc = (p) => p.split("/").map(encodeURIComponent).join("/");

export async function uploadObject(cfg, objectPath, data, mime) {
  let res;
  try {
    res = await fetch(`${cfg.url}/object/${BUCKET}/${enc(objectPath)}`, {
      method: "POST",
      headers: { apikey: cfg.key, "content-type": mime, "x-upsert": "true", "cache-control": "max-age=31536000" },
      body: data,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) { throw new Error(`上傳 ${objectPath} 失敗:無法連線 Storage(${e.cause?.code ?? e.message})`); }
  if (!res.ok) throw new Error(`上傳 ${objectPath} 失敗:HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

export async function downloadObject(cfg, objectPath) {
  let res;
  try {
    res = await fetch(`${cfg.url}/object/authenticated/${BUCKET}/${enc(objectPath)}`, {
      headers: { apikey: cfg.key },
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) { throw new Error(`下載 ${objectPath} 失敗:無法連線 Storage(${e.cause?.code ?? e.message})`); }
  if (!res.ok) throw new Error(`下載 ${objectPath} 失敗:HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}
