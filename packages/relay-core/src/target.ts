/**
 * Target allow-list (PRD S5, E5).
 *
 * The relay only ever forwards to `https://<name>.convex.cloud` or
 * `https://<name>.convex.site`. Anything else is rejected, which is what keeps
 * the relay from being an open proxy. This check runs both when a route value
 * is parsed and again inside `handle`, so a buggy resolver cannot bypass it.
 */

export interface Target {
  /** Normalised origin, e.g. `https://gallant-civet-568.convex.cloud`. */
  readonly origin: string;
}

/** A single DNS label followed by `.convex.cloud` or `.convex.site`. */
const CONVEX_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.(?:cloud|site)$/;

/**
 * Validate a target URL string. Returns a normalised `Target`, or `null` if it
 * is not a bare https Convex origin (no credentials, port, path, query or hash).
 */
export function parseTarget(value: unknown): Target | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  if (!CONVEX_HOST.test(url.hostname)) return null;
  return { origin: url.origin };
}

/**
 * Parse a stored route value: `{ "target": "https://x.convex.cloud", "v": 1 }`.
 * Accepts the JSON text or an already-parsed object. Unknown versions and
 * non-Convex targets yield `null`.
 */
export function parseRouteValue(raw: unknown): Target | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record["v"] !== 1) return null;
  return parseTarget(record["target"]);
}
