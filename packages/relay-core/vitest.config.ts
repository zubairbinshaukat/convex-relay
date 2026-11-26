import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// relay-core is runtime-agnostic, but we run its tests inside workerd so that
// Request/Response/WebSocket semantics match what the Worker adapter sees.
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: { compatibilityDate: "2026-11-01" },
    }),
  ],
});
