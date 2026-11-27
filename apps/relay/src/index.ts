import { handle } from "@convex-relay/relay-core";
import { createLookup } from "./routes.js";

export interface Env {
  RELAY_ROUTES: KVNamespace;
  /** "true" enables passthrough for unknown hosts (R6). Wrangler vars are strings. */
  PASSTHROUGH_UNKNOWN?: string;
  /**
   * Comma-separated zone names (e.g. "example.com"). With `PASSTHROUGH_UNKNOWN=true`, only hosts equal to or inside
   * one of these zones are passed through; every other unknown host answers 404 `unknown_host` (E18). Set it to the
   * host zone when the relay runs on a catch-all Workers route there (Mode B). Empty = pass every unknown host.
   */
  PASSTHROUGH_ZONE?: string;
}

// One lookup per isolate so the module-level cache survives across requests (R1).
const lookup = createLookup();

/** `"a.com, B.com"` -> a predicate for hosts inside those zones; `undefined` when no zone is configured. */
export function zonePredicate(value: string | undefined): ((host: string) => boolean) | undefined {
  const zones = (value ?? "")
    .split(",")
    .map((z) => z.trim().toLowerCase().replace(/^\.+|\.+$/g, ""))
    .filter((z) => z !== "");
  if (zones.length === 0) return undefined;
  return (host) => zones.some((z) => host === z || host.endsWith(`.${z}`));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const passthroughHost = zonePredicate(env.PASSTHROUGH_ZONE);
    return handle(request, (host) => lookup(env.RELAY_ROUTES, host), {
      passthroughUnknown: env.PASSTHROUGH_UNKNOWN?.toLowerCase() === "true",
      ...(passthroughHost === undefined ? {} : { passthroughHost }),
    });
  },
};
