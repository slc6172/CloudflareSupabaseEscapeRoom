// 首頁題庫清單:資料來自隨前端部署的靜態 themes.json(只含公開資訊,不含答案),首頁零 Worker 請求。
// 清單同時是建房表單的題庫選擇(radio):預設選第一個。
import { h } from "./dom";
import { MESSAGES } from "./messages";

export interface ThemeInfo {
  theme_id: string;
  name: string;
  description: string;
  mode: "random" | "sequential";
  pick?: number;
  count?: number;
}

export type ThemesResult = { ok: true; themes: ThemeInfo[] } | { ok: false };

const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0;
const isPosInt = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 1;

function isTheme(x: unknown): x is ThemeInfo {
  if (typeof x !== "object" || x === null) return false;
  const t = x as Record<string, unknown>;
  if (!isStr(t.theme_id) || !isStr(t.name) || !isStr(t.description)) return false;
  if (t.mode === "random") return isPosInt(t.pick);
  if (t.mode === "sequential") return isPosInt(t.count);
  return false;
}

export async function loadThemes(f: typeof fetch): Promise<ThemesResult> {
  try {
    const res = await f("/themes.json");
    if (!res.ok) return { ok: false };
    const json: unknown = await res.json();
    if (!Array.isArray(json) || !json.every(isTheme)) return { ok: false };
    return { ok: true, themes: json };
  } catch {
    return { ok: false };
  }
}

/** 隨機題庫顯示「N 題」,順序題庫顯示「共 N 關」(SPEC 使用者故事 2)。 */
export function themeSizeLabel(t: ThemeInfo): string {
  return t.mode === "random" ? MESSAGES.app.sizeRandom(t.pick!) : MESSAGES.app.sizeSequential(t.count!);
}

export function renderThemes(themes: ThemeInfo[]): HTMLElement {
  const heading = h("h2", { id: "themes-heading" }, MESSAGES.app.themesHeading);
  const section = h("section", { "aria-labelledby": "themes-heading" }, heading);
  if (themes.length === 0) {
    section.append(h("p", {}, MESSAGES.app.themesEmpty));
    return section;
  }
  const list = h("ul", { class: "themes", role: "radiogroup", "aria-labelledby": "themes-heading" });
  themes.forEach((t, i) => {
    const attrs: Record<string, string> = { type: "radio", name: "theme", value: t.theme_id, id: `theme-${t.theme_id}` };
    if (i === 0) attrs.checked = "";
    const radio = h("input", attrs);
    if (i === 0) radio.checked = true;
    list.append(h("li", {}, h("label", { for: radio.id }, radio, h("strong", {}, t.name), h("p", {}, t.description), h("span", { class: "size" }, themeSizeLabel(t)))));
  });
  section.append(list);
  return section;
}
