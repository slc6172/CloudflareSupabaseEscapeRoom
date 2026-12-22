// 第 27 張:AC-NEW-07「回滾後舊版 Worker 仍與資料庫相容」的動態部分(S1)。
// 回滾只換 Worker 與 Edge Functions,資料庫不回滾:舊版 Worker 會面對比它新的資料庫。
// 這裡用「目前的 Worker」代表舊版,先對資料庫做一批只加不改壞的變更(新版遷移會做的事),再跑完整的遊戲流程;
// 全部要照常運作。另外示範規則存在的原因:新增同名但簽章不同的函式(多載)會讓舊版的呼叫失敗。
// 靜態的守門(哪些語句不准出現)在 test/ci/check-migrations.test.ts。
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { post, sql } from "../support/stack";
import { ROOT, runImport, resetContent } from "../s2/helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokenOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0].replace("__Host-session=", "");
const as = (t: string) => ({ cookie: `__Host-session=${t}` });
const reload = async () => { expect(sql("notify pgrst, 'reload schema'").status).toBe(0); await sleep(600); };
const q = (s: string) => { const r = sql(s); expect(r.status, `${s}\n${r.err}`).toBe(0); return r.out; };

/** 新版遷移會做的事:只加,不改壞。 */
const EXPAND = `
  alter table public.rooms add column compat_note text;
  alter table public.rooms add column compat_n int not null default 0;
  alter table public.players add column compat_flag boolean default false;
  alter table public.room_events add column compat_meta jsonb;
  alter table public.sessions add column compat_ua text;
  create table public.compat_extra (id bigint generated always as identity primary key, room_code text, note text);
  alter table public.compat_extra enable row level security;
  revoke all on public.compat_extra from anon, authenticated, public;
  create index compat_idx on public.room_events (kind, created_at);
  create function public.compat_new_fn(p int) returns int language sql as $$ select p $$;
  revoke all on function public.compat_new_fn(int) from public, anon, authenticated;
  create function public.compat_trg() returns trigger language plpgsql as $$ begin insert into public.compat_extra (room_code, note) values (new.room_code, 'ev'); return new; end $$;
  revoke all on function public.compat_trg() from public, anon, authenticated;
  create trigger compat_ev after insert on public.room_events for each row execute function public.compat_trg();
`;
const UNDO = `
  drop trigger if exists compat_ev on public.room_events;
  drop function if exists public.compat_trg();
  drop function if exists public.compat_new_fn(int);
  drop index if exists public.compat_idx;
  drop table if exists public.compat_extra;
  alter table public.sessions drop column if exists compat_ua;
  alter table public.room_events drop column if exists compat_meta;
  alter table public.players drop column if exists compat_flag;
  alter table public.rooms drop column if exists compat_n;
  alter table public.rooms drop column if exists compat_note;
`;

beforeAll(async () => { resetContent(); expect(runImport(path.join(ROOT, "content/packs")).status).toBe(0); sql(UNDO); }, 60000);
afterAll(async () => { sql(UNDO); sql("drop function if exists public.post_chat(text, text, text)"); await reload(); });

describe("新版資料庫(只加不改壞)+ 舊版 Worker:完整流程照常運作", () => {
  it("對照組:變更之前,流程本來就能跑(證明下面的失敗不是流程本身的問題)", async () => {
    const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Pre", pin: "004200", turnstileToken: "valid-token" });
    expect(c.status, await c.clone().text()).toBe(200);
  });

  it("加欄位(可為空、有預設值)、加資料表、加索引、加函式、加觸發器之後:建房、加入、續用、聊天、同步、答題、回顧、Realtime token、登出全部 200", async () => {
    q(EXPAND);
    await reload();
    const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Alice", pin: "004200", turnstileToken: "valid-token" });
    expect(c.status, await c.clone().text()).toBe(200);
    const code = (await c.json()).data.roomCode as string; const alice = tokenOf(c);
    const j = await post("/api/v1/rooms/join", { roomCode: code, nickname: "Bob", pin: "73917391" });
    expect(j.status, await j.clone().text()).toBe(200); const bob = tokenOf(j);
    const steps: Array<[string, () => Promise<Response>]> = [
      ["resume", () => post("/api/v1/session/resume", {}, as(alice))],
      ["chat", () => post("/api/v1/chat", { roomCode: code, content: "新版資料庫上的舊版 Worker" }, as(alice))],
      ["sync", () => post("/api/v1/sync", { roomCode: code, afterSeq: 0 }, as(bob))],
      ["answer wrong", () => post("/api/v1/answer", { roomCode: code, progress: 1, answer: "不對" }, as(bob))],
      ["answer right", async () => { await sleep(2200); return post("/api/v1/answer", { roomCode: code, progress: 1, answer: "12" }, as(alice)); }],
      ["stage-review", () => post("/api/v1/stage-review", { roomCode: code, stage: 1 }, as(bob))],
      ["realtime-token", () => post("/api/v1/realtime-token", {}, as(alice))],
      ["logout", () => post("/api/v1/session/logout", {}, as(bob))],
    ];
    for (const [name, run] of steps) { const r = await run(); expect(r.status, `${name} ${await r.clone().text()}`).toBe(200); }
    // 新的觸發器、欄位真的在運作(不是沒套用):每個房間事件都觸發了一次
    expect(Number(q("select count(*) from public.compat_extra")), "聊天 1 + 換關公告 1").toBeGreaterThanOrEqual(2);
    expect(q("select count(*) from information_schema.columns where table_name = 'rooms' and column_name = 'compat_n'")).toBe("1");
  }, 60000);

  it("新版資料庫的 RPC 回應多了欄位(row_to_json 之類)也不會讓舊版的檢視出錯:回應的形狀仍然只有舊版知道的欄位", async () => {
    const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Shape", pin: "004200", turnstileToken: "valid-token" });
    const body = await c.json();
    expect(Object.keys(body.data.room).sort()).not.toContain("compat_n");
    expect(JSON.stringify(body)).not.toMatch(/compat_/);
  });
});

describe("為什麼規則要禁止「同名但簽章不同的函式」:反例", () => {
  it("新增 post_chat 的多載(多一個有預設值的參數)→ 舊版的聊天呼叫無法選擇函式而失敗;刪掉多載才恢復", async () => {
    const c = await post("/api/v1/rooms", { themeId: "demo-sequence", nickname: "Ovl", pin: "004200", turnstileToken: "valid-token" });
    const code = (await c.json()).data.roomCode as string; const tok = tokenOf(c);
    await sleep(1100);
    expect((await post("/api/v1/chat", { roomCode: code, content: "多載之前" }, as(tok))).status).toBe(200);
    q(`create function public.post_chat(p_session_hash text, p_room_code text, p_content text, p_extra text default null) returns jsonb language sql as $$ select '{}'::jsonb $$;
       revoke all on function public.post_chat(text, text, text, text) from public, anon, authenticated;`);
    await reload();
    await sleep(1100);
    const bad = await post("/api/v1/chat", { roomCode: code, content: "多載之後" }, as(tok));
    expect(bad.status, "多載讓舊版的呼叫失敗").toBeGreaterThanOrEqual(500);
    expect(await bad.json()).toEqual({ ok: false, error: { code: expect.stringMatching(/INTERNAL|UNAVAILABLE/) } });
    q("drop function public.post_chat(text, text, text, text)");
    await reload();
    await sleep(1100);
    expect((await post("/api/v1/chat", { roomCode: code, content: "多載刪除後" }, as(tok))).status).toBe(200);
  }, 60000);
});
