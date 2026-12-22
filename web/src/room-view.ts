// 房間畫面。所有文字都經 textContent,題目內容視為不可信的純文字。
import { h } from "./dom";
import { MESSAGES } from "./messages";
import { renderMedia, type MediaItem } from "./media";

export interface RoomView {
  roomCode: string;
  theme: { id: string; name: string };
  status: "active" | "solved";
  progress: number;
  total: number;
  question: string | null;
  lastSeq: number;
  /** 已解關卡編號(1 到 P−1;破關後為全部),用來列出可回顧的關卡。伺服端沒提供時不顯示回顧。 */
  solvedStages?: number[];
  /** 目前這一關的附圖(伺服端只在玩家抵達這一關後才提供);沒有或沒提供就不顯示。 */
  media?: MediaItem[];
}

export function renderRoomBody(room: RoomView, nickname?: string): HTMLElement {
  const body = h("div", { class: "room" },
    h("p", { class: "room-code" }, `${MESSAGES.app.roomCodeLabel}:`, h("strong", {}, room.roomCode)),
    h("p", { class: "room-theme" }, `${MESSAGES.app.roomThemeLabel}:${room.theme.name}`));
  // 自己的暱稱:玩家才知道「我現在是誰」(重新登入時是第一次登入的暱稱)。只經 textContent。
  if (nickname) body.append(h("p", { class: "room-player" }, `${MESSAGES.app.playerLabel}:${nickname}`));
  if (room.status === "solved" || room.question === null) {
    // tabindex=-1:換關或破關時可以把焦點移到這裡(不在 Tab 順序中)
    body.append(h("p", { class: "solved", tabindex: "-1" }, MESSAGES.app.solvedMessage));
  } else {
    body.append(h("p", { class: "progress" }, MESSAGES.app.progress(room.progress, room.total)),
      h("div", { class: "question", tabindex: "-1" }, room.question));
    const media = renderMedia(room.media);
    if (media) body.append(media);
  }
  return body;
}
