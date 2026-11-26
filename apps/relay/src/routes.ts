import { parseRouteValue, type Target } from "@convex-relay/relay-core";

/** The slice of KVNamespace we use; keeps the lookup testable. */
export interface RouteKV {
  get(key: string, options: { type: "text"; cacheTtl: number }): Promise<string | null>;
}

/** Positive hits are served from memory for 30 s (R1). */
export const POSITIVE_TTL_MS = 30_000;
/**
 * Negative results (host not in KV, or value invalid) are ALSO cached, but only
 * briefly. Without this, every request to an unknown host costs a KV read, and
 * a flood of junk hosts could burn the 100k reads/day free quota. The short TTL
 * bounds how long a newly created route looks missing from one isolate; KV's own
 * cacheTtl below adds up to 60 s on top, matching the "live within ~60 s" note (E11).
 */
export const NEGATIVE_TTL_MS = 5_000;
/** Edge cache TTL passed to KV.get (R1). KV's minimum is 60 s. */
export const KV_CACHE_TTL_S = 60;
/** Safety cap so arbitrary Host values cannot grow the Map without bound. */
export const MAX_CACHE_ENTRIES = 1_000;

interface Entry {
  target: Target | null;
  expiresAt: number;
}

export interface LookupOptions {
  now?: () => number;
  cache?: Map<string, Entry>;
}

/**
 * Returns `lookup(kv, host)`: module-level Map (30 s / 5 s negative) -> KV.
 * KV errors are not cached and propagate, so the relay answers 502 rather than
 * pinning a transient outage as "unknown host".
 */
export function createLookup(options: LookupOptions = {}) {
  const now = options.now ?? Date.now;
  const cache = options.cache ?? new Map<string, Entry>();

  return async function lookup(kv: RouteKV, host: string): Promise<Target | null> {
    const hit = cache.get(host);
    if (hit !== undefined && hit.expiresAt > now()) return hit.target;

    const raw = await kv.get(host, { type: "text", cacheTtl: KV_CACHE_TTL_S });
    // null (missing), malformed JSON, wrong version or non-Convex target all
    // collapse to null and take the negative TTL.
    const target = raw === null ? null : parseRouteValue(raw);

    if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
    cache.set(host, {
      target,
      expiresAt: now() + (target === null ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS),
    });
    return target;
  };
}
