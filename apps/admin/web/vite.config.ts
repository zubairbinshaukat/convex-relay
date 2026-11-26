import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The dashboard is served by the admin Worker (Workers Static Assets) in production. In dev,
// Vite proxies /api to `wrangler dev` (default http://localhost:8787), or the whole API is
// replaced by an in-browser mock when VITE_MOCK=1 (see src/mock).
const API_TARGET = process.env["VITE_API_TARGET"] ?? "http://localhost:8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: API_TARGET,
        changeOrigin: true,
        configure: (proxy) => {
          // The admin API only accepts state-changing calls whose Origin equals its own host (S6).
          proxy.on("proxyReq", (req) => req.setHeader("origin", API_TARGET));
        },
      },
    },
  },
  preview: { port: 4173 },
  build: { outDir: "dist", target: "es2022", sourcemap: false, chunkSizeWarningLimit: 400 },
  test: {
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.{ts,tsx}"],
    css: false,
    restoreMocks: true,
  },
});
