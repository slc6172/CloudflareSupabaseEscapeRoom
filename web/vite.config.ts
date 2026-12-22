// 前端建置:兩個靜態入口(遊戲首頁與隱私說明頁)。隱私說明頁沒有任何腳本,只共用同一份樣式表。
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const entry = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));

export default defineConfig({
  build: {
    rollupOptions: {
      input: { main: entry("index.html"), privacy: entry("privacy.html") },
    },
  },
});
