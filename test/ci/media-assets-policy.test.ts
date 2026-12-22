// 第 19 張:圖片靜態資產的部署面規則。
// - /media/* 是不可變的隨機路徑:長期快取;nosniff 與內容安全政策由 /* 提供(不重複,否則 Cloudflare 會把同名標頭合併成兩份)。
// - 產生的檔案不進 Git;CI 在建置前端之前由 gen-media 產生;驗證階段的離線檢查涵蓋圖片。
// - 建置會把 web/public/media 複製到輸出(Worker 靜態資產),而且 /api/* 之外的路徑由資產層提供。
import { describe, it, expect } from "vitest";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parse } from "yaml";

const ROOT = path.resolve(__dirname, "../..");
const headers = readFileSync(path.join(ROOT, "web/public/_headers"), "utf8");
/** 把 _headers 切成 { 路徑規則: [標頭行...] }。 */
function blocks(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}; let cur = "";
  for (const raw of text.split("\n")) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) { cur = raw.trim(); out[cur] = []; } else out[cur].push(raw.trim());
  }
  return out;
}
const B = blocks(headers);
const wf = parse(readFileSync(path.join(ROOT, ".github/workflows/deploy.yml"), "utf8"));
const staging = (wf.jobs["deploy-staging"].steps as any[]);
const idx = (re: RegExp) => staging.findIndex((s) => re.test(String(s.run ?? "")));

describe("_headers 的 /media/*", () => {
  it("有 /media/* 規則:長期且不可變的快取(路徑是隨機的、內容不會變)", () => {
    expect(B["/media/*"], "缺少 /media/* 規則").toBeTruthy();
    expect(B["/media/*"].join("\n")).toMatch(/Cache-Control:\s*public,\s*max-age=31536000,\s*immutable/i);
  });
  it("不重複 X-Content-Type-Options(由 /* 提供;同名標頭會被合併成兩份)", () => {
    expect(B["/*"].join("\n")).toMatch(/X-Content-Type-Options:\s*nosniff/i);
    expect(B["/media/*"].join("\n")).not.toMatch(/X-Content-Type-Options/i);
  });
  it("內容安全政策:img-src 只有本站('self'),不允許 data: 或外部來源", () => {
    const csp = B["/*"].find((l) => /^Content-Security-Policy:/i.test(l))!;
    const img = /img-src ([^;]+)/.exec(csp)![1].trim();
    expect(img).toBe("'self'");
  });
  it("其他規則的標頭不會把 /media/* 的快取蓋掉(只有 /media/* 設 Cache-Control 為 immutable)", () => {
    for (const [rule, lines] of Object.entries(B)) {
      if (rule === "/media/*") continue;
      expect(lines.join("\n"), rule).not.toMatch(/immutable/i);
    }
  });
});

describe("產生的檔案與流程", () => {
  it(".gitignore 排除 web/public/media/(產生的檔案不進 Git)", () => {
    expect(readFileSync(path.join(ROOT, ".gitignore"), "utf8")).toMatch(/^\/?web\/public\/media\/?$/m);
  });
  it("部署流程:匯入題庫(含圖片上傳)→ 產生圖片資產 → 建置前端與部署;gen-media 用同一組金鑰與 REST_URL", () => {
    const imp = idx(/scripts\/content\/import\.mjs/), gen = idx(/scripts\/content\/gen-media\.mjs/), build = idx(/build:web/);
    expect(imp, "沒有匯入步驟").toBeGreaterThan(-1);
    expect(gen, "沒有 gen-media 步驟").toBeGreaterThan(imp);
    expect(build).toBeGreaterThan(gen);
    expect(String(staging[gen].run)).toMatch(/REST_URL="https:\/\/\$\{SUPABASE_PROJECT_REF\}\.supabase\.co\/rest\/v1"/);
    expect(wf.jobs["deploy-staging"].env.CI_IMPORT_KEY).toBeTruthy();
  });
  it("驗證階段(verify)的離線檢查涵蓋圖片(import --check),且 sharp 在 devDependencies(CI 的 npm ci 會安裝)", () => {
    const verify = (wf.jobs.verify.steps as any[]).map((s) => String(s.run ?? "")).join("\n");
    expect(verify).toMatch(/import\.mjs --check/);
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect((pkg.devDependencies ?? {}).sharp).toBeTruthy();
  });
  it("前端建置會把 web/public/media 的檔案複製到輸出,_headers 也在輸出裡", () => {
    const dirName = "t" + "0123456789abcdef".repeat(2).slice(0, 8);
    const pub = path.join(ROOT, "web/public/media");
    const file = path.join(pub, `${"e".repeat(32)}.png`);
    const existed = existsSync(pub);
    const out = mkdtempSync(path.join(tmpdir(), "dist-"));
    mkdirSync(pub, { recursive: true });
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    try {
      const r = spawnSync("npm", ["run", "build:web", "--", "--outDir", out, "--emptyOutDir"], { cwd: ROOT, encoding: "utf8" });
      expect(r.status, r.stderr + r.stdout).toBe(0);
      expect(existsSync(path.join(out, "media", path.basename(file)))).toBe(true);
      expect(existsSync(path.join(out, "_headers"))).toBe(true);
    } finally {
      rmSync(file, { force: true });
      if (!existed) rmSync(pub, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
      void dirName;
    }
  }, 120000);
});
