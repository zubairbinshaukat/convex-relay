import { handle, type HandleOptions } from "@convex-relay/relay-core";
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
  /**
   * Opt-in "real client IP" for chosen upstream hosts (a Worker secret, never a plain var). JSON map:
   * `{ "<name>.convex.site": { "secret": "...", "paths": ["/quota-token", "/contact"] } }`. For a request to a listed host and
   * path (not a WebSocket), the relay sends the visitor's IP as `x-qs-client-ip` and the secret as `x-qs-relay-secret`; the
   * Convex deployment trusts the IP only when it knows the same secret. Missing, empty or invalid JSON turns the feature off,
   * and every host and path not listed is forwarded exactly as before.
   */
  CLIENT_IP_SECRETS?: string;
}

/** One opted-in upstream host: the shared secret and the exact paths that get the headers. */
export interface ClientIpEntry {
  secret: string;
  paths: ReadonlySet<string>;
}

const HEADER_VALUE = /^[\x21-\x7e]+$/;

/** Parse `CLIENT_IP_SECRETS`. Anything unusable (not JSON, not an object, a bad entry) is skipped; never throws. */
export function parseClientIpSecrets(raw: string | undefined): ReadonlyMap<string, ClientIpEntry> {
  const map = new Map<string, ClientIpEntry>();
  if (raw === undefined || raw.trim() === "") return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return map;
  for (const [host, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) continue;
    const { secret, paths } = value as { secret?: unknown; paths?: unknown };
    if (typeof secret !== "string" || !HEADER_VALUE.test(secret)) continue;
    if (!Array.isArray(paths)) continue;
    const list = paths.filter((p): p is string => typeof p === "string" && p.startsWith("/"));
    if (list.length === 0) continue;
    map.set(host.trim().toLowerCase(), { secret, paths: new Set(list) });
  }
  return map;
}

// Parsed once per isolate and re-parsed only when the secret's raw text changes.
let cachedRaw: string | undefined;
let cachedEntries: ReadonlyMap<string, ClientIpEntry> = new Map();
function clientIpEntries(raw: string | undefined): ReadonlyMap<string, ClientIpEntry> {
  if (raw !== cachedRaw) {
    cachedEntries = parseClientIpSecrets(raw);
    cachedRaw = raw;
  }
  return cachedEntries;
}

const IP_TEXT = /^[0-9a-fA-F:.]{2,45}$/;

/** Class E, 240.0.0.0/4: what Cloudflare's Pseudo IPv4 puts in `cf-connecting-ip` for a visitor who really has IPv6. */
const isClassE = (ip: string): boolean => /^\d+\./.test(ip) && Number.parseInt(ip, 10) >= 240;

/** The visitor's IP as Cloudflare saw it, or null. */
export function visitorIp(headers: Headers): string | null {
  const v4 = headers.get("cf-connecting-ip")?.trim() ?? "";
  const v6 = headers.get("cf-connecting-ipv6")?.trim() ?? "";
  const pick = isClassE(v4) && IP_TEXT.test(v6) ? v6 : v4;
  return IP_TEXT.test(pick) ? pick : null;
}

/**
 * The `upstreamHeaders` callback, or `undefined` when no host is configured, in which case `handle` gets no such option at all.
 * Returns `null` (request untouched) for hosts not in the map, WebSocket upgrades and unlisted paths; for a listed host and
 * path returns the two headers, or `{}` (clear only, no secret) when no IP is known. Never logs.
 */
export function clientIpHeaders(raw: string | undefined): HandleOptions["upstreamHeaders"] | undefined {
  const entries = clientIpEntries(raw);
  if (entries.size === 0) return undefined;
  return (upstreamHost, request, url) => {
    const entry = entries.get(upstreamHost.toLowerCase());
    if (entry === undefined) return null;
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return null;
    if (!entry.paths.has(url.pathname)) return null;
    const ip = visitorIp(request.headers);
    if (ip === null) return {};
    return { "x-qs-client-ip": ip, "x-qs-relay-secret": entry.secret };
  };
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
    const upstreamHeaders = clientIpHeaders(env.CLIENT_IP_SECRETS);
    return handle(request, (host) => lookup(env.RELAY_ROUTES, host), {
      passthroughUnknown: env.PASSTHROUGH_UNKNOWN?.toLowerCase() === "true",
      ...(passthroughHost === undefined ? {} : { passthroughHost }),
      ...(upstreamHeaders === undefined ? {} : { upstreamHeaders }),
    });
  },
};
