/**
 * "Real visitor IP" helpers (relay secret `CLIENT_IP_SECRETS`, see apps/relay/README.md). Pure functions only: the dashboard
 * never writes the Worker secret or a Convex env var, it only builds text for the owner to copy.
 */

/** Env var name the copied agent instructions tell the app to read. */
export const CLIENT_IP_ENV_VAR = "RELAY_CLIENT_IP_SECRET";
/** Headers the relay sets for opted-in hosts and paths (packages/relay-core/src/handle.ts). */
export const CLIENT_IP_HEADER = "x-qs-client-ip";
export const RELAY_SECRET_HEADER = "x-qs-relay-secret";
/** Debug path the instructions suggest when the owner lists none. */
export const DEFAULT_DEBUG_PATH = "/ip-debug";

const CONVEX_HOST = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.convex\.(site|cloud)$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function hostOf(input: string): string {
  let value = input.trim().toLowerCase();
  value = value.replace(/^[a-z]+:\/\//, "");
  value = value.split(/[/?#]/)[0] ?? "";
  return value.replace(/\.$/, "");
}

/**
 * The `.convex.site` host for a route target or a typed value: `https://x.convex.cloud` -> `x.convex.site`,
 * `x.convex.site` stays, a bare deployment name `x` -> `x.convex.site`. `null` when it is not a Convex address.
 */
export function siteHostFromTarget(target: string): string | null {
  const host = hostOf(target);
  if (LABEL.test(host)) return `${host}.convex.site`;
  const m = CONVEX_HOST.exec(host);
  return m ? `${m[1]}.convex.site` : null;
}

export type HostProblem = "empty" | "invalid" | "cloud";
export type HostCheck = { ok: true; host: string } | { ok: false; problem: HostProblem; suggestion: string | null };

/** Validate the "Convex site host" field. HTTP actions live on `.convex.site`, so a `.convex.cloud` host is refused with a suggestion. */
export function checkSiteHost(input: string): HostCheck {
  const host = hostOf(input);
  if (host === "") return { ok: false, problem: "empty", suggestion: null };
  const m = CONVEX_HOST.exec(host);
  if (!m) return { ok: false, problem: "invalid", suggestion: null };
  if (m[2] === "cloud") return { ok: false, problem: "cloud", suggestion: `${m[1]}.convex.site` };
  return { ok: true, host };
}

const PATH = /^\/[A-Za-z0-9\-._~!$&'()*+;=:@%/]*$/;

/** Paths typed one per line (or separated by commas/spaces). Exact paths starting with `/`, no query or fragment. Deduplicated, order kept. */
export function parsePaths(text: string): { paths: string[]; invalid: string[] } {
  const paths: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const p = raw.trim();
    if (p === "") continue;
    if (!PATH.test(p) || p.length > 200) {
      if (!invalid.includes(p)) invalid.push(p);
    } else if (!paths.includes(p)) {
      paths.push(p);
    }
  }
  return { paths, invalid };
}

/** Letters, digits, `-` and `_`: valid as a header value for the relay and safe to paste into a shell command. */
const SECRET = /^[A-Za-z0-9_-]+$/;
export const MIN_SECRET_LENGTH = 32;

export type SecretProblem = "empty" | "chars" | "short";
export function checkSecret(secret: string): SecretProblem | null {
  if (secret === "") return "empty";
  if (!SECRET.test(secret)) return "chars";
  if (secret.length < MIN_SECRET_LENGTH) return "short";
  return null;
}

/** 32 random bytes as 64 hex characters (Web Crypto). */
export function generateSecret(bytes = 32, random: (a: Uint8Array) => Uint8Array = (a) => crypto.getRandomValues(a)): string {
  const buf = random(new Uint8Array(bytes));
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * This host's entry for the relay secret `CLIENT_IP_SECRETS`, as one line of JSON (`wrangler secret put` reads a single line).
 * It is a whole object with one key; the owner merges it with the entries already there.
 */
export function buildClientIpEntry(host: string, secret: string, paths: readonly string[]): string {
  return JSON.stringify({ [host]: { secret, paths: [...paths] } });
}

/** The Convex command that stores the same secret on the app's dev deployment. */
export function convexEnvCommand(secret: string, envVar = CLIENT_IP_ENV_VAR): string {
  return `npx convex env set ${envVar} ${secret}`;
}

/** The debug path the instructions use: the first listed path with "debug" in it, else the default. */
export function debugPathFor(paths: readonly string[]): string {
  return paths.find((p) => p.toLowerCase().includes("debug")) ?? DEFAULT_DEBUG_PATH;
}

export interface AgentPromptInput {
  /** The app's Convex site host, e.g. `happy-cat-123.convex.site`. */
  host: string;
  /** Paths that get the headers (may be empty: the agent then finds them). */
  paths: readonly string[];
  /** The relay's `.site` hostnames for this app (empty: a placeholder is used). */
  relayHosts: readonly string[];
  envVar?: string;
}

/**
 * Generic instructions for a coding agent working in the app's repo. Never takes or contains the secret:
 * the owner sets the value themselves.
 */
export function buildAgentPrompt({ host, paths, relayHosts, envVar = CLIENT_IP_ENV_VAR }: AgentPromptInput): string {
  const debugPath = debugPathFor(paths);
  const relay = relayHosts.length > 0 ? relayHosts.map((h) => `https://${h}`) : ["https://<your-relay-site-address>"];
  const relayMain = relay[0]!;
  const pathLine =
    paths.length > 0
      ? paths.join(", ")
      : `none chosen yet. Find the HTTP action paths that read the client IP, list them for the user, and remind them to add them (and ${debugPath}) to the relay entry.`;
  const debugListed = paths.includes(debugPath);
  return `Goal: let this Convex app see each visitor's real IP when requests come through the Convex relay (a Cloudflare Worker in front of Convex).

Why: behind the relay, Convex sees the relay's address, not the visitor's. Every visitor looks like one person, so per-IP limits and rate limits do not work.

How the relay helps: for the paths below only (never WebSockets), the relay removes any copy a client sent and then adds two headers:
- ${CLIENT_IP_HEADER}: the visitor's IP
- ${RELAY_SECRET_HEADER}: a shared secret
Anyone can call ${host} directly and send these headers too, so the IP may only be trusted when the secret matches.

Details:
- Convex HTTP host (the deployment the relay points at): ${host}
- Paths that get the headers (exact match): ${pathLine}
- Env var that holds the secret: ${envVar}
- Relay address(es) to test with: ${relay.join(", ")}
- The user sets the secret value. Never invent, print, log, commit or echo a secret value, and never return the ${RELAY_SECRET_HEADER} header.

Steps:
1. Find where the app reads the client IP in Convex HTTP actions: search the convex/ folder for x-forwarded-for, cf-connecting-ip, x-real-ip and httpAction. If nothing reads an IP, tell the user and stop.
2. Put the IP logic in one helper used everywhere it is needed. Add this rule before the existing logic:
   - Read process.env.${envVar}. If it is unset or empty, skip this rule (behaviour unchanged).
   - Trust ${CLIENT_IP_HEADER} only when ${RELAY_SECRET_HEADER} equals that env var, compared in constant time (encode both, loop to the longer length, no early exit, lengths must match).
   - Accept the value only if, after trimming, it is a plain IPv4 or IPv6 literal (no port, brackets, zone id, list or spaces; at most 45 characters).
   - In every other case use the existing logic exactly as it is today.
3. Add unit tests for the helper: matching secret returns ${CLIENT_IP_HEADER}; wrong secret, missing secret header, a garbage IP (for example "1.2.3.4, 5.6.7.8", "[::1]:443", "evil") and no env var all return the old result. Run the app's typecheck and tests.
4. Debug route: use the app's dev-only route that shows the IP it sees, or add GET ${debugPath} that answers only on the dev deployment (for example only when an env var like IP_DEBUG=1 is set, 404 otherwise) with JSON { ip, relayHeaderPresent, secretConfigured, verified } and never the secret.${debugListed ? "" : ` ${debugPath} is not in the path list above: tell the user to add it to the relay entry.`}
5. Push the code to the DEV deployment only (npx convex dev --once). Ask the user to set the secret there themselves: npx convex env set ${envVar} <value from the relay dashboard>. If ${host} is not the dev deployment, ask the user which deployment to test on first. Ask before anything touches production (--prod).
6. When the user says the relay entry is live, test with curl (compare with curl -s https://api.ipify.org):
   a. curl -s ${relayMain}${debugPath} -> ip is the user's real IP, verified true.
   b. curl -s -H "${CLIENT_IP_HEADER}: 203.0.113.9" -H "${RELAY_SECRET_HEADER}: wrong" ${relayMain}${debugPath} -> still the real IP (the relay replaced the forged headers).
   c. curl -s -H "${CLIENT_IP_HEADER}: 203.0.113.9" -H "${RELAY_SECRET_HEADER}: wrong" https://${host}${debugPath} -> ip is NOT 203.0.113.9, verified false.
   d. curl -s https://${host}${debugPath} -> direct convex.site still works with the old logic.
7. Finish with a short summary (files changed, tests run, curl results) and 3 to 5 simple numbered steps for the user. Keep it short.
`;
}
