// @vitest-environment jsdom
// 第 18 張(S3):順序題庫在題庫清單與建房畫面顯示「共 N 關」,房間畫面顯示「第 N / M 關」(N 是排序後的位置)。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createApp } from "../../web/src/app";

let root: HTMLElement;
beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; root = document.getElementById("app")!; });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const THEMES = [
  { theme_id: "castle", name: "古堡驚魂", description: "十個小謎題", mode: "random", pick: 5 },
  { theme_id: "library", name: "圖書館", description: "依序解開", mode: "sequential", count: 3 },
];
const room = (progress: number) => ({
  roomCode: "ABCD2345", theme: { id: "library", name: "圖書館" }, status: progress > 3 ? "solved" : "active",
  progress, total: 3, question: progress > 3 ? null : `第 ${progress} 題的文字`, lastSeq: 0, solvedStages: [],
});
const CLIENT = { nicknameMax: 20, pinMin: 4, pinMax: 12, messageMax: 500, roomCodeLength: 8, chatMinIntervalMs: 1000, answerMinIntervalMs: 2000, fallbackPollSeconds: 30 };

function fakeFetch(created: ReturnType<typeof room>) {
  const bodies: any[] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/themes.json") return json(THEMES);
    if (url === "/api/v1/rooms") { bodies.push(JSON.parse(String(init?.body))); return json({ ok: true, data: { roomCode: created.roomCode, room: created, client: CLIENT } }); }
    if (url === "/api/v1/session/resume") return json({ ok: false, error: { code: "INVALID_TOKEN" } }, 401);
    if (url === "/api/v1/sync") return json({ ok: true, data: { room: created, events: [], lastSeq: 0, hasMore: false } });
    throw new Error("unexpected " + url);
  });
  return { f: f as unknown as typeof fetch, bodies };
}
async function start(created = room(1)) {
  const ff = fakeFetch(created);
  const app = createApp(root, { fetch: ff.f, getTurnstileToken: async () => "tok-123" } as any);
  await app.ready;
  return { app, ...ff };
}

describe("順序題庫的顯示", () => {
  it("建房畫面的題庫選擇:順序題庫顯示「共 3 關」、隨機題庫顯示「5 題」;不出現 serial", async () => {
    await start();
    const form = root.querySelector('form[data-form="create"]')!;
    const labels = [...form.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(labels[0]).toContain("5 題");
    expect(labels[1]).toContain("共 3 關");
    expect(form.textContent).not.toMatch(/serial/i);
  });

  it("選順序題庫建房:送出的是題庫 ID;進入房間後顯示「第 1 / 3 關」", async () => {
    const { bodies } = await start();
    const form = root.querySelector<HTMLFormElement>('form[data-form="create"]')!;
    const radio = form.querySelector<HTMLInputElement>('input[name="theme"][value="library"]')!;
    radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true }));
    const set = (name: string, v: string) => { const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!; el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
    set("nickname", "Alice"); set("pin", "004200");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    for (let i = 0; i < 20 && bodies.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(bodies[0]).toMatchObject({ themeId: "library" });
    for (let i = 0; i < 20 && !root.textContent!.includes("第 1 / 3 關"); i++) await new Promise((r) => setTimeout(r, 0));
    expect(root.textContent).toContain("第 1 / 3 關");
    expect(root.textContent).toContain("第 1 題的文字");
  });
});
