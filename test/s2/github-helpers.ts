// 第 23 張的測試輔助:假的 GitHub API 與假的健康檢查伺服器(跑在測試行程裡,呼叫它的子行程必須用非同步 spawn)。
import http from "node:http";

export interface FakeIssue { number: number; title: string; body: string; labels: string[]; state: "open" | "closed" }
export interface FakeRequest { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
export interface FakeGitHub {
  url: string; issues: FakeIssue[]; requests: FakeRequest[];
  setGate(fn: ((method: string, url: string) => number | null) | null): void; // 回傳狀態碼 = 讓該請求失敗
  stop(): void;
}

export function startFakeGitHub(port: number, repo = "owner/repo"): Promise<FakeGitHub> {
  const issues: FakeIssue[] = [];
  const requests: FakeRequest[] = [];
  let gate: ((m: string, u: string) => number | null) | null = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      requests.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const fail = gate?.(req.method!, req.url!);
      if (fail) { res.writeHead(fail, { "content-type": "application/json" }); res.end(JSON.stringify({ message: "forced failure" })); return; }
      const u = new URL(req.url!, "http://x");
      if (u.pathname !== `/repos/${repo}/issues`) { res.writeHead(404); res.end("{}"); return; }
      if (req.method === "GET") {
        const label = u.searchParams.get("labels");
        const list = issues.filter((i) => i.state === (u.searchParams.get("state") ?? "open") && (!label || i.labels.includes(label)));
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(list)); return;
      }
      if (req.method === "POST") {
        const j = JSON.parse(body);
        const issue: FakeIssue = { number: issues.length + 1, title: j.title, body: j.body, labels: j.labels ?? [], state: "open" };
        issues.push(issue);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ number: issue.number, html_url: `https://github.example/${repo}/issues/${issue.number}` })); return;
      }
      res.writeHead(405); res.end("{}");
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${port}`, issues, requests,
    setGate: (fn) => { gate = fn; },
    stop: () => { server.closeAllConnections?.(); server.close(); },
  })));
}

export interface FakeHealth { url: string; setResponse(status: number, body: string): void; hits(): number; stop(): void }
export function startFakeHealth(port: number): Promise<FakeHealth> {
  let status = 200, body = JSON.stringify({ ok: true }), hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(status, { "content-type": "application/json" }); res.end(body);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${port}`,
    setResponse: (s, b) => { status = s; body = b; },
    hits: () => hits,
    stop: () => { server.closeAllConnections?.(); server.close(); },
  })));
}

// 第 23 張後續:假的 Cloudflare GraphQL Analytics API(查 Worker 的真實請求數)。
export interface FakeCloudflare {
  url: string; requests: FakeRequest[];
  /** 下一次回應的內容;fn 回傳 [狀態碼, 本文]。 */
  setReply(fn: (req: FakeRequest) => [number, string]): void;
  stop(): void;
}
export function startFakeCloudflare(port: number): Promise<FakeCloudflare> {
  const requests: FakeRequest[] = [];
  let reply: (req: FakeRequest) => [number, string] = () => [200, JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 0 } }] }] } }, errors: null })];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const r: FakeRequest = { method: req.method!, url: req.url!, headers: req.headers, body };
      requests.push(r);
      const [status, text] = reply(r);
      res.writeHead(status, { "content-type": "application/json" }); res.end(text);
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${port}/client/v4`, requests,
    setReply: (fn) => { reply = fn; },
    stop: () => { server.closeAllConnections?.(); server.close(); },
  })));
}
export const cfRows = (...counts: number[]) =>
  JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: counts.map((n) => ({ sum: { requests: n } })) }] } }, errors: null });
