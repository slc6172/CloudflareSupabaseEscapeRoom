// 第 20 張(S1):工作階段壽命(閒置 12 小時滑動、絕對 7 天,皆為設定)與登出。
// AC-SESS-08、AC-SESS-10(含 AC-SESS-11 對登出端點的套用)。
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { createHash } from "node:crypto";
import { post, sql, rpc } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const CREATE = { themeId: "demo-castle", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" };
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (token: string) => ({ cookie: `__Host-session=${token}` });
const INVALID = { ok: false, error: { code: "INVALID_TOKEN" } };
const clearRates = () => sql("update players set last_answer_at = null, last_chat_at = null");

let room: string;
let alice: string;
let bob: string;

beforeAll(() => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); });
beforeEach(async () => {
  expect(sql("truncate rooms cascade").status).toBe(0);
  const c = await post("/api/v1/rooms", CREATE);
  expect(c.status).toBe(200);
  alice = cookieOf(c);
  room = (await c.json()).data.roomCode;
  const j = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Bob", pin: "73917391" });
  expect(j.status, await j.clone().text()).toBe(200);
  bob = cookieOf(j);
});
afterEach(() => {
  sql("update app_config set value = '12'::jsonb where name = 'session_idle_hours'");
  sql("update app_config set value = '7'::jsonb where name = 'session_absolute_days'");
});

/** 把 Alice 的工作階段時間往回調(模擬時間經過)。 */
const age = (col: "created_at" | "last_seen_at", interval: string) =>
  expect(sql(`update sessions set ${col} = now() - interval '${interval}' where player_id = (select player_id from players where room_code = '${room}' and nickname_key = 'alice')`).status).toBe(0);
const lastSeenAgeSeconds = () =>
  Number(sql(`select extract(epoch from now() - last_seen_at)::int from sessions s join players p using (player_id) where p.room_code = '${room}' and p.nickname_key = 'alice'`).out);

/** 每一個需要 session 的入口。 */
const entrances: Array<[string, (t: string) => Promise<Response>]> = [
  ["resume", (t) => post("/api/v1/session/resume", {}, as(t))],
  ["sync", (t) => post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(t))],
  ["chat", (t) => { clearRates(); return post("/api/v1/chat", { roomCode: room, content: "你好" }, as(t)); }],
  ["answer", (t) => { clearRates(); return post("/api/v1/answer", { roomCode: room, progress: 1, answer: "x" }, as(t)); }],
  ["review", (t) => post("/api/v1/stage-review", { roomCode: room, stage: 1 }, as(t))],
];

describe("閒置過期(AC-SESS-08)", () => {
  for (const [name, call] of entrances) {
    it(`閒置超過 12 小時 → ${name} 回 INVALID_TOKEN,不洩漏任何房間資料`, async () => {
      age("last_seen_at", "12 hours 1 minute");
      const res = await call(alice);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(INVALID);
    });
  }

  it("閒置 11 小時 59 分(邊界內)→ 仍有效", async () => {
    age("last_seen_at", "11 hours 59 minutes");
    for (const [name, call] of entrances.filter(([n]) => n === "resume" || n === "sync")) {
      expect((await call(alice)).status, name).toBe(200);
    }
  });

  it("過期的工作階段不影響同房間其他玩家", async () => {
    age("last_seen_at", "13 hours");
    expect((await entrances[0][1](alice)).status).toBe(401);
    expect((await entrances[0][1](bob)).status).toBe(200);
  });

  it("過期的 session 被拒時記錄 INVALID_TOKEN 安全事件,不含 session 原值", async () => {
    sql("truncate security_events");
    age("last_seen_at", "13 hours");
    await entrances[1][1](alice);
    for (let i = 0; i < 20 && sql("select count(*) from security_events where event_type = 'INVALID_TOKEN'").out === "0"; i++) await new Promise((r) => setTimeout(r, 50));
    expect(sql("select count(*) from security_events where event_type = 'INVALID_TOKEN'").out).toBe("1");
    expect(sql("select room_code || '|' || coalesce(nickname_key, 'NULL') from security_events").out).toBe(`${room}|NULL`);
    expect(sql("select string_agg(security_events::text, '') from security_events").out).not.toContain(alice);
  });
});

describe("絕對上限(AC-SESS-08)", () => {
  for (const [name, call] of entrances) {
    it(`自建立起超過 7 天(即使剛剛還有活動)→ ${name} 回 INVALID_TOKEN`, async () => {
      age("created_at", "7 days 1 minute");
      const res = await call(alice);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(INVALID);
    });
  }

  it("建立 6 天 23 小時 59 分(邊界內)→ 仍有效", async () => {
    age("created_at", "6 days 23 hours 59 minutes");
    expect((await entrances[0][1](alice)).status).toBe(200);
  });
});

describe("滑動:活動延長閒置期,但不超過絕對上限", () => {
  it("閒置 11 小時後有活動 → 閒置計時重新開始", async () => {
    age("last_seen_at", "11 hours");
    expect((await entrances[1][1](alice)).status).toBe(200);
    expect(lastSeenAgeSeconds()).toBeLessThan(60);
  });

  it("每一種入口的活動都會延長閒置期(resume、sync、chat、answer、review)", async () => {
    // 先解開第 1 關,review 才有東西可以回顧
    for (const [name, call] of entrances) {
      if (name === "review") continue;
      age("last_seen_at", "11 hours");
      const res = await call(alice);
      expect([200, 400].includes(res.status), `${name}: ${res.status}`).toBe(true); // answer 答錯也算活動
      expect(lastSeenAgeSeconds(), name).toBeLessThan(60);
    }
  });

  it("被拒絕的請求(格式錯誤的 JSON schema)不延長閒置期", async () => {
    age("last_seen_at", "11 hours");
    const res = await post("/api/v1/sync", { roomCode: room, afterSeq: 0, extra: 1 }, as(alice));
    expect(res.status).toBe(400);
    expect(lastSeenAgeSeconds()).toBeGreaterThan(11 * 3600 - 60);
  });

  it("活動不會延長絕對上限:持續活動的工作階段,建立滿 7 天一樣失效", async () => {
    age("created_at", "6 days 23 hours");
    age("last_seen_at", "2 hours");
    expect((await entrances[1][1](alice)).status).toBe(200); // 活動 → last_seen 更新
    // 活動只動 last_seen_at,不動 created_at
    expect(Number(sql(`select extract(epoch from now() - s.created_at)::bigint from sessions s join players p using (player_id) where p.room_code = '${room}' and p.nickname_key = 'alice'`).out)).toBeGreaterThan(6 * 86400 + 22 * 3600);
    age("created_at", "7 days 1 minute"); // 時間繼續前進
    expect((await entrances[1][1](alice)).status).toBe(401);
  });

  it("過期的 session 沒有被活動復活(死了就是死了)", async () => {
    age("last_seen_at", "13 hours");
    expect((await entrances[1][1](alice)).status).toBe(401);
    expect((await entrances[1][1](alice)).status).toBe(401);
    expect(lastSeenAgeSeconds()).toBeGreaterThan(12 * 3600);
  });
});

describe("資料庫是第二道關:繞過 Worker 直接呼叫,過期的 session 也被拒", () => {
  const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
  const calls = (h: string): Array<[string, Record<string, unknown>]> => [
    ["sync_room", { p_session_hash: h, p_room_code: room, p_after_seq: 0 }],
    ["post_chat", { p_session_hash: h, p_room_code: room, p_content: "hi" }],
    ["submit_answer", { p_session_hash: h, p_room_code: room, p_progress: 1, p_answer: "x" }],
    ["get_stage_review", { p_session_hash: h, p_room_code: room, p_stage: 1 }],
  ];
  for (const [col, interval] of [["last_seen_at", "13 hours"], ["created_at", "8 days"]] as const) {
    for (const [name] of calls("0".repeat(64))) {
      it(`${col} 超過期限 → ${name} 回 INVALID_TOKEN`, async () => {
        clearRates();
        age(col, interval);
        const [, body] = calls(hashOf(alice)).find(([n]) => n === name)!;
        const r = await rpc(name, body);
        expect(r.status).toBe(400);
        expect(r.text).toContain("app_error:INVALID_TOKEN");
      });
    }
  }
  it("對照:有效的 session 直接呼叫 sync_room 成功", async () => {
    const r = await rpc("sync_room", calls(hashOf(alice))[0][1]);
    expect(r.status, r.text).toBe(200);
  });
});

describe("壽命是設定(session_idle_hours、session_absolute_days)", () => {
  it("閒置改成 1 小時:閒置 90 分鐘過期、50 分鐘仍有效", async () => {
    expect(sql("update app_config set value = '1'::jsonb where name = 'session_idle_hours'").status).toBe(0);
    age("last_seen_at", "50 minutes");
    expect((await entrances[1][1](alice)).status).toBe(200);
    age("last_seen_at", "90 minutes");
    expect((await entrances[1][1](alice)).status).toBe(401);
  });

  it("閒置改成 72 小時(上限):閒置 24 小時仍有效", async () => {
    expect(sql("update app_config set value = '72'::jsonb where name = 'session_idle_hours'").status).toBe(0);
    age("last_seen_at", "24 hours");
    expect((await entrances[1][1](alice)).status).toBe(200);
  });

  it("絕對上限改成 1 天:建立 25 小時過期、23 小時仍有效", async () => {
    expect(sql("update app_config set value = '1'::jsonb where name = 'session_absolute_days'").status).toBe(0);
    age("created_at", "23 hours");
    expect((await entrances[1][1](alice)).status).toBe(200);
    age("created_at", "25 hours");
    expect((await entrances[1][1](alice)).status).toBe(401);
  });
});

describe("過期後重新登入", () => {
  it("過期的玩家用暱稱與 PIN 重新登入 → 新的有效工作階段;舊 cookie 仍無效;聊天紀錄還在", async () => {
    clearRates();
    expect((await post("/api/v1/chat", { roomCode: room, content: "過期前的訊息" }, as(alice))).status).toBe(200);
    age("last_seen_at", "13 hours");
    expect((await entrances[1][1](alice)).status).toBe(401);
    const re = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Alice", pin: "004200" });
    expect(re.status, await re.clone().text()).toBe(200);
    const fresh = cookieOf(re);
    expect(fresh).not.toBe(alice);
    const sync = await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(fresh));
    expect(sync.status).toBe(200);
    expect(JSON.stringify(await sync.json())).toContain("過期前的訊息");
    expect((await entrances[1][1](alice)).status).toBe(401);
  });
});

describe("登出(AC-SESS-10)", () => {
  const logout = (token: string | null, over: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) =>
    post("/api/v1/session/logout", over, { ...(token ? as(token) : {}), ...headers });
  const sessions = (nick: string) =>
    sql(`select count(*) from sessions s join players p using (player_id) where p.room_code = '${room}' and p.nickname_key = '${nick}'`).out;

  it("登出 → 200;清除 cookie(同名、Path=/、HttpOnly、Secure、SameSite=Strict、立即到期);伺服端 session 被刪除", async () => {
    const res = await logout(alice);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, data: { loggedOut: true } });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-session=;/);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toMatch(/Max-Age=0/i);
    expect(cookie).not.toContain("Domain");
    expect(cookie).not.toContain(alice);
    expect(text).not.toContain(alice);
    expect(sessions("alice")).toBe("0");
  });

  for (const [name, call] of entrances) {
    it(`登出後用舊 cookie 呼叫 ${name} → INVALID_TOKEN`, async () => {
      expect((await logout(alice)).status).toBe(200);
      const res = await call(alice);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(INVALID);
    });
  }

  it("登出後再登出 → INVALID_TOKEN;沒有 cookie 登出 → INVALID_TOKEN", async () => {
    expect((await logout(alice)).status).toBe(200);
    expect(await (await logout(alice)).json()).toEqual(INVALID);
    expect(await (await logout(null)).json()).toEqual(INVALID);
  });

  it("只登出自己:同房間其他玩家的工作階段、房間與玩家資料不受影響", async () => {
    expect((await logout(alice)).status).toBe(200);
    expect((await entrances[0][1](bob)).status).toBe(200);
    expect(sql(`select count(*) from rooms where room_code = '${room}'`).out).toBe("1");
    expect(sql(`select count(*) from players where room_code = '${room}'`).out).toBe("2");
  });

  it("登出不是註銷:同暱稱與 PIN 仍可重新登入並看到先前的聊天紀錄", async () => {
    clearRates();
    expect((await post("/api/v1/chat", { roomCode: room, content: "登出前的訊息" }, as(alice))).status).toBe(200);
    expect((await logout(alice)).status).toBe(200);
    const re = await post("/api/v1/rooms/join", { roomCode: room, nickname: "Alice", pin: "004200" });
    expect(re.status, await re.clone().text()).toBe(200);
    const sync = await post("/api/v1/sync", { roomCode: room, afterSeq: 0 }, as(cookieOf(re)));
    expect(JSON.stringify(await sync.json())).toContain("登出前的訊息");
  });

  it("別人的登出只影響自己:Carol(另一個房間)登出,Alice 的工作階段不受影響;登出請求不接受 roomCode", async () => {
    const other = await post("/api/v1/rooms", { ...CREATE, nickname: "Carol" });
    const carol = cookieOf(other);
    expect((await logout(carol, { roomCode: room })).status).toBe(400); // 身分只來自 cookie,不接受本文欄位
    expect(sessions("alice")).toBe("1");
    expect((await logout(carol)).status).toBe(200);
    expect(sessions("alice")).toBe("1");
    expect((await entrances[0][1](alice)).status).toBe(200);
  });

  it("過期的 session 登出 → INVALID_TOKEN", async () => {
    age("last_seen_at", "13 hours");
    expect(await (await logout(alice)).json()).toEqual(INVALID);
  });

  describe("防跨站請求(AC-SESS-11):被拒絕且不產生副作用", () => {
    const cases: Array<[string, Record<string, string | null>]> = [
      ["缺少自訂標頭", { "x-escape-room-client": null }],
      ["Origin 不符", { origin: "https://evil.example" }],
      ["Sec-Fetch-Site 為跨站", { "sec-fetch-site": "cross-site" }],
      ["Content-Type 不是 JSON", { "content-type": "text/plain" }],
    ];
    for (const [name, headers] of cases) {
      it(`${name} → 400 INVALID_INPUT,session 仍然有效`, async () => {
        const res = await logout(alice, {}, headers);
        expect(res.status).toBe(400);
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(sessions("alice")).toBe("1");
        expect((await entrances[0][1](alice)).status).toBe(200);
      });
    }
    it("多餘欄位 → INVALID_INPUT,session 仍然有效", async () => {
      expect((await logout(alice, { all: true })).status).toBe(400);
      expect(sessions("alice")).toBe("1");
    });
    it("GET → 405,session 仍然有效", async () => {
      const res = await fetch(`${process.env.S1_BASE_URL}/api/v1/session/logout`, { headers: as(alice) });
      expect(res.status).toBe(405);
      expect(sessions("alice")).toBe("1");
    });
  });
});
