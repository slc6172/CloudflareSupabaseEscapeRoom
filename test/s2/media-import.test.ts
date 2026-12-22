// 第 19 張(階段 4):匯入時的重新編碼、上傳到 Storage(正本)、待上傳的恢復,與靜態資產的產生。S2。
// 用假的 Supabase Storage 伺服器(test/s2/media-helpers.ts)驗證:標頭、路徑、內容、冪等、失敗恢復、完整性檢查。
// AC-CONTENT-02(重新編碼、去 EXIF 的實際位元組)、AC-CONTENT-06(整份失敗時資料庫不變)。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { sql, rpc, serviceJwt, restUrl } from "../support/stack";
import { ROOT, resetContent } from "./helpers";
import { makeMediaPacks, startFakeStorage, png, jpeg, jpegWithExif, pngWithTrailingHtml, sha256, EXIF_MARKER, type FakeStorage } from "./media-helpers";

let storage: FakeStorage;
const key = () => serviceJwt();
/** 非同步執行子行程。**不能用 spawnSync**:假的 Storage 伺服器跑在這個測試行程裡,同步等待會讓它回不了請求(死鎖)。 */
function runNode(args: string[], envx: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("node", args, { cwd: ROOT, env: { PATH: process.env.PATH!, ...envx } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const baseEnv = () => ({ REST_URL: restUrl(), CI_IMPORT_KEY: key(), STORAGE_URL: `${storage.url}/storage/v1` });
const imp = (dir: string, extra: Record<string, string> = {}) => runNode([path.join(ROOT, "scripts/content/import.mjs"), "--packs", dir], { ...baseEnv(), ...extra });
const genMedia = (packs: string, out: string, extra: Record<string, string> = {}, flags: string[] = []) =>
  runNode([path.join(ROOT, "scripts/content/gen-media.mjs"), "--packs", packs, "--out", out, ...flags], { ...baseEnv(), ...extra });
const outDir = () => mkdtempSync(path.join(tmpdir(), "media-out-"));
const q = (s: string) => sql(s).out;
const uploads = () => storage.requests.filter((r) => r.method === "POST");

beforeAll(async () => { storage = await startFakeStorage(8917, key()); });
afterAll(() => { storage.stop(); });
beforeEach(() => { resetContent(); storage.objects.clear(); storage.requests.length = 0; storage.failUploads(0); });

describe("匯入帶圖的匯入包", () => {
  it("重新編碼後上傳:去除 EXIF 與 GPS 標記、方向轉正、多語言檔案尾端的 HTML 被丟掉;資料庫記的雜湊與位元組數就是上傳的內容", async () => {
    const dir = makeMediaPacks({
      puzzles: [{ id: "p1", media: [{ file: "exif.jpg", alt: "帶位置的照片" }, { file: "poly.png", alt: "多語言檔案" }] }, { id: "p2" }],
      files: { "exif.jpg": await jpegWithExif(), "poly.png": await pngWithTrailingHtml() },
    });
    const r = (await imp(dir));
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(storage.objects.size).toBe(2);
    for (const [name, o] of storage.objects) {
      expect(name).toMatch(/^puzzle-media\/images\/[0-9a-f]{32}\.(jpg|png)$/);
      expect(o.body.includes(Buffer.from(EXIF_MARKER))).toBe(false);
      expect(o.body.includes(Buffer.from("<script"))).toBe(false);
      expect(o.body.includes(Buffer.from("TRAILER-MARKER"))).toBe(false);
      const meta = await sharp(o.body).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.icc).toBeUndefined();
      expect(meta.orientation === undefined || meta.orientation === 1).toBe(true);
    }
    // 方向 6 的 40x20 轉正後是 20x40;資料庫的尺寸、位元組數與雜湊是「重新編碼後」的
    const row = q("select width || 'x' || height || '|' || mime || '|' || bytes || '|' || sha256 from puzzle_media where alt_text = '帶位置的照片'").split("|");
    expect(row[0]).toBe("20x40");
    expect(row[1]).toBe("image/jpeg");
    const obj = [...storage.objects.values()].find((o) => o.contentType === "image/jpeg")!;
    expect(Number(row[2])).toBe(obj.body.length);
    expect(row[3]).toBe(sha256(obj.body));
    expect(q("select count(*) from puzzle_media where uploaded_at is null")).toBe("0");
  });
  it("上傳請求:只用 apikey 標頭(沒有 Authorization)、內容型別正確、帶 upsert;路徑是隨機 128 位元,與發佈路徑不同", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
    expect((await imp(dir)).status).toBe(0);
    const [req] = uploads();
    expect(req.headers.apikey).toBe(key());
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers["content-type"]).toBe("image/png");
    expect(req.headers["x-upsert"]).toBe("true");
    const stor = q("select storage_path from puzzle_media"), pub = q("select publish_path from puzzle_media");
    expect(req.url).toBe(`/storage/v1/object/puzzle-media/${stor}`);
    expect(stor).toMatch(/^images\/[0-9a-f]{32}\.png$/);
    expect(pub).toMatch(/^\/media\/[0-9a-f]{32}\.png$/);
    expect(stor.slice(7, 39)).not.toBe(pub.slice(7, 39)); // 兩個隨機值互相獨立
  });
  it("重複匯入同一份:沒有新的上傳請求、沒有新版本、顯示沒有變動(冪等)", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
    expect((await imp(dir)).status).toBe(0);
    const before = [uploads().length, q("select count(*) from puzzle_versions"), q("select string_agg(publish_path, ',') from puzzle_media")];
    const again = (await imp(dir));
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/沒有變動/);
    expect([uploads().length, q("select count(*) from puzzle_versions"), q("select string_agg(publish_path, ',') from puzzle_media")]).toEqual(before);
  });
  it("只改 alt:新版本,不重新上傳(同一個檔案)", async () => {
    const files = { "a.png": await png() };
    expect((await imp(makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png", alt: "舊" }] }, { id: "p2" }], files }))).status).toBe(0);
    const n = uploads().length;
    const r = (await imp(makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png", alt: "新" }] }, { id: "p2" }], files })));
    expect(r.status, r.stderr).toBe(0);
    expect(uploads().length).toBe(n);
    expect(q("select count(*) from puzzle_versions where puzzle_id = 'p1'")).toBe("2");
    expect(q("select count(distinct publish_path) from puzzle_media")).toBe("1");
  });
  it("整份驗證失敗時資料庫完全不變、也不上傳(好圖與壞圖同包)", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "ok.png" }] }, { id: "p2", media: [{ file: "bad.png" }] }], files: { "ok.png": await png(), "bad.png": Buffer.from("not an image") } });
    const r = (await imp(dir));
    expect(r.status).not.toBe(0);
    expect(q("select (select count(*) from puzzles) || ',' || (select count(*) from puzzle_media)")).toBe("0,0");
    expect(storage.requests.length).toBe(0);
  });
  it("jpeg 也能放(副檔名 .jpeg),mime 與發佈副檔名一致", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.jpeg" }] }, { id: "p2" }], files: { "a.jpeg": await jpeg() } });
    expect((await imp(dir)).status).toBe(0);
    expect(q("select mime || '|' || right(publish_path, 4) || '|' || right(storage_path, 4) from puzzle_media")).toBe("image/jpeg|.jpg|.jpg");
  });
});

describe("上傳失敗的恢復(待上傳清單)", () => {
  it("Storage 暫時故障:匯入指令失敗並指出 HTTP 狀態,資料已寫入但標為待上傳;修好後重跑只補上傳、不產生新版本", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
    storage.failUploads(1, 503);
    const bad = (await imp(dir));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/503/);
    expect(bad.stderr).toMatch(/上傳/);
    expect(q("select count(*) from puzzle_media where uploaded_at is null")).toBe("1");
    expect(storage.objects.size).toBe(0);
    const versions = q("select count(*) from puzzle_versions");
    const retry = (await imp(dir));
    expect(retry.status, retry.stderr).toBe(0);
    expect(storage.objects.size).toBe(1);
    expect(q("select count(*) from puzzle_media where uploaded_at is null")).toBe("0");
    expect(q("select count(*) from puzzle_versions")).toBe(versions);
  });
  it("已成功上傳的先標記:兩張圖其中一張失敗,重跑只補失敗的那一張", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }, { file: "b.png" }] }, { id: "p2" }], files: { "a.png": await png(40, 30), "b.png": await png(41, 30) } });
    // 第一次上傳成功、第二次失敗(假伺服器只讓「第二個上傳請求」失敗)
    let n = 0;
    const flaky = startFlaky(storage, () => ++n === 2);
    try {
      const bad = (await imp(dir));
      expect(bad.status).not.toBe(0);
      expect(q("select count(*) from puzzle_media where uploaded_at is not null")).toBe("1");
    } finally { flaky(); }
    const before = uploads().length;
    expect((await imp(dir)).status).toBe(0);
    expect(uploads().length).toBe(before + 1);
    expect(q("select count(*) from puzzle_media where uploaded_at is null")).toBe("0");
  });
  it("需要上傳卻沒有 STORAGE_URL(也無法由 REST_URL 推得):清楚的錯誤,不是當掉", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
    const r = await imp(dir, { STORAGE_URL: "" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/STORAGE_URL/);
  });
  it("沒有圖片的匯入包不需要 Storage 設定(既有流程不受影響)", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: {} });
    expect((await imp(dir, { STORAGE_URL: "" })).status).toBe(0);
  });
  it("Storage 回 401(金鑰不對):失敗並指出 HTTP 401", async () => {
    const other = await startFakeStorage(8918, "some-other-key");
    try {
      const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
      const r = (await imp(dir, { STORAGE_URL: `${other.url}/storage/v1` }));
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/401/);
    } finally { other.stop(); }
  });
});

describe("產生靜態資產(gen-media)", () => {
  it("每個發佈路徑寫成一個檔案(檔名就是路徑的最後一段),內容的 sha256 與資料庫相符;先清掉舊檔", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }, { file: "b.jpg" }] }, { id: "p2" }], files: { "a.png": await png(), "b.jpg": await jpeg() } });
    expect((await imp(dir)).status).toBe(0);
    const out = outDir();
    writeFileSync(path.join(out, "stale.png"), "old");
    const g = (await genMedia(dir, out));
    expect(g.status, g.stderr + g.stdout).toBe(0);
    const rows = q("select publish_path || '|' || sha256 || '|' || bytes from puzzle_media").split("\n").map((l) => l.split("|"));
    expect(readdirSync(out).sort()).toEqual(rows.map((r) => path.basename(r[0])).sort());
    for (const [pub, sha, bytes] of rows) {
      const buf = readFileSync(path.join(out, path.basename(pub)));
      expect(sha256(buf)).toBe(sha);
      expect(buf.length).toBe(Number(bytes));
    }
    expect(storage.requests.filter((r) => r.method === "GET").length).toBe(0); // 本機有就不下載
  });
  it("被新版本取代的舊圖(進行中的房間還要用)也要發佈:本機匯入包沒有了,就從 Storage 下載", async () => {
    const dirA = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png(40, 30) } });
    expect((await imp(dirA)).status).toBe(0);
    const oldPub = q("select publish_path from puzzle_media");
    const dirB = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png(50, 30) } });
    expect((await imp(dirB)).status).toBe(0);
    const out = outDir();
    const g = (await genMedia(dirB, out));
    expect(g.status, g.stderr + g.stdout).toBe(0);
    expect(readdirSync(out).length).toBe(2);
    expect(existsSync(path.join(out, path.basename(oldPub)))).toBe(true);
    const gets = storage.requests.filter((r) => r.method === "GET");
    expect(gets.length).toBe(1); // 只有舊圖需要下載
    expect(gets[0].url).toMatch(/^\/storage\/v1\/object\/authenticated\/puzzle-media\/images\/[0-9a-f]{32}\.png$/);
    expect(gets[0].headers.apikey).toBe(key());
    expect(gets[0].headers.authorization).toBeUndefined();
  });
  it("Storage 的內容被竄改(雜湊不符)→ 失敗,不發佈", async () => {
    const dirA = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png(40, 30) } });
    expect((await imp(dirA)).status).toBe(0);
    const oldStor = q("select storage_path from puzzle_media");
    expect((await imp(makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png(50, 30) } }))).status).toBe(0);
    storage.objects.set(`puzzle-media/${oldStor}`, { body: Buffer.from("tampered"), contentType: "image/png" });
    const g = (await genMedia(makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: {} }), outDir()));
    expect(g.status).not.toBe(0);
    expect(g.stderr).toMatch(/雜湊|不符/);
  });
  it("Storage 找不到已標記為上傳的物件(404)→ 失敗並指出路徑", async () => {
    const dirA = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
    expect((await imp(dirA)).status).toBe(0);
    storage.objects.clear();
    const g = (await genMedia(makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: {} }), outDir()));
    expect(g.status).not.toBe(0);
    expect(g.stderr).toMatch(/404/);
    expect(g.stderr).toMatch(/images\/[0-9a-f]{32}\.png/);
  });
  it("從未上傳成功、本機也沒有的圖(例如上傳失敗後又改了圖):警告並略過,不擋住部署", async () => {
    const dirA = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png(40, 30) } });
    storage.failUploads(1, 500);
    expect((await imp(dirA)).status).not.toBe(0); // A 待上傳
    const dirB = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png(50, 30) } });
    const b = (await imp(dirB));
    expect(b.stderr + b.stdout).toMatch(/警告|略過|本機沒有/);
    const out = outDir();
    const g = (await genMedia(dirB, out));
    expect(g.status, g.stderr).toBe(0);
    expect(g.stdout + g.stderr).toMatch(/略過|警告/);
    expect(readdirSync(out).length).toBe(1);
  });
  it("單檔大小超過靜態資產上限 → 失敗(上限預設 25 MiB;--max-file-bytes 可在診斷時調低)", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }] }, { id: "p2" }], files: { "a.png": await png() } });
    expect((await imp(dir)).status).toBe(0);
    const bytes = Number(q("select bytes from puzzle_media"));
    const out = outDir();
    const over = await genMedia(dir, out, {}, ["--max-file-bytes", String(bytes - 1)]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toMatch(/單檔大小.*上限|超過.*上限/);
    expect((await genMedia(dir, out, {}, ["--max-file-bytes", String(bytes)])).status).toBe(0); // 剛好等於上限可以
  });
  it("檔案數超過靜態資產上限 → 失敗(上限預設 19,500,留給前端與其他檔案;--max-files 可調低)", async () => {
    const dir = makeMediaPacks({ puzzles: [{ id: "p1", media: [{ file: "a.png" }, { file: "b.png" }] }, { id: "p2" }], files: { "a.png": await png(40, 30), "b.png": await png(41, 30) } });
    expect((await imp(dir)).status).toBe(0);
    const out = outDir();
    const over = await genMedia(dir, out, {}, ["--max-files", "1"]);
    expect(over.status).not.toBe(0);
    expect(over.stderr).toMatch(/檔數.*上限/);
    expect((await genMedia(dir, out, {}, ["--max-files", "2"])).status).toBe(0);
  });
  it("沒有任何圖片:成功、輸出資料夾存在且是空的", async () => {
    expect((await imp(makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: {} }))).status).toBe(0);
    const out = path.join(outDir(), "media");
    const g = (await genMedia(makeMediaPacks({ puzzles: [{ id: "p1" }, { id: "p2" }], files: {} }), out));
    expect(g.status, g.stderr).toBe(0);
    expect(existsSync(out) && readdirSync(out).length === 0).toBe(true);
  });
});

/** 讓假伺服器的上傳依條件失敗(只用於「第二個請求失敗」這類情境);回傳還原函式。 */
function startFlaky(s: FakeStorage, shouldFail: () => boolean): () => void {
  s.failUploads(0);
  s.setGate((method) => method === "POST" && shouldFail());
  return () => s.setGate(null);
}
