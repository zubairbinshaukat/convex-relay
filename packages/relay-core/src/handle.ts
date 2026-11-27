import { parseTarget, type Target } from "./target.js";

export type Resolve = (host: string) => Promise<Target | null>;

export interface HandleOptions {
  /** When true, unknown hosts are passed to origin with `fetch(request)` (R6). */
  passthroughUnknown?: boolean;
  /**
   * Narrows `passthroughUnknown` to some hosts (Mode B with a catch-all Workers route on the host zone): only a host for which
   * this returns true is passed through, every other unknown host answers 404 `unknown_host` (E18) instead of
   * being sent to the host zone's placeholder origin. Ignored while `passthroughUnknown` is off.
   */
  passthroughHost?: (host: string) => boolean;
  /** Override the outbound fetch (tests, other runtimes). Defaults to global fetch. */
  fetch?: (request: Request) => Promise<Response>;
}

/** Reserved path answered by the relay itself, never forwarded (R4). */
export const HEALTH_PATH = "/_relay/health";

/**
 * Paths Cloudflare itself answers for certificate and hostname validation of custom hostnames (Cloudflare for
 * SaaS, Mode B). A Worker in front of the host zone must pass them through unmodified or certificates cannot be
 * issued or renewed (https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/validate-certificates/troubleshooting/).
 * The request goes to where it was addressed anyway, so this is not a way to reach another host.
 */
export const VALIDATION_PATH_PREFIXES = [
  "/.well-known/pki-validation/",
  "/.well-known/acme-challenge/",
  "/.well-known/cf-custom-hostname-challenge/",
] as const;

export const isValidationPath = (pathname: string): boolean => VALIDATION_PATH_PREFIXES.some((p) => pathname.startsWith(p));

function json(body: unknown, status: number): Response {
  const response = new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
  response.headers.set("x-relay", "1");
  return response;
}

/**
 * Copy a response into a new mutable one and add `x-relay: 1` (R5).
 *
 * Responses returned by `fetch()` have immutable headers in Workers, so
 * `response.headers.set` throws. `new Response(body, response)` is the
 * documented way to get a mutable copy; it streams the body (no buffering),
 * keeps every upstream header (including Convex CORS headers) and, in workerd,
 * carries over `webSocket` so 101 upgrade responses keep working. That 101
 * behaviour is asserted in test/handle.test.ts, not just assumed.
 */
function withRelayHeader(response: Response): Response {
  const copy = new Response(response.body, response);
  copy.headers.set("x-relay", "1");
  return copy;
}

/**
 * Pure relay handler. Uses only Web-standard APIs (PRD 7.3). Never logs
 * request bodies or headers (R7); it does not log at all.
 */
export async function handle(
  request: Request,
  resolve: Resolve,
  options: HandleOptions = {},
): Promise<Response> {
  const doFetch = options.fetch ?? ((r: Request) => fetch(r));
  const url = new URL(request.url);
  const host = url.hostname;

  // Certificate / hostname validation is answered by Cloudflare's edge, never by Convex (see VALIDATION_PATH_PREFIXES).
  if (isValidationPath(url.pathname)) return doFetch(request);

  let target: Target | null;
  try {
    target = await resolve(host);
  } catch {
    return json({ error: "resolve_failed" }, 502);
  }
  // Defence in depth: re-validate whatever the resolver returned.
  const validated = target === null ? null : parseTarget(target.origin);
  if (target !== null && validated === null) {
    return json({ error: "invalid_target" }, 502);
  }

  if (url.pathname === HEALTH_PATH) {
    return json({ ok: true, host, routed: validated !== null }, 200);
  }

  if (validated === null) {
    if (options.passthroughUnknown && (options.passthroughHost === undefined || options.passthroughHost(host))) return doFetch(request);
    return json({ error: "unknown_host" }, 404);
  }

  // Build the upstream URL by assigning pathname/search to the target origin.
  // Do NOT use `new URL(path, origin)`: a path like `//evil.example/x` would be
  // parsed as protocol-relative and replace the host.
  const upstream = new URL(validated.origin);
  upstream.pathname = url.pathname;
  upstream.search = url.search;
  if (upstream.origin !== validated.origin) {
    return json({ error: "invalid_target" }, 502);
  }

  let response: Response;
  try {
    // Passing the original request as init keeps method, headers, body (streamed)
    // and any `Upgrade: websocket` header (R2, R3).
    response = await doFetch(new Request(upstream, request));
  } catch {
    return json({ error: "upstream_unreachable" }, 502);
  }
  return withRelayHeader(response);
}
