// 第 19 張(階段 2):媒體表與匯入的資料庫層。S1。
// - import_content 接受每題的 media(CI 重新編碼後的中繼資料與隨機路徑),資料庫再檢查一次(第二道關)。
// - 版本雜湊含媒體:同樣內容重匯入不產生新版本;只改 alt 產生新版本且重用同一個檔案(不重複上傳、不重複發佈)。
// - 沒有附圖的題目,版本雜湊與第 18 張以前完全相同(不會因為這張票讓所有既有題目長出新版本)。
// - 待上傳清單與完成標記;媒體表不對外開放;列所有發佈路徑供產生靜態資產。
import { describe, it, expect, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { rpc, sql, restUrl, serviceJwt } from "../support/stack";
import { resetContent } from "../s2/helpers";

const hex = (n: number) => randomBytes(n / 2).toString("hex");
const item = (over: Record<string, unknown> = {}) => ({
  kind: "image", source_sha256: hex(64), sha256: hex(64), mime: "image/png", bytes: 1234, width: 40, height: 30, alt: "一張圖",
  storage_path: `images/${hex(32)}.png`, publish_path: `/media/${hex(32)}.png`, ...over,
});
const pack = (puzzles: Array<Record<string, unknown>>, theme: Record<string, unknown> = {}) => ({
  theme: { id: "t1", name: "測試", description: "d", mode: "random", pick: 1, ...theme },
  puzzles,
});
const puz = (id: string, media?: unknown[]) => ({ id, question: `題目 ${id}`, answer: `ans-${id}`, ...(media ? { media } : {}) });
const imp = (packs: unknown[]) => rpc("import_content", { p_packs: packs });
const code = (r: { json: any }) => String(r.json?.message ?? "");
const q = (s: string) => sql(s).out;

beforeEach(() => { resetContent(); });

describe("匯入帶圖的題目", () => {
  it("建立媒體列:每個欄位都在、排序從 1、尚未上傳;版本與媒體在同一個交易", async () => {
    const a = item({ alt: "第一張" }), b = item({ alt: "第二張", mime: "image/jpeg", storage_path: `images/${hex(32)}.jpg`, publish_path: `/media/${hex(32)}.jpg` });
    const r = await imp([pack([puz("p1", [a, b])])]);
    expect(r.status, r.text).toBe(200);
    expect(r.json.media_created).toBe(2);
    const rows = q("select sort_order || '|' || kind || '|' || mime || '|' || bytes || '|' || width || '|' || height || '|' || alt_text || '|' || (uploaded_at is null) from puzzle_media order by sort_order").split("\n");
    expect(rows).toEqual(["1|image|image/png|1234|40|30|第一張|true", "2|image|image/jpeg|1234|40|30|第二張|true"]);
    expect(q(`select count(*) from puzzle_media where storage_path = '${a.storage_path}' and publish_path = '${a.publish_path}' and sha256 = '${a.sha256}' and source_sha256 = '${a.source_sha256}'`)).toBe("1");
  });
  it("重複匯入同一份內容:沒有新版本、沒有新媒體列、路徑不變(冪等)", async () => {
    const a = item();
    expect((await imp([pack([puz("p1", [a])])])).status).toBe(200);
    const before = q("select (select count(*) from puzzle_versions) || ',' || (select count(*) from puzzle_media) || ',' || (select string_agg(publish_path, ',') from puzzle_media)");
    const again = await imp([pack([puz("p1", [item({ source_sha256: a.source_sha256, sha256: a.sha256 })])])]); // CI 每次都會產生新的隨機路徑
    expect(again.status, again.text).toBe(200);
    expect(again.json.versions_created ?? 0).toBe(0);
    expect(again.json.puzzles_unchanged).toBe(1);
    expect(q("select (select count(*) from puzzle_versions) || ',' || (select count(*) from puzzle_media) || ',' || (select string_agg(publish_path, ',') from puzzle_media)")).toBe(before);
  });
  it("只改 alt:新版本,但重用同一個檔案(同樣的儲存與發佈路徑、已上傳狀態保留);舊版本的媒體列一字不動", async () => {
    const a = item({ alt: "舊說明" });
    await imp([pack([puz("p1", [a])])]);
    sql(`update puzzle_media set uploaded_at = now()`);
    const r = await imp([pack([puz("p1", [item({ source_sha256: a.source_sha256, alt: "新說明" })])])]);
    expect(r.status, r.text).toBe(200);
    expect(r.json.versions_created).toBe(1);
    expect(q("select count(*) from puzzle_versions")).toBe("2");
    const rows = q("select alt_text || '|' || storage_path || '|' || publish_path || '|' || sha256 || '|' || (uploaded_at is not null) from puzzle_media order by alt_text").split("\n");
    expect(rows.length).toBe(2);
    for (const row of rows) expect(row.endsWith(`|${a.storage_path}|${a.publish_path}|${a.sha256}|true`)).toBe(true);
    expect(rows.map((x) => x.split("|")[0]).sort()).toEqual(["新說明", "舊說明"]);
  });
  it("換了圖(來源雜湊不同):新版本與新的檔案路徑", async () => {
    const a = item();
    await imp([pack([puz("p1", [a])])]);
    const b = item();
    const r = await imp([pack([puz("p1", [b])])]);
    expect(r.json.versions_created).toBe(1);
    expect(q("select count(distinct publish_path) from puzzle_media")).toBe("2");
  });
  it("拿掉圖片:新版本,沒有媒體;改回舊內容時重用舊版本(舊版本的圖片回來)", async () => {
    const a = item();
    await imp([pack([puz("p1", [a])])]);
    const removed = await imp([pack([puz("p1")])]);
    expect(removed.json.versions_created).toBe(1);
    const back = await imp([pack([puz("p1", [item({ source_sha256: a.source_sha256, sha256: a.sha256 })])])]);
    expect(back.json.puzzles_reverted).toBe(1);
    expect(q("select count(*) from puzzle_versions")).toBe("2");
  });
  it("沒有附圖的題目:版本雜湊與第 18 張以前完全相同", async () => {
    expect((await imp([pack([puz("p1")])])).status).toBe(200);
    expect(q("select content_hash = encode(sha256(convert_to(jsonb_build_object('question', question, 'answer', answer, 'serial', serial)::text, 'utf8')), 'hex') from puzzle_versions")).toBe("t");
  });
  it("帶圖的版本雜湊含媒體(來源雜湊與 alt 與排序),所以兩題內容相同、圖不同時是不同版本", async () => {
    await imp([pack([puz("p1", [item()]), puz("p2", [item()])])]);
    expect(q("select count(distinct content_hash) from puzzle_versions")).toBe("2");
  });
});

describe("資料庫的第二道檢查(整個匯入回滾)", () => {
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["kind 是 audio(尚未開放)", { kind: "audio" }, /kind/],
    ["mime 不在允許清單(svg)", { mime: "image/svg+xml", storage_path: `images/${hex(32)}.svg`, publish_path: `/media/${hex(32)}.svg` }, /mime/],
    ["位元組數超過 media_max_bytes_image", { bytes: 204801 }, /bytes|大小/],
    ["位元組數是 0", { bytes: 0 }, /bytes/],
    ["長邊超過 media_max_dimension_image", { width: 1601 }, /width|height|dimension|尺寸/],
    ["寬或高不是正整數", { height: 0 }, /width|height/],
    ["缺少 alt", { alt: undefined }, /alt/],
    ["alt 是空白", { alt: "   " }, /alt/],
    ["alt 超過 200 字", { alt: "字".repeat(201) }, /alt/],
    ["sha256 格式不對", { sha256: "xyz" }, /sha256/],
    ["來源雜湊格式不對", { source_sha256: "ABC" }, /source_sha256/],
    ["儲存路徑含上層目錄", { storage_path: "images/../secret.png" }, /storage_path/],
    ["儲存路徑不是隨機 128 位元", { storage_path: "images/cat.png" }, /storage_path/],
    ["發佈路徑不在 /media/ 底下", { publish_path: `/api/${hex(32)}.png` }, /publish_path/],
    ["發佈路徑的副檔名與 mime 不符", { publish_path: `/media/${hex(32)}.webp` }, /publish_path|mime/],
    ["多餘的欄位", { sneaky: 1 }, /sneaky|unknown/],
  ];
  for (const [name, over, re] of bad) {
    it(`${name} → content_invalid,不寫入任何資料`, async () => {
      const r = await imp([pack([puz("p1", [item(over)])])]);
      expect(r.status).toBe(400);
      expect(code(r)).toContain("content_invalid");
      expect(code(r)).toMatch(re);
      expect(q("select (select count(*) from puzzle_versions) || ',' || (select count(*) from puzzle_media) || ',' || (select count(*) from puzzles)")).toBe("0,0,0");
    });
  }
  it("media 不是陣列、超過 4 張、同一題排序重複(同一檔案兩次)→ content_invalid", async () => {
    expect(code(await imp([pack([puz("p1", { not: "array" } as any)])]))).toMatch(/media/);
    const five = Array.from({ length: 5 }, () => item());
    expect(code(await imp([pack([puz("p1", five)])]))).toMatch(/media|4/);
    const dup = item();
    expect(code(await imp([pack([puz("p1", [dup, dup])])]))).toMatch(/media|duplicate/);
    expect(q("select count(*) from puzzle_media")).toBe("0");
  });
  it("即使設定的 kind 白名單加了 audio,資料庫仍只接受 image(音訊與影片尚未實作,不能只靠設定打開)", async () => {
    expect(sql(`update app_config set value = '["image","audio"]'::jsonb where name = 'media_allowed_kinds'`).status).toBe(0);
    try {
      const r = await imp([pack([puz("p1", [item({ kind: "audio" })])])]);
      expect(code(r)).toContain("content_invalid");
      expect(code(r)).toMatch(/kind/);
      expect(q("select count(*) from puzzle_media")).toBe("0");
    } finally { sql(`update app_config set value = '["image"]'::jsonb where name = 'media_allowed_kinds'`); }
  });
  it("設定放寬後可以接受(讀自設定值):允許長邊 2000", async () => {
    expect(sql("update app_config set value = '2000'::jsonb, max_value = 4096 where name = 'media_max_dimension_image'").status).toBe(0);
    try { expect((await imp([pack([puz("p1", [item({ width: 2000 })])])])).status).toBe(200); }
    finally { sql("update app_config set value = '1600'::jsonb where name = 'media_max_dimension_image'"); }
  });
});

describe("待上傳、完成標記與發佈清單", () => {
  it("list_pending_media 回傳尚未上傳的物件(同一個儲存路徑只列一次);mark_media_uploaded 後不再列出", async () => {
    const a = item(), b = item();
    await imp([pack([puz("p1", [a]), puz("p2", [b])], { pick: 2 })]);
    await imp([pack([puz("p1", [item({ source_sha256: a.source_sha256, alt: "改了 alt" })]), puz("p2", [b])], { pick: 2 })]); // 重用同一個檔案
    const pending = (await rpc("list_pending_media")).json as any[];
    expect(pending.map((x) => x.storage_path).sort()).toEqual([a.storage_path, b.storage_path].sort());
    expect(pending[0]).toMatchObject({ mime: expect.any(String), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: expect.any(Number) });
    const done = await rpc("mark_media_uploaded", { p_storage_paths: [a.storage_path] });
    expect(done.status, done.text).toBe(200);
    expect(q(`select count(*) from puzzle_media where storage_path = '${a.storage_path}' and uploaded_at is not null`)).toBe("2"); // 兩個版本的列一起標記
    expect(((await rpc("list_pending_media")).json as any[]).map((x) => x.storage_path)).toEqual([b.storage_path]);
  });
  it("mark_media_uploaded 拒絕格式不對的路徑", async () => {
    const r = await rpc("mark_media_uploaded", { p_storage_paths: ["../x"] });
    expect(r.status).toBe(400);
  });
  it("list_media_assets:每個發佈路徑一列(含已被新版本取代的舊圖,進行中的房間還要用)", async () => {
    const a = item(), b = item();
    await imp([pack([puz("p1", [a])])]);
    await imp([pack([puz("p1", [b])])]);
    const rows = (await rpc("list_media_assets")).json as any[];
    expect(rows.map((x) => x.publish_path).sort()).toEqual([a.publish_path, b.publish_path].sort());
    expect(rows[0]).toMatchObject({ storage_path: expect.any(String), sha256: expect.any(String), mime: expect.any(String), bytes: expect.any(Number) });
  });
});

describe("存取與不可變", () => {
  it("媒體表對外全拒絕(連 service_role 都不能直接讀),RPC 只授權給 service_role", async () => {
    await imp([pack([puz("p1", [item()])])]);
    const direct = await fetch(`${restUrl()}/puzzle_media?select=*`, { headers: { apikey: serviceJwt(), authorization: `Bearer ${serviceJwt()}` } });
    expect(direct.status).toBeGreaterThanOrEqual(400);
    expect(sql("select relrowsecurity from pg_class where relname = 'puzzle_media'").out).toBe("t");
    expect(sql("select count(*) from information_schema.role_table_grants where table_name = 'puzzle_media' and grantee in ('anon','authenticated','service_role','public')").out).toBe("0");
    for (const fn of ["list_pending_media", "mark_media_uploaded", "list_media_assets"]) {
      expect(sql(`select has_function_privilege('anon', '${fn}'::regproc, 'execute') or has_function_privilege('authenticated', '${fn}'::regproc, 'execute')`).out, fn).toBe("f");
      expect(sql(`select has_function_privilege('service_role', '${fn}'::regproc, 'execute')`).out, fn).toBe("t");
    }
  });
  it("已建立的媒體列不可修改或刪除(只有 uploaded_at 可以從空值設為時間)", async () => {
    await imp([pack([puz("p1", [item()])])]);
    expect(sql("update puzzle_media set alt_text = '偷改'").status).not.toBe(0);
    expect(sql("update puzzle_media set publish_path = '/media/" + hex(32) + ".png'").status).not.toBe(0);
    expect(sql("delete from puzzle_media").status).not.toBe(0);
    expect(sql("update puzzle_media set uploaded_at = now()").status).toBe(0);
    expect(sql("update puzzle_media set uploaded_at = null").status).not.toBe(0);
  });
  it("media_delivery 預設是 assets(靜態資產);storage 是預留值,不是預設", () => {
    expect(q("select value #>> '{}' from app_config where name = 'media_delivery'")).toBe("assets");
    expect(q("select allowed::text from config_envelope where name = 'media_delivery'")).toBe('["assets", "storage"]');
  });
  it("Storage 的 bucket:私有、只允許三種 mime、有大小上限(bucket 層)", () => {
    expect(q("select id || '|' || public || '|' || file_size_limit || '|' || array_to_string(allowed_mime_types, ',') from storage.buckets where id = 'puzzle-media'")).toBe("puzzle-media|false|2097152|image/png,image/jpeg,image/webp");
  });
});
