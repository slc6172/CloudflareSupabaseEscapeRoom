// 第 19 張的測試輔助:產生圖片樣本、帶圖片的匯入包、假的 Supabase Storage 伺服器。
import sharp from "sharp";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

export const sha256 = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");

/** 單色小圖:很小、可預測。 */
const solid = (w: number, h: number, c = "#3366cc") => sharp({ create: { width: w, height: h, channels: 3, background: c } });
export const png = (w = 40, h = 30) => solid(w, h).png().toBuffer();
export const jpeg = (w = 40, h = 30) => solid(w, h).jpeg().toBuffer();
export const webp = (w = 40, h = 30) => solid(w, h).webp().toBuffer();
export const EXIF_MARKER = "GPS-LOCATION-MARKER-12345";
/** 帶 EXIF(含可辨識的標記字串)與方向 6(順時針轉 90 度)的 JPEG:原始 40x20,轉正後應是 20x40。 */
export const jpegWithExif = () => solid(40, 20).jpeg().withMetadata({ orientation: 6, exif: { IFD0: { ImageDescription: EXIF_MARKER } } }).toBuffer();
/** 隨機雜訊:壓縮後很大(用來測試位元組上限)。 */
export const noisePng = async (w = 400, h = 400) =>
  sharp(randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
export const svg = () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10"/></svg>');
export const gif = () => solid(10, 10).gif().toBuffer();
/** PNG 後面接上一段 HTML(多語言檔案):重新編碼後這段不能留下。 */
export const pngWithTrailingHtml = async () => Buffer.concat([await png(), Buffer.from("<script>alert('x')</script><!--TRAILER-MARKER-->")]);
export const truncated = async () => { const b = await png(60, 60); return b.subarray(0, Math.floor(b.length / 2)); };
export const animatedWebp = async () => {
  const f1 = await solid(10, 10, "#ff0000").png().toBuffer(), f2 = await solid(10, 10, "#00ff00").png().toBuffer();
  return sharp([f1, f2], { join: { animated: true } }).webp().toBuffer();
};

export interface MediaSpec { file: string; alt?: string | null; kind?: string }
export interface PuzzleWithMedia { id: string; media?: MediaSpec[] }
/** 寫出一個帶 media 子資料夾的匯入包,回傳 packs 目錄。files:{ 檔名: 位元組 }。 */
export function makeMediaPacks(o: { id?: string; mode?: string; pick?: number; puzzles: PuzzleWithMedia[]; files: Record<string, Buffer>; extraFiles?: Record<string, Buffer> }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mpacks-"));
  const packDir = path.join(dir, o.id ?? "t1");
  mkdirSync(path.join(packDir, "media"), { recursive: true });
  const mode = o.mode ?? "random";
  const lines = ["theme:", `  id: ${o.id ?? "t1"}`, "  name: 測試題庫", "  description: 給測試用的題庫", `  mode: ${mode}`];
  if (mode === "random") lines.push(`  pick: ${o.pick ?? Math.min(2, o.puzzles.length)}`);
  lines.push("puzzles:");
  o.puzzles.forEach((p, i) => {
    lines.push(`  - id: ${p.id}`, `    question: "題目 ${p.id}"`, `    answer: "ans-${p.id}"`);
    if (mode === "sequential") lines.push(`    serial: ${i + 1}`);
    if (p.media) {
      lines.push("    media:");
      for (const m of p.media) {
        lines.push(`      - kind: ${m.kind ?? "image"}`, `        file: ${m.file}`);
        if (m.alt !== null) lines.push(`        alt: ${JSON.stringify(m.alt ?? `說明 ${m.file}`)}`);
      }
    }
  });
  writeFileSync(path.join(packDir, "pack.yaml"), lines.join("\n") + "\n");
  for (const [name, buf] of Object.entries({ ...o.files, ...(o.extraFiles ?? {}) })) writeFileSync(path.join(packDir, "media", name), buf);
  return dir;
}

export interface FakeStorage {
  url: string; stop: () => void;
  objects: Map<string, { body: Buffer; contentType: string }>;
  requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body?: string }>;
  /** 接下來 n 次上傳回傳這個狀態碼(模擬 Storage 暫時故障)。 */
  failUploads: (n: number, status?: number) => void;
  /** 依條件讓請求失敗(回 500):gate(method) 回傳 true 就失敗。null 解除。 */
  setGate: (gate: ((method: string) => boolean) | null) => void;
}
/** 最小的 Supabase Storage:POST /storage/v1/object/<bucket>/<path> 上傳、GET /storage/v1/object/authenticated/<bucket>/<path> 下載。需要正確的 apikey 標頭。 */
export async function startFakeStorage(port: number, apikey: string): Promise<FakeStorage> {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const requests: FakeStorage["requests"] = [];
  let failures = 0, failStatus = 500;
  let gate: ((method: string) => boolean) | null = null;
  const server = http.createServer((req, res) => {
    const record = { method: req.method ?? "", url: req.url ?? "", headers: req.headers } as FakeStorage["requests"][number];
    requests.push(record);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "DELETE") record.body = Buffer.concat(chunks).toString("utf8");
      const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.headers.apikey !== apikey) return send(401, { statusCode: "401", error: "Unauthorized", message: "Invalid API key" });
      const up = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(req.url ?? "");
      const down = /^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/.exec(req.url ?? "");
      if (gate && gate(req.method ?? "")) return send(500, { statusCode: "500", error: "boom", message: "gated failure" });
      // 刪除多個物件:DELETE /storage/v1/object/<bucket>,本文 {"prefixes":[...]};不存在的路徑略過,回傳實際刪除的項目。
      const rm = /^\/storage\/v1\/object\/([^/]+)$/.exec(req.url ?? "");
      if (req.method === "DELETE" && rm) {
        let prefixes: unknown;
        try { prefixes = JSON.parse(Buffer.concat(chunks).toString("utf8")).prefixes; } catch { prefixes = null; }
        if (!Array.isArray(prefixes) || prefixes.length > 1000 || prefixes.some((x) => typeof x !== "string")) return send(400, { message: "invalid prefixes" });
        const removed = [];
        for (const x of prefixes as string[]) if (objects.delete(`${rm[1]}/${x}`)) removed.push({ name: x, bucket_id: rm[1] });
        return send(200, removed);
      }
      if (req.method === "POST" && up) {
        if (failures > 0) { failures--; return send(failStatus, { statusCode: String(failStatus), error: "boom", message: "temporary failure" }); }
        objects.set(`${up[1]}/${up[2]}`, { body: Buffer.concat(chunks), contentType: String(req.headers["content-type"] ?? "") });
        return send(200, { Key: `${up[1]}/${up[2]}` });
      }
      if (req.method === "GET" && down) {
        const o = objects.get(`${down[1]}/${down[2]}`);
        if (!o) return send(404, { statusCode: "404", error: "not_found", message: "Object not found" });
        res.writeHead(200, { "content-type": o.contentType }); return res.end(o.body);
      }
      send(400, { message: "unsupported" });
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${port}`, stop: () => server.close(), objects, requests, failUploads: (n, s = 500) => { failures = n; failStatus = s; }, setGate: (g) => { gate = g; } };
}
