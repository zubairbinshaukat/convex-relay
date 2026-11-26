import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Env as AdminEnv } from "../src/env.js";

declare global {
  namespace Cloudflare {
    interface Env extends AdminEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
