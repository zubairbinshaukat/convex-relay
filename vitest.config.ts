import { defineConfig } from "vitest/config";

export default defineConfig({ test: { projects: ["packages/relay-core", "packages/shared", "packages/cf-client", "apps/relay", "apps/admin", "apps/admin/web"] } });

