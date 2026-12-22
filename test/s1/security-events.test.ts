// AC-SEC-01、AC-SEC-02、AC-SESS-05(S1):安全事件記錄基礎。
import { describe, it, expect, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { baseUrl, post, rpc, sql, restUrl, serviceJwt, stopRest, startRest, startExtraWorker, workerLog } from "../support/stack";
import { SECURITY_EVENT_TYPES } from "../../shared/security-events";

const ROOT = path.resolve(__dirname, "../..");
beforeEach(() => { expect(sql("truncate security_events").status).toBe(0); });

const record = (over: Record<string, unknown> = {}) =>
  rpc("record_security_event", { p_event_type: "LOGIN_FAILED", p_room_code: null, p_nickname_key: null, p_ip_hash: null, ...over });
/** 讀回所有事件,每列 = 類型|房間代碼|暱稱鍵|IP 雜湊(null 以 ~ 表示)。 */
const rows = () => {
  const r = sql("select event_type || '|' || coalesce(room_code,'~') || '|' || coalesce(nickname_key,'~') || '|' || coalesce(ip_hash,'~') from security_events order by id");
  return r.out === "" ? [] : r.out.split("\n");
};
async function untilRows(n: number, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (rows().length >= n) return rows(); await new Promise((r) => setTimeout(r, 100)); }
  return rows();
}

describe("寫入 RPC:欄位白名單與清理(AC-SEC-01、AC-SEC-02)", () => {
  it("規格列出的每一種事件類型都能寫入;未知類型被拒絕且不寫入", async () => {
    for (const t of SECURITY_EVENT_TYPES) expect((await record({ p_event_type: t })).status, t).toBe(200);
    expect(rows().length).toBe(SECURITY_EVENT_TYPES.length);
    const bad = await record({ p_event_type: "TOTALLY_MADE_UP" });
    expect(bad.status).toBe(400);
    expect(rows().length).toBe(SECURITY_EVENT_TYPES.length);
  });

  it("資料表只有白名單欄位:類型、房間代碼、暱稱鍵、IP 雜湊、時間(加上自動編號)", () => {
    const cols = sql("select string_agg(column_name, ',' order by column_name) from information_schema.columns where table_schema='public' and table_name='security_events'").out;
    expect(cols).toBe("created_at,event_type,id,ip_hash,nickname_key,room_code");
  });

  it("時間由資料庫決定(沒有任何參數可以帶入時間)", async () => {
    await record({ p_event_type: "INVALID_TOKEN" });
    expect(Number(sql("select count(*) from security_events where created_at > now() - interval '10 seconds'").out)).toBe(1);
    const res = await rpc("record_security_event", { p_event_type: "INVALID_TOKEN", p_room_code: null, p_nickname_key: null, p_ip_hash: null, p_created_at: "2000-01-01" });
    expect(res.status).toBe(404); // 函式簽章不接受額外參數
  });

  describe("房間代碼:不合理的值一律被替換(session 或雜訊無法混進紀錄)", () => {
    it("合法代碼原樣保存,小寫會轉大寫", async () => {
      await record({ p_room_code: "ABCD2345" });
      await record({ p_room_code: "abcd2345" });
      await record({ p_room_code: "ABCDEFGH2345" }); // 12 碼
      expect(rows().map((r) => r.split("|")[1])).toEqual(["ABCD2345", "ABCD2345", "ABCDEFGH2345"]);
    });
    const unreasonable = [
      "a3f9c2e1b7d84c0f9a1b2c3d4e5f6071", "SESSION-TOKEN-xyz", "ABC", "O0O0I1I1", "ABCD2345\nINJECTED",
      "<script>alert(1)</script>", "ABCD 2345", "ABCDEFGH23456", "9".repeat(5000), "ＡＢＣＤ２３４５",
    ];
    for (const bad of unreasonable) {
      it(`${JSON.stringify(bad.slice(0, 24))} → 被替換成 (invalid),原值不會出現在任何欄位`, async () => {
        await record({ p_room_code: bad });
        const [row] = rows();
        expect(row.split("|")[1]).toBe("(invalid)");
        expect(row).not.toContain(bad.slice(0, 12));
      });
    }
    it("沒有房間代碼(空值或空字串)→ NULL", async () => {
      await record({ p_room_code: null });
      await record({ p_room_code: "" });
      expect(rows().map((r) => r.split("|")[1])).toEqual(["~", "~"]);
    });
  });

  describe("暱稱鍵:去除換行與控制字元並截斷,無法偽造第二行日誌", () => {
    it("換行、歸位、定位字元、Unicode 行分隔符都被換成空白,結果只有一行", async () => {
      await record({ p_nickname_key: "alice\nFAKE LINE level=error\r\tU+2028\u2028end" });
      const key = sql("select nickname_key from security_events").out;
      expect(key).not.toMatch(/[\n\r\t\u2028\u2029]/);
      expect(key).toContain("alice");
      expect(sql("select count(*) from security_events").out).toBe("1");
    });
    it("過長的暱稱鍵被截斷到 64 字", async () => {
      await record({ p_nickname_key: "長".repeat(500) });
      expect(Number(sql("select length(nickname_key) from security_events").out)).toBe(64);
    });
    it("一般中文暱稱原樣保存;空白或空字串 → NULL", async () => {
      await record({ p_nickname_key: "小明" });
      await record({ p_nickname_key: "   " });
      await record({ p_nickname_key: "" });
      expect(rows().map((r) => r.split("|")[2])).toEqual(["小明", "~", "~"]);
    });
  });

  describe("IP 雜湊:只接受截斷的十六進位雜湊,原始 IP 絕不會被儲存", () => {
    it("16 位十六進位原樣保存;更長的被截斷到 16 位", async () => {
      await record({ p_ip_hash: "0123456789abcdef" });
      await record({ p_ip_hash: "0123456789abcdef0123456789abcdef" });
      expect(rows().map((r) => r.split("|")[3])).toEqual(["0123456789abcdef", "0123456789abcdef"]);
    });
    for (const rawIp of ["192.168.1.1", "203.0.113.9", "2001:db8::1", "::1", "not a hash", "ZZZZZZZZZZZZZZZZ", "0123456789abcde"]) {
      it(`${rawIp} 不是合法雜湊 → 儲存為 NULL`, async () => {
        await record({ p_ip_hash: rawIp });
        expect(rows()[0].split("|")[3]).toBe("~");
        expect(sql(`select count(*) from security_events where ip_hash like '%${rawIp.replace(/'/g, "")}%'`).out).toBe("0");
      });
    }
  });

  it("anon 與 authenticated 不能呼叫 RPC,也讀不到資料表", async () => {
    for (const jwt of [process.env.S1_ANON_JWT!]) {
      const call = await fetch(`${restUrl()}/rpc/record_security_event`, { method: "POST", headers: { "content-type": "application/json", apikey: jwt, authorization: `Bearer ${jwt}` }, body: JSON.stringify({ p_event_type: "LOGIN_FAILED", p_room_code: null, p_nickname_key: null, p_ip_hash: null }) });
      expect([401, 403]).toContain(call.status);
      const table = await fetch(`${restUrl()}/security_events`, { headers: { apikey: jwt, authorization: `Bearer ${jwt}` } });
      expect([401, 403, 404]).toContain(table.status);
    }
    for (const role of ["anon", "authenticated"]) expect(sql(`set role ${role}; select count(*) from security_events`).status, role).not.toBe(0);
    const direct = await fetch(`${restUrl()}/security_events`, { headers: { apikey: serviceJwt(), authorization: `Bearer ${serviceJwt()}` } });
    expect([401, 403, 404]).toContain(direct.status); // 連 service_role 都不能直接讀寫表
  });
});

describe("保留期由設定控制(預設 30 天)", () => {
  const seed = () => sql(`
    insert into security_events(event_type, created_at) values
      ('LOGIN_FAILED', now() - interval '31 days'), ('LOGIN_FAILED', now() - interval '29 days'),
      ('LOGIN_FAILED', now() - interval '8 days'),  ('LOGIN_FAILED', now() - interval '1 hour')`);
  const ages = () => sql("select count(*) from security_events").out;
  const setRetention = (days: number) => {
    const cfg = JSON.parse(readFileSync(path.join(ROOT, "config/limits.json"), "utf8"));
    cfg.limits.security_events_retention_days.value = days;
    const f = path.join(require("node:os").tmpdir(), `ret-${days}.json`);
    require("node:fs").writeFileSync(f, JSON.stringify(cfg));
    const r = spawnSync("node", [path.join(ROOT, "scripts/config/sync.mjs"), "--config", f], { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH!, REST_URL: restUrl(), CI_IMPORT_KEY: serviceJwt() } });
    expect(r.status, r.stderr).toBe(0);
  };
  const restore = () => {
    const r = spawnSync("node", [path.join(ROOT, "scripts/config/sync.mjs")], { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH!, REST_URL: restUrl(), CI_IMPORT_KEY: serviceJwt() } });
    expect(r.status, r.stderr).toBe(0);
  };

  it("預設 30 天:超過 30 天的被清除,29 天內的保留", async () => {
    expect(seed().status).toBe(0);
    const res = await rpc("purge_security_events");
    expect(res.status, res.text).toBe(200);
    expect(res.json).toBe(1);
    expect(ages()).toBe("3");
  });

  it("改設定為 7 天:8 天前的事件也被清除(不需要改程式碼)", async () => {
    setRetention(7);
    try {
      expect(seed().status).toBe(0);
      const res = await rpc("purge_security_events");
      expect(res.json).toBe(3);
      expect(ages()).toBe("1");
    } finally { restore(); }
  });

  it("重複執行沒有副作用", async () => {
    expect(seed().status).toBe(0);
    await rpc("purge_security_events");
    expect((await rpc("purge_security_events")).json).toBe(0);
  });

  it("只有 service_role 能執行", async () => {
    const res = await fetch(`${restUrl()}/rpc/purge_security_events`, { method: "POST", headers: { "content-type": "application/json", apikey: process.env.S1_ANON_JWT!, authorization: `Bearer ${process.env.S1_ANON_JWT}` }, body: "{}" });
    expect([401, 403, 404]).toContain(res.status);
  });
});

describe("Worker 端記錄(經由測試路由)", () => {
  const recordViaWorker = (body: Record<string, unknown>, headers: Record<string, string | null> = {}) => post("/api/v1/_test/record-event", body, headers);

  it("只帶入白名單欄位:額外欄位(session、PIN、聊天內容)一律不會進資料庫", async () => {
    const res = await recordViaWorker({
      type: "LOGIN_FAILED", roomCode: "ABCD2345", nicknameKey: "小明",
      session: "SESSION_SECRET_VALUE_123", pin: "PIN_0042_SECRET", message: "CHAT_BODY_SECRET", ip: "198.51.100.77",
    });
    expect(res.status).toBe(200);
    const got = await untilRows(1);
    expect(got.length).toBe(1);
    expect(got[0].startsWith("LOGIN_FAILED|ABCD2345|小明|")).toBe(true);
    const everything = sql("select row_to_json(e)::text from security_events e").out;
    for (const secret of ["SESSION_SECRET_VALUE_123", "PIN_0042_SECRET", "CHAT_BODY_SECRET", "198.51.100.77"]) expect(everything, secret).not.toContain(secret); // gitleaks:allow 刻意放的假字串(驗證不會被寫進資料庫),不是密鑰
  });

  it("IP 雜湊:同一個 IP 得到同一個值、不同 IP 不同;結果是 16 位十六進位,不含原始 IP,且不是單純的 SHA-256", async () => {
    const ip = "203.0.113.9";
    await recordViaWorker({ type: "LOGIN_FAILED" }, { "cf-connecting-ip": ip });
    await recordViaWorker({ type: "LOGIN_FAILED" }, { "cf-connecting-ip": ip });
    await recordViaWorker({ type: "LOGIN_FAILED" }, { "cf-connecting-ip": "203.0.113.10" });
    const got = await untilRows(3);
    const hashes = got.map((r) => r.split("|")[3]).sort();
    const same = got.filter((r) => r.split("|")[3] === hashes[0]).length;
    expect(new Set(hashes).size).toBe(2);
    expect(same === 2 || same === 1).toBe(true);
    for (const h of hashes) {
      expect(h).toMatch(/^[0-9a-f]{16}$/);
      expect(h).not.toContain("203");
      expect(h).not.toBe(createHash("sha256").update(ip).digest("hex").slice(0, 16));
      expect(h).not.toBe(createHash("sha256").update(`2026-11:${ip}`).digest("hex").slice(0, 16));
    }
  });

  it("每月輪換:同一個 IP 在不同月份的雜湊不同,同一個月內相同", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.9" };
    await recordViaWorker({ type: "LOGIN_FAILED" }, { ...ip, "x-test-now": "2026-11-03T00:00:00Z" });
    await recordViaWorker({ type: "LOGIN_FAILED" }, { ...ip, "x-test-now": "2026-11-28T23:59:59Z" });
    await recordViaWorker({ type: "LOGIN_FAILED" }, { ...ip, "x-test-now": "2026-12-01T00:00:00Z" });
    const [nov1, nov2, dec] = (await untilRows(3)).map((r) => r.split("|")[3]);
    expect(nov1).toBe(nov2);
    expect(dec).not.toBe(nov1);
  });

  it("房間額滿等事件也會記錄(IP 雜湊只能是 16 位十六進位或 NULL)", async () => {
    // 本機 wrangler 會自動補上 cf-connecting-ip,所以「完全沒有 IP」的情境只能用沒有主密鑰的 Worker 驗證(見下一個測試)。
    await recordViaWorker({ type: "ROOM_FULL", roomCode: "ABCD2345" });
    expect((await untilRows(1))[0]).toMatch(/^ROOM_FULL\|ABCD2345\|~\|([0-9a-f]{16}|~)$/);
  });

  it("沒有設定 IP_HASH_SECRET 的 Worker:IP 雜湊為 NULL,事件仍會記錄(不會把原始 IP 當成退路)", async () => {
    const w = await startExtraWorker(8805);
    try {
      const res = await fetch(`${w.url}/api/v1/_test/record-event`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-escape-room-client": "web", origin: w.url, "cf-connecting-ip": "198.51.100.5" },
        body: JSON.stringify({ type: "CAPACITY" }),
      });
      expect(res.status).toBe(200);
      const got = await untilRows(1);
      expect(got[0]).toBe("CAPACITY|~|~|~");
      expect(sql("select row_to_json(e)::text from security_events e").out).not.toContain("198.51.100.5");
    } finally { w.stop(); }
  });

  it("未知的事件類型是程式錯誤:請求得到 INTERNAL,不會寫入", async () => {
    const res = await recordViaWorker({ type: "NOT_A_TYPE" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INTERNAL" } });
    await new Promise((r) => setTimeout(r, 500));
    expect(rows().length).toBe(0);
  });
});

describe("無效 session 的入口(AC-SESS-05)", () => {
  const call = (body: unknown, cookie?: string) => post("/api/v1/_test/needs-session", body, cookie ? { cookie } : {});

  it("缺少 session → INVALID_TOKEN,並記錄一筆事件(暱稱鍵為空)", async () => {
    const res = await call({ roomCode: "ABCD2345" }, undefined);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_TOKEN" } });
    const got = await untilRows(1);
    expect(got.length).toBe(1);
    expect(got[0]).toMatch(/^INVALID_TOKEN\|ABCD2345\|~\|([0-9a-f]{16}|~)$/);
  });

  it("無效的 session → 同樣記錄;session 原值不出現在回應、資料庫或日誌", async () => {
    const secret = "SESSION_SECRET_VALUE_123";
    const res = await call({ roomCode: "ABCD2345" }, `__Host-session=${secret}`);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(secret);
    const got = await untilRows(1);
    expect(got.length).toBe(1);
    expect(sql("select row_to_json(e)::text from security_events e").out).not.toContain(secret);
    await new Promise((r) => setTimeout(r, 600));
    expect(readFileSync(workerLog(), "utf8")).not.toContain(secret);
  });

  it("請求沒有帶房間代碼 → 房間代碼為 NULL;帶了不合理的 → 被替換", async () => {
    await call({});
    await call({ roomCode: "SESSION-TOKEN-xyz" });
    const got = await untilRows(2);
    expect(got.map((r) => r.split("|")[1]).sort()).toEqual(["(invalid)", "~"].sort());
  });

  it("會記錄請求來源的 IP 雜湊,而不是 IP", async () => {
    const res = await post("/api/v1/_test/needs-session", { roomCode: "ABCD2345" }, { "cf-connecting-ip": "203.0.113.50" });
    expect(res.status).toBe(401);
    const got = await untilRows(1);
    expect(got[0].split("|")[3]).toMatch(/^[0-9a-f]{16}$/);
    expect(got[0]).not.toContain("203.0.113.50");
  });

  it("資料庫不可用時,請求仍回 INVALID_TOKEN(記錄是盡力而為,不影響回應)", async () => {
    stopRest();
    try {
      const res = await call({ roomCode: "ABCD2345" });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: { code: "INVALID_TOKEN" } });
    } finally { startRest(); }
  });

  it("被 CSRF 或格式檢查擋下的請求不會寫入安全事件(避免被灌爆)", async () => {
    await post("/api/v1/_test/needs-session", { roomCode: "ABCD2345" }, { origin: "https://evil.example" });
    await post("/api/v1/_test/needs-session", { roomCode: "ABCD2345", extra: 1 });
    await new Promise((r) => setTimeout(r, 800));
    expect(rows().length).toBe(0);
  });

  it("有效請求以外的業務錯誤不會誤記為 INVALID_TOKEN", async () => {
    await post("/api/v1/_test/fail", { code: "ROOM_FULL" });
    await new Promise((r) => setTimeout(r, 500));
    expect(rows().length).toBe(0);
  });
});
