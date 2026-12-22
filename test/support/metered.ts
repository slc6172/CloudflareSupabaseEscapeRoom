// 第 26 張:計量用的 Worker。Worker 對外的每一個子請求(資料庫 RPC、Credential Service、Turnstile)都經過一個計數代理,
// 所以可以精確回答「這個入口對上游呼叫了幾次、呼叫了誰、各花多久、傳了多少位元組」。
// 另外量 workerd 行程的 CPU 時間(/proc),當作「每個請求的 Worker CPU」的本機指標。
import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { startExtraWorker, startExtraCredential } from "./stack";

export interface Hit {
  /** rest = Worker 直接呼叫的資料庫(PostgREST);cred = Credential Service;turnstile = 人機驗證;credrest = Credential Service 自己呼叫的資料庫 */
  target: "rest" | "cred" | "turnstile" | "credrest";
  method: string;
  /** rest 的 RPC 名稱(rpc/xxx → xxx)、其他為路徑 */
  name: string;
  status: number;
  ms: number;
  bytesIn: number;
  bytesOut: number;
}

function proxy(port: number, target: string, kind: Hit["target"], hits: Hit[], errors: string[]): Promise<http.Server> {
  // 上游不重用連線:Node 代理重用閒置連線時,會和對方「同時關閉」的競態而偶發 ECONNRESET(那是測試設備的錯,不是產品的錯)。
  const agent = new http.Agent({ keepAlive: false });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const t0 = performance.now();
      const u = new URL(req.url!, target);
      const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: { ...req.headers, host: u.host }, agent }, (ur) => {
        const out: Buffer[] = [];
        ur.on("data", (c) => out.push(c));
        ur.on("end", () => {
          const buf = Buffer.concat(out);
          const p = u.pathname;
          hits.push({ target: kind, method: req.method!, name: p.startsWith("/rpc/") ? p.slice(5) : p, status: ur.statusCode ?? 0, ms: performance.now() - t0, bytesIn: body.length, bytesOut: buf.length });
          res.writeHead(ur.statusCode ?? 502, ur.headers); res.end(buf);
        });
      });
      up.on("error", (e: NodeJS.ErrnoException) => { errors.push(`${kind} ${req.method} ${u.pathname} ${e.code ?? e.message}`); res.writeHead(502); res.end(); });
      up.end(body);
    });
  });
  server.keepAliveTimeout = 120_000; // Worker 端會重用連線;代理不要先關
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

/** 行程群組裡所有 workerd 行程的 CPU 時間總和(毫秒)。讀 /proc,只在 Linux 有效;其他平台回傳 NaN。 */
function workerdCpuMs(pgid: number): number {
  try {
    const hz = 100; // CLK_TCK
    let total = 0;
    for (const pid of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
      let stat: string;
      try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { continue; }
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // rest[0]=state, [1]=ppid, [2]=pgrp, ..., utime=[11], stime=[12]
      if (Number(rest[2]) !== pgid) continue;
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      if (!/workerd/.test(comm)) continue;
      total += (Number(rest[11]) + Number(rest[12])) * (1000 / hz);
    }
    return total;
  } catch { return NaN; }
}

export interface Metered {
  url: string;
  hits: Hit[];
  /** 計數代理自己遇到的連線錯誤(測試設備的錯誤,應該永遠是空的)。 */
  proxyErrors: string[];
  /** 目前的紀錄位置,配合 since() 取得「這一步之後」的上游呼叫。 */
  mark(): number;
  since(mark: number): Hit[];
  /** workerd 的累計 CPU 毫秒(整個群組)。 */
  cpuMs(): number;
  stop(): void;
}

/**
 * 啟動一個和主測試 Worker 設定相同、但上游呼叫都經過計數代理的 Worker。
 * 設定快取延長到 1 小時(預設 60 秒會讓每分鐘多一次設定查詢,干擾逐入口的精確計數);暖機之後設定查詢不再出現。
 */
export async function startMeteredWorker(basePort: number): Promise<Metered> {
  const hits: Hit[] = [];
  const proxyErrors: string[] = [];
  // 代理:Worker→資料庫(+1)、Worker→Credential(+2)、Worker→Turnstile(+3)、Credential→資料庫(+4);額外的 Credential Service 在 +5。
  const cred = await startExtraCredential(basePort + 5, { REST_URL: `http://127.0.0.1:${basePort + 4}`, PIN_PEPPER: "local-test-pin-pepper-0123456789abcdef-0123456789" });
  const servers = [
    await proxy(basePort + 1, process.env.S1_REST_URL!, "rest", hits, proxyErrors),
    await proxy(basePort + 2, cred.url, "cred", hits, proxyErrors),
    await proxy(basePort + 3, process.env.S1_TURNSTILE_CTRL!, "turnstile", hits, proxyErrors),
    await proxy(basePort + 4, process.env.S1_REST_URL!, "credrest", hits, proxyErrors),
  ];
  const w = await startExtraWorker(basePort, [
    "--var", `REST_URL:http://127.0.0.1:${basePort + 1}`,
    "--var", `CREDENTIAL_URL:http://127.0.0.1:${basePort + 2}`,
    "--var", `TURNSTILE_VERIFY_URL:http://127.0.0.1:${basePort + 3}/siteverify`,
    "--var", `REALTIME_JWT_PRIVATE_JWK:${process.env.S1_REALTIME_PRIVATE_JWK}`,
    "--var", "SUPABASE_PUBLISHABLE_KEY:sb_publishable_local_test_key",
    "--var", "IP_HASH_SECRET:local-test-ip-hash-secret-0123456789abcdef",
    "--var", "CONFIG_CACHE_TTL_MS:3600000",
  ]);
  const pgid = findPgid(basePort);
  return {
    url: w.url, hits, proxyErrors,
    mark: () => hits.length,
    since: (m) => hits.slice(m),
    cpuMs: () => workerdCpuMs(pgid),
    stop: () => { w.stop(); cred.stop(); for (const s of servers) { s.closeAllConnections?.(); s.close(); } },
  };
}

/** 找出 `wrangler dev --port <port>` 所在的行程群組。 */
function findPgid(port: number): number {
  for (const pid of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      const i = cmd.indexOf("--port");
      if (cmd.some((c) => /wrangler/.test(c)) && i >= 0 && cmd[i + 1] === String(port)) {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      }
    } catch { /* 行程已結束 */ }
  }
  return NaN;
}
