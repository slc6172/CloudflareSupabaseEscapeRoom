// 測試用:在真實 Deno 中以本機埠執行 Credential Service 的 handler(正式環境是 Supabase Edge Function)。
import { handle } from "../../supabase/functions/credential/handler.ts";

const port = Number(Deno.env.get("PORT"));
Deno.serve({ port, hostname: "127.0.0.1", onListen: () => {} }, (req: Request) =>
  handle(req, { env: Deno.env.toObject(), fetch }));
