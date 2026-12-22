// 執行期設定:從資料庫讀取(RPC get_config),在 isolate 內快取約 60 秒。
import { ApiError } from "../../shared/errors";
import type { LimitName } from "../../shared/limits";
import type { Env } from "./gateway";

export interface Config {
  int(name: LimitName): number;
  str(name: LimitName): string;
  list(name: LimitName): string[];
}

const DEFAULT_TTL_MS = 60_000;
type Snapshot = Record<string, unknown>;
let cache: { at: number; values: Snapshot } | null = null;
let inflight: Promise<Snapshot> | null = null;

async function fetchSnapshot(env: Env): Promise<Snapshot> {
  const res = await fetch(`${env.REST_URL}/rpc/get_config`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: env.SECRET_KEY, authorization: `Bearer ${env.SECRET_KEY}` },
    body: "{}",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("config fetch failed");
  const json = (await res.json()) as Snapshot;
  if (json === null || typeof json !== "object") throw new Error("config malformed");
  return json;
}

function wrap(values: Snapshot): Config {
  const get = (name: string) => {
    if (!(name in values)) throw new Error(`config missing: ${name}`); // 程式錯誤 → INTERNAL
    return values[name];
  };
  return {
    int: (n) => { const v = get(n); if (typeof v !== "number") throw new Error(`config type: ${n}`); return v; },
    str: (n) => { const v = get(n); if (typeof v !== "string") throw new Error(`config type: ${n}`); return v; },
    list: (n) => { const v = get(n); if (!Array.isArray(v)) throw new Error(`config type: ${n}`); return v as string[]; },
  };
}

export async function loadConfig(env: Env): Promise<Config> {
  const ttl = Number(env.CONFIG_CACHE_TTL_MS ?? DEFAULT_TTL_MS);
  const now = Date.now();
  if (cache && now - cache.at < ttl) return wrap(cache.values);
  try {
    inflight ??= fetchSnapshot(env).finally(() => { inflight = null; });
    const values = await inflight;
    cache = { at: Date.now(), values };
    return wrap(values);
  } catch {
    // 資料庫暫時不可用:有舊值就沿用(下一個請求會再試),完全沒有才回報 UNAVAILABLE。
    if (cache) return wrap(cache.values);
    throw new ApiError("UNAVAILABLE");
  }
}
