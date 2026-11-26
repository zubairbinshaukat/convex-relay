import { ApiError } from "../errors.js";

/**
 * The value the relay reads for a hostname (PRD 4.3): `{"target":"https://x.convex.cloud","v":1}`.
 * `packages/relay-core` (`parseRouteValue`) is the reader; a test feeds this output through it.
 */
export function routeKvValue(target: string): string {
  return JSON.stringify({ target, v: 1 });
}

/** KV key = hostname. */
export function putRouteKv(kv: KVNamespace, hostname: string, target: string): Promise<void> {
  return kv.put(hostname, routeKvValue(target));
}

/** Deleting a missing key is not an error in KV, so this is safe to repeat. */
export function deleteRouteKv(kv: KVNamespace, hostname: string): Promise<void> {
  return kv.delete(hostname);
}

export const kvWriteFailed = (hint: string) =>
  new ApiError(502, "kv_write_failed", "Could not update the relay's route store (KV).", hint);
