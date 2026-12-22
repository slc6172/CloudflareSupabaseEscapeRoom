// 第 25 張:docs/hardening.md 裡「擁有者在 staging 要做的檢查」那段 SQL,與測試共用同一份文字。S1。
// 乾淨的資料庫:0 列。每一種缺口(資料表、函式、序列、關閉 RLS、給 anon 的政策、realtime 政策、公開桶)都必須讓它回傳列。
import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "../support/stack";

const doc = readFileSync(path.resolve(__dirname, "../../docs/hardening.md"), "utf8");
const m = doc.match(/<!-- staging-check-sql -->\s*```sql\n([\s\S]*?)```/);
const CHECK = m![1];
const problems = () => { const r = sql(CHECK); expect(r.status, r.err).toBe(0); return r.out.split("\n").filter(Boolean); };

describe("staging 檢查 SQL", () => {
  const undo: string[] = [];
  it("文件裡有這段 SQL", () => { expect(m).not.toBeNull(); expect(CHECK).toContain("has_table_privilege"); });

  it("乾淨的資料庫:0 列", () => { expect(problems()).toEqual([]); });

  const CASES: Array<[string, string, string, string]> = [
    ["資料表權限", "grant select on public.rooms to anon", "revoke select on public.rooms from anon", "table rooms → anon"],
    ["資料表欄位權限", "grant update (nickname) on public.players to authenticated", "revoke update (nickname) on public.players from authenticated", "table players → authenticated"],
    ["函式權限", "grant execute on function public.health_ping() to anon", "revoke execute on function public.health_ping() from anon", "function health_ping() → anon"],
    ["函式權限(authenticated)", "grant execute on function public.health_ping() to authenticated", "revoke execute on function public.health_ping() from authenticated", "function health_ping() → authenticated"],
    ["資料表 INSERT(authenticated)", "grant insert on public.rooms to authenticated", "revoke insert on public.rooms from authenticated", "table rooms → authenticated"],
    ["資料表 DELETE(anon)", "grant delete on public.rooms to anon", "revoke delete on public.rooms from anon", "table rooms → anon"],
    ["資料表 TRUNCATE(anon)", "grant truncate on public.players to anon", "revoke truncate on public.players from anon", "table players → anon"],
    ["資料表 TRIGGER(authenticated)", "grant trigger on public.players to authenticated", "revoke trigger on public.players from authenticated", "table players → authenticated"],
    ["資料表 REFERENCES(anon)", "grant references on public.rooms to anon", "revoke references on public.rooms from anon", "table rooms → anon"],
    ["序列權限", "grant usage on sequence public.security_events_id_seq to authenticated", "revoke all on sequence public.security_events_id_seq from authenticated", "sequence public.security_events_id_seq → authenticated"],
    ["關閉 RLS", "alter table public.rooms disable row level security", "alter table public.rooms enable row level security", "rls-off rooms"],
    ["給 anon 的政策", "create policy atk on public.rooms for select to anon using (true)", "drop policy atk on public.rooms", "policy rooms atk"],
    ["多一條 realtime 政策", "create policy atk on realtime.messages for insert to authenticated with check (true)", "drop policy atk on realtime.messages", "realtime-policy atk INSERT"],
    ["公開的儲存桶", "update storage.buckets set public = true", "update storage.buckets set public = false", "storage-bucket-public"],
  ];
  it("同名但改成 ALL(可寫入)的 realtime 訂閱政策 → 回報(只比名稱不夠,還要比 SELECT)", () => {
    const NAME = "room members can subscribe to their own room channel";
    const expr = sql(`select pg_get_expr(polqual, polrelid) from pg_policy where polname = '${NAME}'`).out;
    expect(expr).not.toBe("");
    expect(sql(`drop policy "${NAME}" on realtime.messages; create policy "${NAME}" on realtime.messages for all to authenticated using (true)`).status).toBe(0);
    undo.push(`drop policy "${NAME}" on realtime.messages; create policy "${NAME}" on realtime.messages for select to authenticated using (${expr})`);
    expect(problems().some((x) => x.startsWith(`realtime-policy ${NAME} ALL`))).toBe(true);
  });

  afterEach(() => { while (undo.length) sql(undo.pop()!); });
  for (const [name, bad, fix, expected] of CASES) {
    it(`${name} → 回報:${expected}`, () => {
      expect(sql(bad).status).toBe(0); undo.push(fix);
      const p = problems();
      expect(p.some((x) => x.includes(expected)), `沒有回報 ${expected};實際:${p.join(" | ")}`).toBe(true);
    });
  }
});
