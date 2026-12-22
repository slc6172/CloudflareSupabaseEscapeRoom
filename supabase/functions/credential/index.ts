// Supabase Edge Function 進入點。平台的 JWT 驗證在 supabase/config.toml 關閉,呼叫者由 handler 以 apikey 驗證。
import { handle } from "./handler.ts";

Deno.serve((req: Request) => handle(req, { env: Deno.env.toObject(), fetch }));
