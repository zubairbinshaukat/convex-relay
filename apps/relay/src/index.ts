import { handle } from "@convex-relay/relay-core";
import { createLookup } from "./routes.js";

export interface Env {
  RELAY_ROUTES: KVNamespace;
  /** "true" enables passthrough for unknown hosts (R6). Wrangler vars are strings. */
  PASSTHROUGH_UNKNOWN?: string;
}

// One lookup per isolate so the module-level cache survives across requests (R1).
const lookup = createLookup();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, (host) => lookup(env.RELAY_ROUTES, host), {
      passthroughUnknown: env.PASSTHROUGH_UNKNOWN?.toLowerCase() === "true",
    });
  },
};
