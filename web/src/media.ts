// 題目附圖的顯示。
// 圖片位址只在這個檔案的 setImageSource 指派,而且只接受本站的發佈路徑(/media/<隨機 128 位元>.<png|jpg|webp>);
// 其他任何值(外部網址、data:、javascript:、上層目錄、副檔名不符)一律不顯示,也就不會留下破圖。
// 一律不傳送來源(referrerpolicy=no-referrer)。替代文字只當文字(setAttribute / textContent,不經標記解析)。
import { h } from "./dom";
import { MESSAGES } from "./messages";

export interface MediaItem { kind: string; path: string; alt: string; width?: number | null; height?: number | null }

const MEDIA_PATH = /^\/media\/[0-9a-f]{32}\.(png|jpg|webp)$/;

export function isMediaPath(value: unknown): value is string {
  return typeof value === "string" && MEDIA_PATH.test(value);
}

/** 唯一指派圖片位址的地方。回傳 false 表示路徑不被接受(位址沒有被設定)。 */
export function setImageSource(img: HTMLImageElement, path: string): boolean {
  if (!isMediaPath(path)) return false;
  img.setAttribute("referrerpolicy", "no-referrer"); // 必須在指派位址之前設定
  img.src = path;
  return true;
}

const dim = (v: unknown): string | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 4096 ? String(v) : null);

/** 依序顯示一個題目(或一個關卡回顧)的圖片。沒有可顯示的圖就回傳 null(不放空容器)。 */
export function renderMedia(items: MediaItem[] | null | undefined): HTMLElement | null {
  if (!Array.isArray(items)) return null;
  const figures: HTMLElement[] = [];
  for (const m of items) {
    if (!m || m.kind !== "image" || typeof m.alt !== "string") continue;
    const img = h("img", { alt: m.alt, decoding: "async" });
    const w = dim(m.width), ht = dim(m.height);
    if (w && ht) { img.setAttribute("width", w); img.setAttribute("height", ht); }
    if (!setImageSource(img, m.path)) continue;
    // 載入失敗(網路、檔案遺失):以替代文字取代,不留破圖。
    img.addEventListener("error", () => {
      img.replaceWith(h("p", { class: "media-error", "data-role": "media-error" }, MESSAGES.app.mediaLoadFailed(m.alt)));
    });
    figures.push(img);
  }
  if (figures.length === 0) return null;
  return h("div", { class: "question-media", "data-role": "media" }, ...figures);
}
