// 呼叫資料庫 RPC(PostgREST)。CI 用具名的 secret key(CI_IMPORT_KEY)。
export async function callRpc(restUrl, key, name, body = {}) {
  let res;
  try {
    res = await fetch(`${restUrl}/rpc/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) { throw new Error(`無法連線資料庫:${e.cause?.code ?? e.message}`); }
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(`${name} 失敗(HTTP ${res.status}):${json?.message ?? text.slice(0, 300)}`);
  return json;
}
