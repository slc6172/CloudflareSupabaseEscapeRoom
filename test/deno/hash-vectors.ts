// 在真實 Deno 中執行 Credential Service 的雜湊函式,輸出 JSON 供 Node 端的獨立實作交叉驗證。
import { hashPin, PIN_PARAMS } from "../../supabase/functions/credential/hash.ts";

const cases = JSON.parse(Deno.args[0]) as Array<{ pin: string; salt: string; pepper: string }>;
const out = [];
for (const c of cases) out.push({ ...c, hash: await hashPin(c.pin, c.salt, c.pepper) });
console.log(JSON.stringify({ params: PIN_PARAMS, results: out }));
