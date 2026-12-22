// 前後端共用的上限。值來自 config/limits.json(單一來源),建置時由 gen-shared 產生。
// Worker 與 RPC 在執行期仍以資料庫裡的設定為準(60 秒內生效);前端的 maxlength 與間隔是建置時的值。
export { LIMITS } from "./limits.generated";
export type { LimitName } from "./limits.generated";
import { LIMITS } from "./limits.generated";

export const MESSAGE_MAX = LIMITS.message_max;
