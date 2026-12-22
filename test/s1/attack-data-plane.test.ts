// 第 25 張:攻擊者視角的資料面(AC-SEC-11、AC-SEC-15、AC-ANS-10 的資料庫端)。S1。
// 攻擊者手上有:網站公開的 publishable(anon)金鑰、自己的 Realtime JWT(role=authenticated、帶 room_id)。
// 目標:不經過 Worker,直接讀寫資料庫(PostgREST)、呼叫 RPC、讀別人房間的 Realtime 訊息、碰 Storage。
// 做法:從資料庫目錄列舉「所有」資料表、序列、函式(新增的物件不需要有人記得更新清單),
// 再真的以 anon 與偽造的 authenticated JWT 逐一打 HTTP。本機堆疊已重現 Supabase 的預設授權(scripts/test-stubs.sql),
// 所以「某個遷移忘了撤銷權限」在這裡會失敗,而不是上線才發現。
import { describe, it, expect, beforeAll } from "vitest";
import { createHmac } from "node:crypto";
import path from "node:path";
import { post, sql, restUrl, anonJwt, serviceJwt, rowCount } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const JWT_SECRET = "local-test-jwt-secret-at-least-32-characters-long"; // 與 test/support/global-setup.ts 相同
const b64 = (x: unknown) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
/** 以資料庫 JWT 密鑰簽出任意 claims 的 JWT:模擬「平台接受了攻擊者手上的 JWT」的最壞情況。 */
const forge = (claims: Record<string, unknown>) => {
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ iss: "local-test", exp: 4102444800, ...claims });
  return `${head}.${body}.${createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url")}`;
};

const q = (query: string) => { const r = sql(query); expect(r.status, r.err).toBe(0); return r.out; };
const list = (query: string) => q(query).split("\n").filter(Boolean);

async function rest(p: string, o: { jwt?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(o.jwt ? { apikey: o.jwt, authorization: `Bearer ${o.jwt}` } : {}), ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...o.headers };
  const res = await fetch(`${restUrl()}${p}`, { method: o.method ?? "GET", headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  return { status: res.status, text: await res.text() };
}

interface Room { code: string; roomId: string; token: string }
let A: Room, B: Room;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");

async function newRoom(nick: string): Promise<Room> {
  const c = await post("/api/v1/rooms", { themeId: "demo-castle", nickname: nick, pin: "004200", turnstileToken: "valid-token" });
  expect(c.status, await c.clone().text()).toBe(200);
  const token = cookieOf(c);
  const code = (await c.json()).data.roomCode as string;
  expect((await post("/api/v1/chat", { roomCode: code, content: `私密聊天-${nick}` }, { cookie: `__Host-session=${token}` })).status).toBe(200);
  const t = await post("/api/v1/realtime-token", {}, { cookie: `__Host-session=${token}` });
  const roomId = ((await t.json()).data.topic as string).replace("room:", "");
  return { code, roomId, token };
}

beforeAll(async () => {
  resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0);
  expect(sql("truncate rooms cascade").status).toBe(0);
  A = await newRoom("Alice"); B = await newRoom("Bob");
});

// ---- 從目錄列舉 ----
const TABLES = () => list("select schemaname || '.' || tablename from pg_tables where schemaname in ('public','realtime','storage','auth') order by 1");
const PUBLIC_TABLES = () => TABLES().filter((t) => t.startsWith("public."));
const FUNCTIONS = () => list("select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind in ('f','p') order by 1");
const FUNCTION_NAMES = () => list("select distinct p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind in ('f','p') order by 1");

describe("目錄掃描:anon 與 authenticated 對所有物件都沒有權限", () => {
  it("目錄真的列出了東西(防止清單悄悄變空而全部通過)", () => {
    expect(PUBLIC_TABLES().length).toBeGreaterThanOrEqual(12);
    expect(FUNCTION_NAMES().length).toBeGreaterThanOrEqual(30);
  });

  for (const role of ["anon", "authenticated"]) {
    it(`${role}:public 的每一個資料表都沒有任何權限(SELECT、INSERT、UPDATE、DELETE、TRUNCATE、REFERENCES、TRIGGER)`, () => {
      const bad = list(`select c.oid::regclass::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
          and (has_table_privilege('${role}', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or has_any_column_privilege('${role}', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
        order by 1`);
      expect(bad, `${role} 仍有權限的資料表`).toEqual([]);
    });

    it(`${role}:public 的每一個序列都沒有權限`, () => {
      const bad = list(`select schemaname || '.' || sequencename from pg_sequences
        where schemaname = 'public' and has_sequence_privilege('${role}', (quote_ident(schemaname) || '.' || quote_ident(sequencename))::regclass, 'USAGE,SELECT,UPDATE') order by 1`);
      expect(bad, `${role} 仍有權限的序列`).toEqual([]);
    });

    it(`${role}:public 的每一個函式都不能執行(包含透過 PUBLIC 的授權)`, () => {
      const bad = list(`select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prokind in ('f','p') and has_function_privilege('${role}', p.oid, 'EXECUTE') order by 1`);
      expect(bad, `${role} 仍可執行的函式`).toEqual([]);
    });
  }

  it("每一個 public 資料表都啟用了 RLS(第二道防線:即使有人誤授權,沒有政策就看不到任何列)", () => {
    const bad = list("select c.oid::regclass::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity order by 1");
    expect(bad, "沒有啟用 RLS 的資料表").toEqual([]);
  });

  it("public 的 RLS 資料表沒有任何政策授權給 anon 或 authenticated(政策只有 service_role 的繞過,或完全沒有)", () => {
    const bad = list("select schemaname || '.' || tablename || ' ' || policyname || ' ' || roles::text from pg_policies where schemaname = 'public' and (roles::text ~ 'anon|authenticated|public') order by 1");
    expect(bad).toEqual([]);
  });

  it("未來新增的物件:public 的預設權限沒有授權給 anon 或 authenticated 的函式(遷移 0 已撤銷);資料表的預設授權(模擬 Supabase)必須由每個遷移明確撤銷,上面的掃描會逮到遺漏", () => {
    const fnDefaults = list("select defaclacl::text from pg_default_acl where defaclnamespace = 'public'::regnamespace and defaclobjtype = 'f'");
    for (const acl of fnDefaults) expect(acl).not.toMatch(/(anon|authenticated)=/);
  });

  it("realtime.messages(平台管理的資料表,角色層級的權限本來就較寬):RLS 已啟用,而且政策只有一條「訂閱自己房間」的唯讀政策;沒有任何 INSERT、UPDATE、DELETE 政策", () => {
    expect(q("select relrowsecurity from pg_class where oid = 'realtime.messages'::regclass")).toBe("t");
    expect(list("select policyname || ' ' || cmd || ' ' || roles::text from pg_policies where schemaname = 'realtime' and tablename = 'messages'")).toEqual(["room members can subscribe to their own room channel SELECT {authenticated}"]);
  });

  it("Storage:桶是私有的、限制 mime 與大小;storage.objects 沒有任何給 anon 或 authenticated 的政策", () => {
    if (q("select to_regclass('storage.buckets') is not null") !== "t") return; // 本機沒有 Storage 時略過(替身只有 buckets)
    const rows = list("select id || ' public=' || public || ' mime=' || coalesce(array_to_string(allowed_mime_types, ','), 'NULL') || ' limit=' || coalesce(file_size_limit::text, 'NULL') from storage.buckets");
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) { expect(r).toContain("public=false"); expect(r).not.toContain("mime=NULL"); expect(r).not.toContain("limit=NULL"); }
    if (q("select to_regclass('storage.objects') is not null") === "t")
      expect(list("select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects'")).toEqual([]);
  });
});

describe("實際打 HTTP:publishable(anon)金鑰與偽造的 authenticated JWT(帶 room_id)直打 PostgREST", () => {
  const attackers = () => ({
    "anon 金鑰": anonJwt(),
    "authenticated + room_id": forge({ role: "authenticated", aud: "authenticated", room_id: A.roomId, player_id: "00000000-0000-0000-0000-000000000001" }),
    "authenticated(無 claims)": forge({ role: "authenticated" }),
  });
  const DENIED = [401, 403, 404];

  it("沒有任何金鑰:直接被拒絕", async () => {
    for (const t of PUBLIC_TABLES()) {
      const r = await rest(`/${t.replace("public.", "")}?select=*`);
      expect([401, 403], t).toContain(r.status);
    }
  });

  for (const who of ["anon 金鑰", "authenticated + room_id", "authenticated(無 claims)"] as const) {
    it(`${who}:每個資料表的讀、寫、改、刪都被拒絕,而且回應沒有任何資料列`, async () => {
      const jwt = attackers()[who];
      const before = rowCount();
      const firstCol = Object.fromEntries(list("select table_name || '=' || (array_agg(column_name::text order by ordinal_position))[1] from information_schema.columns where table_schema = 'public' group by table_name").map((l) => l.split("=")));
      for (const t of PUBLIC_TABLES().map((x) => x.replace("public.", ""))) {
        const col = firstCol[t];
        const reads = [await rest(`/${t}?select=*`, { jwt }), await rest(`/${t}?select=*&limit=1`, { jwt, headers: { prefer: "count=exact" } })];
        for (const r of reads) { expect(DENIED, `${who} 讀 ${t} → ${r.status} ${r.text.slice(0, 80)}`).toContain(r.status); expect(r.text).not.toMatch(/"room_code"|"nickname"|"pin_hash"|"session_hash"/); }
        const w = [
          await rest(`/${t}`, { jwt, method: "POST", body: {} }),
          await rest(`/${t}?${col}=not.is.null`, { jwt, method: "PATCH", body: { [col]: null } }),
          await rest(`/${t}?${col}=not.is.null`, { jwt, method: "DELETE" }),
        ];
        // 寫入:只要求「一定是 4xx(被拒絕或無效),絕不是 2xx」。有些表(識別欄位)會在檢查權限之前就先回 400,所以不要求一定是 401/403。
        for (const r of w) { expect(r.status, `${who} 寫 ${t} → ${r.status} ${r.text.slice(0, 80)}`).toBeGreaterThanOrEqual(400); expect(r.status).toBeLessThan(500); }
      }
      // 沒有造成任何變化:所有 public 資料表的列數總和不變
      expect(rowCount()).toBe(before);
    });

    it(`${who}:每個 RPC(用函式名稱列舉)都不能呼叫`, async () => {
      const jwt = attackers()[who];
      for (const fn of FUNCTION_NAMES()) {
        const r = await rest(`/rpc/${fn}`, { jwt, method: "POST", body: {} });
        expect(DENIED, `${who} 呼叫 ${fn} → ${r.status} ${r.text.slice(0, 100)}`).toContain(r.status);
        // 也不能用 GET(PostgREST 允許唯讀函式用 GET)
        const g = await rest(`/rpc/${fn}`, { jwt });
        expect(DENIED, `${who} GET ${fn} → ${g.status}`).toContain(g.status);
      }
    });
  }

  it("OpenAPI 描述(GET /)不洩漏任何資料表或函式名稱", async () => {
    for (const jwt of [anonJwt(), forge({ role: "authenticated", room_id: A.roomId })]) {
      const r = await rest("/", { jwt });
      for (const name of [...PUBLIC_TABLES().map((x) => x.replace("public.", "")), ...FUNCTION_NAMES()])
        expect(r.text, `OpenAPI 洩漏 ${name}`).not.toContain(`"/${name}"`);
      expect(r.text).not.toContain("/rpc/");
    }
  });

  it("其他 schema 沒有對外公開(Accept-Profile / Content-Profile):realtime、storage、auth、pg_catalog、information_schema 都被拒絕", async () => {
    for (const schema of ["realtime", "storage", "auth", "pg_catalog", "information_schema", "extensions", "private"]) {
      for (const jwt of [anonJwt(), forge({ role: "authenticated", room_id: A.roomId })]) {
        const r = await rest("/messages?select=*", { jwt, headers: { "accept-profile": schema } });
        expect([401, 403, 404, 406], `${schema} → ${r.status}`).toContain(r.status);
        const w = await rest("/messages", { jwt, method: "POST", body: {}, headers: { "content-profile": schema } });
        expect([401, 403, 404, 406], `${schema} 寫 → ${w.status}`).toContain(w.status);
      }
    }
  });

  it("攻擊者自己簽的 JWT(錯誤的密鑰、alg=none、過期)都被拒絕", async () => {
    const good = forge({ role: "authenticated", room_id: A.roomId });
    const [h, p] = good.split(".");
    const wrongKey = `${h}.${p}.${createHmac("sha256", "wrong-secret-wrong-secret-wrong-secret-xx").update(`${h}.${p}`).digest("base64url")}`;
    const none = `${b64({ alg: "none", typ: "JWT" })}.${p}.`;
    const expired = forge({ role: "authenticated", exp: 1000 });
    const serviceNoSig = `${h}.${b64({ role: "service_role", iss: "local-test", exp: 4102444800 })}.${good.split(".")[2]}`; // 竄改 role 但沿用舊簽章
    for (const [name, jwt] of Object.entries({ wrongKey, none, expired, serviceNoSig })) {
      const r = await rest("/rooms?select=*", { jwt });
      expect(r.status, name).toBe(401);
      expect(r.text).not.toContain("room_code");
    }
  });

  it("Worker 簽發的 Realtime JWT(ES256)直接給 PostgREST:簽章不符,401", async () => {
    const t = await post("/api/v1/realtime-token", {}, { cookie: `__Host-session=${A.token}` });
    const token = (await t.json()).data.token as string;
    const r = await rest("/rooms?select=*", { jwt: token });
    expect(r.status).toBe(401);
    expect(r.text).not.toContain("room_code");
  });

  it("service_role 金鑰是唯一能打 RPC 的(對照組:確認攻擊的路徑本身是通的,不是因為端點壞了才被拒絕)", async () => {
    const r = await rest("/rpc/health_ping", { jwt: serviceJwt(), method: "POST", body: {} });
    expect(r.status).toBe(200);
  });
});

describe("Realtime 訂閱政策:攻擊者簽發的各種 claims 都讀不到不屬於自己的訊息", () => {
  const asRole = (role: string, claims: Record<string, unknown>, topic: string, stmt: string) =>
    sql(`begin; set local role ${role}; select set_config('request.jwt.claims', '${JSON.stringify(claims).replace(/'/g, "''")}', true); select set_config('realtime.topic', '${topic.replace(/'/g, "''")}', true); ${stmt}; commit`);
  const count = (role: string, claims: Record<string, unknown>, topic: string, where = "") => {
    const r = asRole(role, claims, topic, `select count(*) from realtime.messages ${where}`);
    expect(r.status, r.err).toBe(0);
    return Number(r.out.split("\n").filter(Boolean).at(-1));
  };

  it("對照組:自己的房間讀得到;別人的房間讀不到", () => {
    expect(count("authenticated", { role: "authenticated", room_id: A.roomId }, `room:${A.roomId}`)).toBeGreaterThan(0);
    expect(count("authenticated", { role: "authenticated", room_id: A.roomId }, `room:${B.roomId}`)).toBe(0);
    expect(count("authenticated", { role: "authenticated", room_id: B.roomId }, `room:${A.roomId}`)).toBe(0);
  });

  const claimsList: Array<[string, () => Record<string, unknown>]> = [
    ["萬用字元 %", () => ({ role: "authenticated", room_id: "%" })],
    ["萬用字元 *", () => ({ role: "authenticated", room_id: "*" })],
    ["空字串", () => ({ role: "authenticated", room_id: "" })],
    ["null", () => ({ role: "authenticated", room_id: null })],
    ["數字", () => ({ role: "authenticated", room_id: 1 })],
    ["陣列(含自己和別人)", () => ({ role: "authenticated", room_id: [A.roomId, B.roomId] })],
    ["物件", () => ({ role: "authenticated", room_id: { $ne: "" } })],
    ["SQL 注入字串", () => ({ role: "authenticated", room_id: "x' or '1'='1" })],
    ["大小寫與空白變形", () => ({ role: "authenticated", room_id: ` ${B.roomId.toUpperCase()} ` })],
    ["沒有 room_id", () => ({ role: "authenticated" })],
    ["room_id 放在別的 claim 名稱", () => ({ role: "authenticated", roomId: B.roomId, "room-id": B.roomId, user_metadata: { room_id: B.roomId } })],
  ];
  for (const [name, claims] of claimsList) {
    it(`claims:${name} → 兩個房間的訊息都讀不到`, () => {
      for (const room of [A, B]) expect(count("authenticated", claims(), `room:${room.roomId}`), `${name} 讀 ${room.code}`).toBe(0);
    });
  }

  it("topic 變形:前綴、後綴、大小寫、多個冒號、空白、不帶 room: 前綴 → 讀不到(即使 claims 是自己的房間)", () => {
    const c = { role: "authenticated", room_id: A.roomId };
    for (const topic of [`room:${A.roomId}:x`, `room:${A.roomId} `, ` room:${A.roomId}`, `ROOM:${A.roomId}`, `room:${A.roomId.toUpperCase()}`, A.roomId, `room:`, `room:%`, `room:${A.roomId}%`, `room:${B.roomId}`, `room:${A.roomId}\nroom:${B.roomId}`])
      expect(count("authenticated", c, topic), JSON.stringify(topic)).toBe(0);
  });

  it("anon 角色、service_role 以外的任何角色:讀不到,也不能寫入頻道(client broadcast)", () => {
    expect(count("anon", { role: "anon", room_id: A.roomId }, `room:${A.roomId}`)).toBe(0);
    const ins = asRole("authenticated", { role: "authenticated", room_id: A.roomId }, `room:${A.roomId}`,
      `insert into realtime.messages (topic, extension, payload, event, private) values ('room:${A.roomId}', 'broadcast', '{"type":"chat"}', 'chat', true)`);
    expect(ins.status, "client 不能廣播").not.toBe(0);
    const before = q("select count(*) from realtime.messages");
    const upd = asRole("authenticated", { role: "authenticated", room_id: A.roomId }, `room:${A.roomId}`, "update realtime.messages set event = 'x'");
    const del = asRole("authenticated", { role: "authenticated", room_id: A.roomId }, `room:${A.roomId}`, "delete from realtime.messages");
    void upd; void del;
    expect(q("select count(*) from realtime.messages")).toBe(before);
    expect(q("select count(*) from realtime.messages where event = 'x'")).toBe("0");
  });

  it("presence 與其他 extension 的列(攻擊者想靠「不是 broadcast」繞過)也讀不到", () => {
    q(`insert into realtime.messages (topic, extension, payload, event, private) values ('room:${A.roomId}', 'presence', '{"k":"v"}', 'presence_state', true)`);
    try {
      const n = count("authenticated", { role: "authenticated", room_id: A.roomId }, `room:${A.roomId}`, "where extension <> 'broadcast'");
      expect(n).toBe(0);
    } finally { q("delete from realtime.messages where extension = 'presence'"); }
  });
});
