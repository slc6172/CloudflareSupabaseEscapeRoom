// 匯入包的離線驗證(CI 第一道關)。資料庫的 import_content 會再檢查一次(第二道關)。
// 重點:答案的「轉型檢查」必須看原始 YAML 節點(有沒有加引號),不能只看解析後的值。
import { parseDocument, isMap, isSeq, isScalar } from "yaml";
import { MEDIA } from "./media.mjs";

export const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const LIMITS = { themeId: 40, puzzleId: 64, name: 40, description: 200, question: 1000, answer: 100, serialMax: 2147483647 };

const THEME_KEYS = ["id", "name", "description", "mode", "pick"];
const PUZZLE_KEYS = ["id", "serial", "question", "answer", "media"];
const len = (s) => Array.from(s).length; // 以字元(code point)計,與資料庫 length() 一致

const YAML11_BOOL = /^(y|n|yes|no|on|off|true|false)$/i;
const DATE_LIKE = /^\d{4}-\d{1,2}-\d{1,2}([Tt ].*)?$/;
const NUMBER_LIKE = /^[-+]?(\d[\d_,]*)(\.\d*)?([eE][-+]?\d+)?$|^[-+]?\.\d+([eE][-+]?\d+)?$|^0[xob][0-9a-f_]+$/i;
const SPECIAL_FLOAT = /^[-+]?\.(inf|nan)$/i;

/** 未加引號的純量是否會被 YAML 轉型?回傳原因;安全則回傳 null。 */
export function coercionReason(node) {
  if (!isScalar(node)) return "答案必須是單一字串";
  const quoted = node.type && node.type !== "PLAIN";
  if (quoted) return typeof node.value === "string" ? null : "答案必須是字串";
  const v = node.value;
  if (v === null) return "會被解析成 null(空值)";
  if (typeof v === "boolean") return `會被解析成布林值 ${v}`;
  if (typeof v === "number") return `會被解析成數字 ${v}(前導零或科學記號會遺失)`;
  if (typeof v !== "string") return "會被解析成非字串的值(例如日期)";
  const src = String(node.source ?? v).trim();
  if (YAML11_BOOL.test(src)) return "在 YAML 1.1 會被解析成布林值";
  if (DATE_LIKE.test(src)) return "會被解析成日期";
  if (NUMBER_LIKE.test(src) || SPECIAL_FLOAT.test(src)) return "看起來像數字,可能被解析成數字";
  return null;
}

/**
 * 解析並驗證一份 pack.yaml。回傳 { pack, errors }。errors 為空才可匯入。
 * bounds:{ pickMin, pickMax, maxSequential }(來自全域設定)。
 */
export function parsePack(text, file, bounds) {
  const errors = [];
  const err = (msg) => errors.push(`${file}: ${msg}`);

  const doc = parseDocument(text, { uniqueKeys: true, merge: false, prettyErrors: true });
  if (doc.errors.length > 0) {
    for (const e of doc.errors) err(`YAML 錯誤(語法錯誤或重複的鍵):${e.message.split("\n")[0]}`);
    return { pack: null, errors };
  }
  const root = doc.contents;
  if (!isMap(root)) { err("最上層必須是物件(theme 與 puzzles)"); return { pack: null, errors }; }
  for (const k of root.items.map((i) => String(i.key?.value ?? i.key))) {
    if (!["theme", "puzzles"].includes(k)) err(`最上層有未知欄位 ${k}`);
  }

  // ---- theme ----
  const themeNode = root.get("theme", true);
  const theme = {};
  let themeLabel = "theme";
  if (!isMap(themeNode)) err("缺少 theme 物件");
  else {
    for (const it of themeNode.items) {
      const k = String(it.key?.value ?? it.key);
      if (!THEME_KEYS.includes(k)) err(`theme 有未知欄位 ${k}`);
    }
    const str = (key) => { const n = themeNode.get(key, true); return isScalar(n) && typeof n.value === "string" ? n.value : undefined; };
    theme.id = str("id");
    if (theme.id === undefined || !SLUG.test(theme.id) || len(theme.id) > LIMITS.themeId) err(`theme.id「${theme.id ?? ""}」必須是小寫英數與連字號(最多 ${LIMITS.themeId} 字)`);
    else themeLabel = `theme ${theme.id}`;
    theme.name = str("name");
    if (!theme.name || theme.name.trim() === "" || len(theme.name) > LIMITS.name) err(`${themeLabel} 的 name 必須是 1 到 ${LIMITS.name} 個字`);
    theme.description = str("description");
    if (!theme.description || theme.description.trim() === "" || len(theme.description) > LIMITS.description) err(`${themeLabel} 的 description 必須是 1 到 ${LIMITS.description} 個字`);
    theme.mode = str("mode");
    if (theme.mode !== "random" && theme.mode !== "sequential") err(`${themeLabel} 的 mode 必須是 random 或 sequential`);
    const pickNode = themeNode.get("pick", true);
    if (theme.mode === "sequential" && pickNode !== undefined) err(`${themeLabel} 是 sequential 題庫,不可設定 pick(會依 serial 全部出完)`);
    if (theme.mode === "random") {
      if (!isScalar(pickNode) || typeof pickNode.value !== "number" || !Number.isInteger(pickNode.value)) err(`${themeLabel} 的 pick 必須是整數(random 題庫必填)`);
      else {
        theme.pick = pickNode.value;
        if (theme.pick < bounds.pickMin || theme.pick > bounds.pickMax) err(`${themeLabel} 的 pick ${theme.pick} 超出全域界線 [${bounds.pickMin}, ${bounds.pickMax}]`);
      }
    }
  }

  // ---- puzzles ----
  const puzzles = [];
  const seen = new Set();
  const puzzlesNode = root.get("puzzles", true);
  if (!isSeq(puzzlesNode) || puzzlesNode.items.length === 0) err("puzzles 必須是至少有一題的清單");
  else {
    puzzlesNode.items.forEach((item, idx) => {
      if (!isMap(item)) { err(`puzzles 第 ${idx + 1} 項必須是物件`); return; }
      const idNode = item.get("id", true);
      const id = isScalar(idNode) && typeof idNode.value === "string" ? idNode.value : undefined;
      const label = `題目 ${id ?? `(第 ${idx + 1} 項)`}`;
      if (id === undefined || !SLUG.test(id) || len(id) > LIMITS.puzzleId) err(`${label}:題目 ID「${id ?? ""}」必須是小寫英數與連字號(最多 ${LIMITS.puzzleId} 字)`);
      else if (seen.has(id)) err(`${label}:題目 ID 在同一份匯入包內重複`);
      else seen.add(id);

      for (const it of item.items) {
        const k = String(it.key?.value ?? it.key);
        if (!PUZZLE_KEYS.includes(k)) err(`${label}:有未知欄位 ${k}`);
      }

      const qNode = item.get("question", true);
      const question = isScalar(qNode) && typeof qNode.value === "string" ? qNode.value : undefined;
      if (question === undefined || question.trim() === "" || len(question) > LIMITS.question) err(`${label}:question 必須是 1 到 ${LIMITS.question} 個字的字串`);

      const aNode = item.get("answer", true);
      let answer;
      if (aNode === undefined) err(`${label}:缺少 answer(答案)`);
      else {
        const why = coercionReason(aNode);
        if (why) err(`${label}:答案 ${why}。請加上引號,例如 answer: "007"`);
        else {
          answer = aNode.value;
          if (answer.trim() === "" || len(answer) > LIMITS.answer) err(`${label}:答案必須是 1 到 ${LIMITS.answer} 個字(不可只有空白)`);
        }
      }

      const entry = { id, question, answer };
      const media = parseMedia(item.get("media", true), label, err);
      if (media) entry.media = media;
      const sNode = item.get("serial", true);
      if (sNode !== undefined) {
        if (isScalar(sNode) && Number.isInteger(sNode.value) && sNode.value >= 1 && sNode.value <= LIMITS.serialMax) entry.serial = sNode.value;
        else err(`${label}:serial 必須是 1 到 ${LIMITS.serialMax} 的正整數`);
      } else if (theme.mode === "sequential") {
        err(`${label}:sequential 題庫的每一題都必須有 serial(正整數,題庫內唯一)`);
      }
      puzzles.push(entry);
    });
    if (theme.mode === "sequential") {
      const bySerial = new Map();
      for (const p of puzzles) {
        if (p.serial === undefined) continue;
        if (bySerial.has(p.serial)) err(`${themeLabel} 的 serial ${p.serial} 重複(題目 ${bySerial.get(p.serial)} 與 ${p.id ?? "?"});serial 在題庫內必須唯一`);
        else bySerial.set(p.serial, p.id ?? "?");
      }
      if (puzzles.length > bounds.maxSequential) err(`${themeLabel} 有 ${puzzles.length} 題,超過 max_sequential_puzzles 上限 ${bounds.maxSequential}`);
    }
    if (theme.mode === "random" && Number.isInteger(theme.pick) && theme.pick > puzzles.length) {
      err(`${themeLabel} 的 pick ${theme.pick} 大於題數 ${puzzles.length}`);
    }
  }
  if (errors.length > 0) return { pack: null, errors };
  return { pack: { theme, puzzles }, errors };
}

const MEDIA_KEYS = ["kind", "file", "alt"];
/** media 欄位的格式檢查(檔案本身的內容檢查在 media.mjs)。回傳 [{ kind, file, alt }] 或 undefined。 */
function parseMedia(node, label, err) {
  if (node === undefined) return undefined;
  if (!isSeq(node) || node.items.length === 0) { err(`${label}:media 必須是至少一項的清單(沒有附檔就省略這個欄位)`); return undefined; }
  if (node.items.length > MEDIA.perPuzzle) err(`${label}:media 最多 ${MEDIA.perPuzzle} 張(一題最多 ${MEDIA.perPuzzle} 張圖,目前 ${node.items.length} 張)`);
  const out = [], files = new Set();
  node.items.forEach((m, i) => {
    const at = `${label}:media 第 ${i + 1} 項`;
    if (!isMap(m)) { err(`${at}必須是物件(kind、file、alt)`); return; }
    for (const it of m.items) {
      const k = String(it.key?.value ?? it.key);
      if (!MEDIA_KEYS.includes(k)) err(`${at}有未知欄位 ${k}`);
    }
    const str = (key) => { const n = m.get(key, true); return isScalar(n) && typeof n.value === "string" ? n.value : undefined; };
    const kind = str("kind");
    if (kind !== "image") err(`${at}的 kind 目前只支援 image(audio、video 尚未開放),收到「${kind ?? ""}」`);
    const file = str("file");
    if (file === undefined || !MEDIA.fileRe.test(file) || file.startsWith(".")) err(`${at}的檔名「${file ?? ""}」不合格:必須是匯入包 media/ 資料夾內的單一檔名(不可含路徑、不可以點開頭,只能用英數字、點、底線、連字號,最多 100 字)`);
    else if (files.has(file)) err(`${at}:檔案 ${file} 在同一題重複引用`);
    else files.add(file);
    const alt = str("alt");
    if (alt === undefined || alt.trim() === "") err(`${at}缺少 alt(替代文字,必填;給螢幕閱讀器使用)`);
    else if (len(alt) > MEDIA.altMax) err(`${at}的 alt 超過 ${MEDIA.altMax} 字`);
    if (kind === "image" && file !== undefined && alt !== undefined) out.push({ kind, file, alt: alt.trim() });
  });
  return out;
}

/** 跨匯入包的檢查:題庫 ID 與題目 ID 全站唯一。 */
export function crossCheck(entries) {
  const errors = [];
  const themes = new Map(), puzzles = new Map();
  for (const { file, pack } of entries) {
    if (themes.has(pack.theme.id)) errors.push(`${file}: theme ${pack.theme.id} 與 ${themes.get(pack.theme.id)} 重複`);
    else themes.set(pack.theme.id, file);
    for (const p of pack.puzzles) {
      if (puzzles.has(p.id)) errors.push(`${file}: 題目 ${p.id} 與 ${puzzles.get(p.id)} 重複(題目 ID 必須全站唯一)`);
      else puzzles.set(p.id, file);
    }
  }
  return errors;
}
