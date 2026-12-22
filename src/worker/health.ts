import type { Env } from "./gateway";

/** 資料庫是否可用:呼叫 health_ping(真的碰到資料庫)。/api/health 與每日保活共用同一份邏輯。 */
export async function dbIsUp(env: Env): Promise<boolean> {
  try {
    const res = await fetch(`${env.REST_URL}/rpc/health_ping`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        apikey: env.SECRET_KEY,
        authorization: `Bearer ${env.SECRET_KEY}`,
      },
      body: "{}",
      signal: AbortSignal.timeout(5000), // 資料庫沒有回應時不要一直掛著(健康檢查與每日保活共用)
    });
    return res.ok && (await res.json()) === true;
  } catch {
    return false;
  }
}

/**
 * 每日保活:只碰一次資料庫,免費專案才不會因為閒置被暫停。
 * 不呼叫清除(清除只由資料庫的 pg_cron 負責)、不持有任何清除權限、不依賴 pg_cron。
 * 資料庫不可用時拋出錯誤,讓 Cloudflare 把這次排程執行標為失敗(儀表板可見)。
 */
export async function keepAlive(env: Env): Promise<void> {
  if (!(await dbIsUp(env))) throw new Error("keepalive failed: database is not reachable");
}
