import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "../../migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          // Secrets are not in wrangler.toml; tests get fixed fake values.
          bindings: {
            TEST_MIGRATIONS: migrations,
            ADMIN_HOST: "admin.test.example",
            CF_API_TOKEN: "test-cf-api-token-not-real",
            SETUP_TOKEN: "test-setup-token-0123456789abcdefghij",
            SESSION_SECRET: "test-session-secret-0123456789abcdefghij",
          },
        },
      }),
    ],
    // The dashboard (web/) has its own vitest project and a different environment; keep it out of the Workers pool.
    test: { setupFiles: ["./test/apply-migrations.ts"], include: ["test/**/*.test.ts"] },
  };
});

