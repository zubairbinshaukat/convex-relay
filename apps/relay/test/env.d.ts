import type { Env as RelayEnv } from "../src/index.js";

declare global {
  namespace Cloudflare {
    interface Env extends RelayEnv {}
  }
}
