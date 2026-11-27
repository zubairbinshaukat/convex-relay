import { CfApiError, type CfClient, type FallbackOrigin, type WorkersRoute } from "@convex-relay/cf-client";
import type { HostZoneSetupResponse, SetupCheckDto, SetupCheckState, SetupStep } from "@convex-relay/shared";

/*
 * Host zone setup status (PRD F4). READ-ONLY: this module only reads from Cloudflare. The one-time setup of the host
 * zone (enable Custom Hostnames, DNS record, fallback origin, Workers route, ECH) stays an owner action: some of it
 * needs payment details, and a wrong fallback origin or route would take down the zone's own sites. The admin lists
 * the exact values to type instead (`steps`). Sources: docs/cloudflare-for-saas-notes.md.
 */

const FALLBACK_LABEL = "saas";
const SAMPLE_LABEL = "relay-check";

export interface SetupInput {
  hostZoneId: string;
  hostZoneName: string;
  /** The proxy base of the external domain (`proxy.example.com`): apps are `<app>.<proxyBase>`. */
  proxyBase: string;
  /** Hostnames of existing routes on this base: the route check covers all of them, not just a sample. */
  hostnames: string[];
  /** `RELAY_WORKER_NAME`. */
  relayService: string;
}

// ---------------------------------------------------------------------------
// Workers route patterns (https://developers.cloudflare.com/workers/configuration/routing/routes/)
// ---------------------------------------------------------------------------

const escapeRegex = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
const wildcard = (s: string): RegExp => new RegExp(`^${s.split("*").map(escapeRegex).join(".*")}$`, "i");

function splitPattern(pattern: string): { host: string; path: string } {
  const bare = pattern.replace(/^https?:\/\//i, "");
  const slash = bare.indexOf("/");
  return slash < 0 ? { host: bare, path: "/" } : { host: bare.slice(0, slash), path: bare.slice(slash) };
}

/** True when the route pattern would match `https://<host>/`. Only `*` is an operator; scheme is optional. */
export function routeMatches(pattern: string, host: string): boolean {
  const p = splitPattern(pattern);
  return wildcard(p.host).test(host) && wildcard(p.path).test("/");
}

/** More specific patterns win (Cloudflare): more literal host characters first, then more literal path characters. */
export const specificity = (pattern: string): number => {
  const p = splitPattern(pattern);
  return p.host.replace(/\*/g, "").length * 1000 + p.path.replace(/\*/g, "").length;
};

export type RouteCoverage = { covered: true; pattern: string } | { covered: false; reason: string };

/** Which route handles `host`: the most specific matching one. Covered only when that route runs the relay. */
export function coverage(routes: WorkersRoute[], host: string, relayService: string): RouteCoverage {
  const matching = routes.filter((r) => routeMatches(r.pattern, host)).sort((a, b) => specificity(b.pattern) - specificity(a.pattern));
  const winner = matching[0];
  if (winner === undefined) return { covered: false, reason: `No Workers route matches ${host}.` };
  if (winner.script === null) return { covered: false, reason: `The route ${winner.pattern} has no Worker, which switches Workers off for ${host}.` };
  if (winner.script !== relayService) return { covered: false, reason: `The route ${winner.pattern} sends ${host} to the Worker "${winner.script}", not to "${relayService}".` };
  return { covered: true, pattern: winner.pattern };
}

// ---------------------------------------------------------------------------
// the checks
// ---------------------------------------------------------------------------

type Outcome<T> = { ok: true; value: T } | { ok: false; error: CfApiError | Error };

async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error("unknown") };
  }
}

const code = (error: Error): string => (error instanceof CfApiError ? error.code : "unknown");
const failedRead = (what: string, error: Error): string => `Could not read ${what} from Cloudflare (${code(error)}).`;

const README = (step: number): string => `external-domains-step-${step}`;

const check = (id: SetupCheckDto["id"], label: string, state: SetupCheckState, detail: string | null, fix: string | null, readme: string | null, required = true): SetupCheckDto => ({
  id,
  label,
  state,
  detail,
  fix,
  readme,
  required,
});

export function fallbackName(hostZoneName: string): string {
  return `${FALLBACK_LABEL}.${hostZoneName}`;
}

/** The route the setup recommends: one narrow pattern for the whole proxy base. */
export const relayPatternFor = (proxyBase: string): string => `*.${proxyBase}/*`;

function steps(input: SetupInput, fallback: string): SetupStep[] {
  const zone = input.hostZoneName;
  return [
    {
      id: "enable",
      title: "Turn on Custom Hostnames for the host zone",
      detail: `Cloudflare dashboard > ${zone} > SSL/TLS > Custom Hostnames > Enable. Cloudflare asks for payment details even though the first 100 hostnames are free (extra ones cost $0.10 each; check the current price on Cloudflare's plans page).`,
      values: [],
    },
    {
      id: "dns",
      title: "Add the placeholder DNS record",
      detail: `Cloudflare dashboard > ${zone} > DNS > Records > Add record. It points nowhere on purpose: the relay answers every request before it reaches an origin.`,
      values: [
        { label: "Type", value: "AAAA" },
        { label: "Name", value: FALLBACK_LABEL },
        { label: "IPv6 address", value: "100::" },
        { label: "Proxy status", value: "Proxied (orange cloud)" },
      ],
    },
    {
      id: "fallback",
      title: "Set the fallback origin",
      detail: "SSL/TLS > Custom Hostnames > Fallback Origin. Wait until its status says Active (about a minute).",
      values: [{ label: "Fallback origin", value: fallback }],
    },
    {
      id: "route",
      title: "Send custom hostname traffic to the relay",
      detail: `The admin creates this route itself when you add the domain, and deletes it when you remove the domain (press Recreate route on the Domains screen if it is missing). To do it by hand: Workers & Pages > ${input.relayService} > Settings > Domains & Routes > Add > Route (or ${zone} > Workers Routes). If Cloudflare refuses a pattern outside the zone, add one route per hostname instead (for example quiz.${input.proxyBase}/*), or the catch-all */* together with the relay variables PASSTHROUGH_UNKNOWN=true and PASSTHROUGH_ZONE=${zone}.`,
      values: [
        { label: "Route", value: relayPatternFor(input.proxyBase) },
        { label: "Worker", value: input.relayService },
        { label: "Zone", value: zone },
      ],
    },
    {
      id: "ech",
      title: "Keep ECH off on the host zone",
      detail: `The CNAME you give your DNS provider leads to ${fallback}, so browsers read ITS DNS answer. With ECH on for ${zone} they use ECH and networks that block it cut them off. Use Turn off ECH on the Domains screen.`,
      values: [],
    },
    {
      id: "token",
      title: "Give the API token the SSL permission",
      detail: `Cloudflare dashboard > My Profile > API Tokens > edit the token > add Zone > SSL and Certificates > Edit, with ${zone} among the zone resources.`,
      values: [{ label: "Permission", value: "Zone > SSL and Certificates > Edit" }],
    },
  ];
}

/** Read the state of the host zone and report every prerequisite. Never changes anything. */
export async function readHostZoneSetup(client: CfClient, input: SetupInput): Promise<HostZoneSetupResponse> {
  const zoneId = input.hostZoneId;
  const [listed, fallbackRead, routesRead, echRead] = await Promise.all([
    attempt(() => client.listCustomHostnames(zoneId, { perPage: 5 })),
    attempt(() => client.getFallbackOrigin(zoneId)),
    attempt(() => client.listWorkersRoutes(zoneId)),
    attempt(() => client.getEch(zoneId)),
  ]);

  const fallback: FallbackOrigin | null = fallbackRead.ok ? fallbackRead.value : null;
  // The placeholder record behind the fallback origin, when it lives in this zone.
  let recordRead: Outcome<{ found: boolean; proxied: boolean | null; type: string | null }> | null = null;
  if (fallback !== null && (fallback.origin === input.hostZoneName || fallback.origin.endsWith(`.${input.hostZoneName}`))) {
    const origin = fallback.origin;
    recordRead = await attempt(async () => {
      const records = (await client.listDnsRecords({ zoneId, name: origin })).filter((r) => r.name.toLowerCase() === origin.toLowerCase());
      const address = records.find((r) => r.type === "A" || r.type === "AAAA" || r.type === "CNAME");
      return { found: records.length > 0, proxied: address?.proxied ?? null, type: address?.type ?? null };
    });
  }

  const checks: SetupCheckDto[] = [];
  const sslFix = "Add Zone > SSL and Certificates > Edit to the API token, with the host zone among its zone resources.";

  // 1. token permission
  if (listed.ok || (!listed.ok && listed.error instanceof CfApiError && listed.error.code === "custom_hostnames_not_enabled")) {
    checks.push(check("token_permission", "API token may manage custom hostnames", "pass", "Cloudflare accepted the read test. Creating hostnames needs Edit; the first route you add confirms it.", null, README(6)));
  } else if (!listed.ok && listed.error instanceof CfApiError && listed.error.isMissingPermission) {
    checks.push(check("token_permission", "API token may manage custom hostnames", "fail", `Cloudflare refused the request: the token lacks ${listed.error.missingPermissions.join(" and ") || "SSL and Certificates"}.`, sslFix, README(6)));
  } else {
    checks.push(check("token_permission", "API token may manage custom hostnames", "unknown", !listed.ok ? failedRead("the custom hostnames", listed.error) : null, "Try again in a moment.", README(6)));
  }

  // 2. Custom Hostnames enabled
  if (listed.ok) {
    checks.push(check("custom_hostnames_enabled", "Custom Hostnames is turned on", "pass", null, null, README(1)));
  } else if (listed.error instanceof CfApiError && listed.error.code === "custom_hostnames_not_enabled") {
    checks.push(
      check(
        "custom_hostnames_enabled",
        "Custom Hostnames is turned on",
        "fail",
        "Cloudflare says no custom hostname quota is allocated to this zone, which is what a zone without Custom Hostnames answers.",
        `In the Cloudflare dashboard open ${input.hostZoneName} > SSL/TLS > Custom Hostnames and press Enable. Cloudflare asks for payment details; the first 100 hostnames are free.`,
        README(1),
      ),
    );
  } else {
    checks.push(check("custom_hostnames_enabled", "Custom Hostnames is turned on", "unknown", failedRead("the custom hostnames", listed.error), "Fix the token permission first, then check again.", README(1)));
  }

  // 3. fallback origin
  if (!fallbackRead.ok) {
    checks.push(check("fallback_origin", "Fallback origin is set and active", "unknown", failedRead("the fallback origin", fallbackRead.error), "Turn on Custom Hostnames and fix the token permission first.", README(3)));
  } else if (fallback === null) {
    checks.push(
      check("fallback_origin", "Fallback origin is set and active", "fail", "No fallback origin is set on the host zone.", `Set ${fallbackName(input.hostZoneName)} as the fallback origin (SSL/TLS > Custom Hostnames > Fallback Origin).`, README(3)),
    );
  } else if (fallback.status === "active") {
    checks.push(check("fallback_origin", "Fallback origin is set and active", "pass", `Customers point their CNAME at ${fallback.origin}.`, null, README(3)));
  } else if (fallback.status === "pending_deployment" || fallback.status === "initializing") {
    checks.push(
      check("fallback_origin", "Fallback origin is set and active", "warn", `${fallback.origin} is ${fallback.status.replace(/_/g, " ")}${fallback.errors[0] ? `: ${fallback.errors[0]}` : ""}.`, "Wait a minute and check again. If it stays pending, make sure its DNS record is proxied (orange cloud).", README(3)),
    );
  } else {
    checks.push(
      check("fallback_origin", "Fallback origin is set and active", "fail", `${fallback.origin} is ${fallback.status.replace(/_/g, " ")}${fallback.errors[0] ? `: ${fallback.errors[0]}` : ""}.`, "Make sure the DNS record behind the fallback origin exists and is proxied, then set the fallback origin again.", README(3)),
    );
  }

  // 4. placeholder record
  if (fallback === null) {
    checks.push(check("fallback_record", "Placeholder DNS record is proxied", "unknown", "There is no fallback origin to look the record up for yet.", null, README(2)));
  } else if (recordRead === null) {
    checks.push(check("fallback_record", "Placeholder DNS record is proxied", "warn", `${fallback.origin} is not inside ${input.hostZoneName}, so the admin cannot look at its record.`, "Make sure it is a proxied A, AAAA or CNAME record.", README(2)));
  } else if (!recordRead.ok) {
    checks.push(check("fallback_record", "Placeholder DNS record is proxied", "unknown", failedRead("the DNS record", recordRead.error), "Check the token has Zone > DNS permission.", README(2)));
  } else if (!recordRead.value.found) {
    checks.push(
      check("fallback_record", "Placeholder DNS record is proxied", "fail", `There is no DNS record named ${fallback.origin}.`, `Add a proxied AAAA record: name ${FALLBACK_LABEL}, IPv6 address 100::, Proxy status Proxied.`, README(2)),
    );
  } else if (recordRead.value.proxied === false) {
    checks.push(check("fallback_record", "Placeholder DNS record is proxied", "fail", `${fallback.origin} exists but is not proxied.`, "Edit the record and turn the Proxy status on (orange cloud). Cloudflare only routes custom hostnames to a proxied record.", README(2)));
  } else {
    checks.push(check("fallback_record", "Placeholder DNS record is proxied", "pass", `${recordRead.value.type ?? "Record"} ${fallback.origin} is proxied.`, null, README(2)));
  }

  // 5. relay route
  const pattern = relayPatternFor(input.proxyBase);
  if (!routesRead.ok) {
    checks.push(check("relay_route", "Relay Worker receives custom hostname traffic", "unknown", failedRead("the Workers routes", routesRead.error), "Check the token has Zone > Workers Routes permission.", README(4)));
  } else {
    const targets = input.hostnames.length > 0 ? input.hostnames : [`${SAMPLE_LABEL}.${input.proxyBase}`];
    const results = targets.map((host) => ({ host, result: coverage(routesRead.value, host, input.relayService) }));
    const missing = results.find((r) => !r.result.covered);
    if (missing === undefined) {
      const first = results[0]!.result;
      checks.push(check("relay_route", "Relay Worker receives custom hostname traffic", "pass", `${first.covered ? first.pattern : ""} sends ${targets.length > 1 ? `these ${targets.length} hostnames` : targets[0]} to ${input.relayService}.`, null, README(4)));
    } else {
      checks.push(
        check(
          "relay_route",
          "Relay Worker receives custom hostname traffic",
          "fail",
          missing.result.covered ? null : missing.result.reason,
          `Press Recreate route on the Domains screen (the admin then creates ${pattern} for the Worker ${input.relayService} on ${input.hostZoneName}), or add it by hand in Workers & Pages > ${input.relayService} > Settings > Domains & Routes. Without it the hostnames reach Cloudflare but the relay never sees them.`,
          README(4),
        ),
      );
    }
  }

  // 6. ECH of the host zone (E10, E24)
  if (!echRead.ok) {
    checks.push(check("host_zone_ech", "ECH is off for the host zone", "unknown", failedRead("the ECH setting", echRead.error), null, README(5), false));
  } else if (echRead.value === "on") {
    checks.push(
      check(
        "host_zone_ech",
        "ECH is off for the host zone",
        "warn",
        `ECH is on for ${input.hostZoneName}. Your CNAME leads to ${fallback?.origin ?? fallbackName(input.hostZoneName)}, so browsers read ITS DNS answer and use ECH; networks that block ECH cut them off.`,
        `Press Turn off ECH for ${input.hostZoneName} on the Domains screen.`,
        README(5),
        false,
      ),
    );
  } else {
    checks.push(check("host_zone_ech", "ECH is off for the host zone", "pass", null, null, README(5), false));
  }

  const fallbackValue = fallback?.origin ?? fallbackName(input.hostZoneName);
  return {
    hostZoneId: zoneId,
    hostZoneName: input.hostZoneName,
    proxyBase: input.proxyBase,
    ready: checks.every((c) => !c.required || c.state === "pass"),
    checks,
    steps: steps(input, fallbackValue),
    relayPattern: pattern,
    fallbackOrigin: fallback?.origin ?? null,
    checkedAt: new Date().toISOString(),
  };
}
