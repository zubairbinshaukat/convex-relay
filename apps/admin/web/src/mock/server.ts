/**
 * In-repo mock of the admin API: every endpoint the dashboard uses, with the failure cases of the PRD (E1-E25),
 * so the UI can be developed, demoed and tested without a backend or a Cloudflare account. It speaks through
 * the same `fetch` interface as the real API: install it with `installMock()` (browser, VITE_MOCK=1) or pass
 * `server.fetch` to `vi.stubGlobal("fetch", ...)` in tests.
 *
 * It answers with EXACTLY the shapes of the real API. Every successful answer is run through the schema of
 * `@convex-relay/shared` (`parseExact`: unknown or missing fields throw), the same schemas the dashboard parses
 * live responses with and the Worker's contract tests check the real handlers against. The mock also follows
 * the real rules that shape the UI: a route only leaves `pending_cert` when a check runs, `expectedUpdatedAt`
 * tokens are required for edits (409 `conflict`), error codes and details are the real ones.
 * One thing goes beyond the real API: `lastSeen` (E25, always `null` on the real server). External domains (Mode B)
 * are simulated with a tiny Cloudflare for SaaS: checks advance the custom hostname from pending to active.
 *
 * Magic inputs for demos and tests:
 *   login: user `demo`, password `demo-password-123`, code `123456` or recovery code `ABCD-EFGH-JKLM-NPQR`
 *   setup token: `demo-setup-token-0123456789abcdef`, setup confirmation code `123456`
 *   name `taken`         -> 409 hostname_taken (E2)
 *   name `dnsrecord`     -> 409 dns_record_exists (E3)
 *   name `ratelimit`     -> 429 rate_limited (E13)
 *   deployment `*-000`   -> probe fails (E6); creating it needs saveAnyway
 */
import {
  MAX_ALIASES_PER_DEPLOYMENT,
  PROPAGATION_NOTE,
  auditQuerySchema,
  authStatusSchema,
  buildEnvLines,
  buildClientIpSecretsJson,
  buildHostnamePair,
  clientIpAppliedRequestSchema,
  clientIpApplyRelayRequestSchema,
  clientIpCreateRequestSchema,
  clientIpImportRequestSchema,
  clientIpImportResponseSchema,
  clientIpListResponseSchema,
  clientIpPatchRequestSchema,
  clientIpRotateRequestSchema,
  parseClientIpSecretsImport,
  convexUrls,
  deploymentCreateResponseSchema,
  deploymentDeleteResponseSchema,
  deploymentDetailResponseSchema,
  deploymentListResponseSchema,
  deploymentPatchResponseSchema,
  auditListResponseSchema,
  echOffResponseSchema,
  exportDocumentSchema,
  externalDomainCreateResponseSchema,
  externalDomainDeleteResponseSchema,
  externalDomainListResponseSchema,
  externalDomainRouteResponseSchema,
  healthResponseSchema,
  hostZoneSetupResponseSchema,
  hostnameAddResponseSchema,
  hostnameRemoveResponseSchema,
  importApplyResponseSchema,
  importDocumentSchema,
  importDryRunResponseSchema,
  isValidHostname,
  loginResponseSchema,
  meResponseSchema,
  okResponseSchema,
  parseDeploymentInput,
  parseExact,
  primaryPatchResponseSchema,
  probeResponseSchema,
  resolveExternalDomain,
  routeCheckResponseSchema,
  routeDetailResponseSchema,
  routePatchResponseSchema,
  setupFinishResponseSchema,
  setupStartResponseSchema,
  zoneListResponseSchema,
  zonePatchResponseSchema,
} from "@convex-relay/shared";
import type {
  ApiWarning,
  ClientIpConfigDto,
  ClientIpImportResult,
  ClientIpListResponse,
  AuditEntryDto,
  CheckItem,
  DeploymentDto,
  DeploymentHostnameDto,
  DnsRecordDto,
  DnsRecordsCard,
  DnsReminderRecord,
  ExternalDomainDto,
  HostZoneSetupResponse,
  SetupCheckDto,
  ImportItem,
  ImportResult,
  RouteDto,
  RouteStatus,
  ZoneSummary,
} from "@convex-relay/shared";
import type { ZodType } from "zod";
import { worstStatus } from "../lib/hostnames";
type ExternalDomain = ExternalDomainDto;

export type Scenario = "demo" | "setup" | "fresh";

export interface MockOptions {
  scenario?: Scenario;
  /** Artificial latency per request, in ms. 0 in tests. */
  latency?: number;
  /** Seconds a new Mode A route waits for its certificate: the first check after that makes it `active`. */
  certSeconds?: number;
  /** Where to persist state (browser: sessionStorage so a reload keeps the demo). Omit in tests. */
  storage?: Storage | undefined;
  now?: () => number;
}

export const DEMO = {
  username: "demo",
  password: "demo-password-123",
  code: "123456",
  recoveryCode: "ABCD-EFGH-JKLM-NPQR",
  setupToken: "demo-setup-token-0123456789abcdef",
  totpSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
};

interface MockZone {
  id: string;
  name: string;
  status: string | null;
  domainId: string | null;
  enabled: boolean;
  proxyBase: string;
  ech: "on" | "off";
  missing: boolean;
  updatedAt: string | null;
}

/** A stored route: the API's `RouteDto` plus what only the mock needs. */
interface MockRoute extends RouteDto {
  /** The route belongs to the primary hostname of its deployment (set on its main and its `.site` route). */
  isPrimary: boolean;
  /** E25: when the relay last served this hostname (the real API reports `lastSeen: null`). */
  lastSeenAt: string | null;
  /** ms epoch when the Cloudflare resource was created: a certificate needs `certSeconds` from here. */
  provisionedAtMs: number;
  /** For external domains: how many checks happened (records verify as this grows). */
  polls: number;
  /** Seeded routes can be pinned to a status. */
  pinned?: RouteStatus;
  checkedMs: number | null;
}

interface MockState {
  admin: { username: string; password: string } | null;
  session: boolean;
  failedLogins: number;
  lockedUntil: number;
  setupTicket: string | null;
  zones: MockZone[];
  external: ExternalDomain[];
  routes: MockRoute[];
  audit: AuditEntryDto[];
  nextAuditId: number;
  seq: number;
  /** Real visitor IP: the saved CLIENT_IP_SECRETS entries (secrets in clear: this is a demo). */
  clientIp: MockClientIp;
}

interface MockClientIpConfig {
  id: string;
  siteHost: string;
  deploymentGroup: string | null;
  paths: string[];
  secret: string;
  secretSetAt: string;
  createdAt: string;
  updatedAt: string;
}

interface MockClientIp {
  configs: MockClientIpConfig[];
  appliedVersion: string | null;
  appliedAt: string | null;
  changedAt: string | null;
}

const emptyClientIp = (): MockClientIp => ({ configs: [], appliedVersion: null, appliedAt: null, changedAt: null });

/** Stand-in for the server's keyed hash: any change to the combined value gives a new version. */
function mockVersion(json: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < json.length; i += 1) h = Math.imul(h ^ json.charCodeAt(i), 0x01000193) >>> 0;
  return `v${h.toString(16).padStart(8, "0")}`;
}

const combinedOf = (configs: MockClientIpConfig[]): string => buildClientIpSecretsJson(configs);

const iso = (ms: number) => new Date(ms).toISOString();
const hex = (n: number) => (0x10000000 + n * 7919).toString(16).padStart(32, "0").slice(-32);

function zoneRow(id: string, name: string, over: Partial<MockZone> = {}): MockZone {
  return { id, name, status: "active", domainId: null, enabled: false, proxyBase: `proxy.${name}`, ech: "off", missing: false, updatedAt: null, ...over };
}

function seed(scenario: Scenario, nowMs: number): MockState {
  const hour = 3_600_000;
  const state: MockState = {
    admin: scenario === "setup" ? null : { username: DEMO.username, password: DEMO.password },
    session: false,
    failedLogins: 0,
    lockedUntil: 0,
    setupTicket: null,
    zones: [],
    external: [],
    routes: [],
    audit: [],
    nextAuditId: 1,
    seq: 100,
    clientIp: emptyClientIp(),
  };

  if (scenario === "fresh") {
    state.zones = [
      zoneRow(hex(1), "example.com", { ech: "on" }),
      zoneRow(hex(2), "example.net", { ech: "on" }),
    ];
    return state;
  }

  state.zones = [
    zoneRow(hex(1), "example.com", { domainId: "dom-main", enabled: true, updatedAt: iso(nowMs - 40 * hour) }),
    zoneRow(hex(2), "example.net", { domainId: "dom-net", enabled: true, ech: "on", proxyBase: "relay.example.net", updatedAt: iso(nowMs - 30 * hour) }),
    zoneRow(hex(3), "newzone.io", { ech: "on" }),
    zoneRow(hex(4), "oldsite.example", { domainId: "dom-old", enabled: true, missing: true, status: null, updatedAt: iso(nowMs - 90 * hour) }),
  ];

  const route = (
    n: number,
    over: Partial<MockRoute> & Pick<MockRoute, "hostname" | "kind" | "target" | "domainName" | "deploymentGroup" | "domainId">,
  ): MockRoute => ({
    id: `rt-${n}`,
    projectLabel: null,
    enabled: true,
    status: "active",
    statusDetail: null,
    lastCheckedAt: iso(nowMs - 12 * 60_000),
    cfResourceType: "workers_domain",
    cfResourceId: `wd-${n}`,
    isPrimary: false,
    lastSeenAt: iso(nowMs - 2 * 60_000),
    createdAt: iso(nowMs - 30 * hour),
    updatedAt: iso(nowMs - 30 * hour),
    provisionedAtMs: nowMs - 30 * hour,
    polls: 0,
    checkedMs: nowMs - 12 * 60_000,
    ...over,
  });
  state.external = [{ id: "ext-demo", name: "quizapp.example.org", proxyBase: "proxy.quizapp.example.org", hostZoneId: hex(1), hostZoneName: "example.com", routeCount: 0, route: { state: "present", pattern: "*.proxy.quizapp.example.org/*", id: "wr-demo", detail: null }, createdAt: iso(nowMs - 20 * hour), updatedAt: iso(nowMs - 20 * hour) }];
  state.routes = [
    // A storefront with two addresses: the primary one and an alias on a second domain.
    route(1, { hostname: "shop.proxy.example.com", kind: "cloud", target: "https://calm-otter-456.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-shop", projectLabel: "Storefront", isPrimary: true }),
    route(2, { hostname: "shop-site.proxy.example.com", kind: "site", target: "https://calm-otter-456.convex.site", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-shop", projectLabel: "Storefront", isPrimary: true }),
    // An alias of the same deployment on a domain whose ECH is on (E10, E24).
    route(3, { hostname: "shop.relay.example.net", kind: "cloud", target: "https://calm-otter-456.convex.cloud", domainName: "example.net", domainId: "dom-net", deploymentGroup: "grp-shop", projectLabel: "Storefront", lastSeenAt: iso(nowMs - 26 * hour) }),
    route(4, { hostname: "shop-site.relay.example.net", kind: "site", target: "https://calm-otter-456.convex.site", domainName: "example.net", domainId: "dom-net", deploymentGroup: "grp-shop", projectLabel: "Storefront" }),
    // Still getting its certificate: the first check after the demo has run for `certSeconds` makes it active.
    route(5, { hostname: "chat.proxy.example.com", kind: "cloud", target: "https://happy-animal-123.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-chat", projectLabel: "Team chat", isPrimary: true, status: "pending_cert", provisionedAtMs: nowMs - 5_000, createdAt: iso(nowMs - 5_000), updatedAt: iso(nowMs - 5_000), lastSeenAt: null, lastCheckedAt: null, checkedMs: null }),
    route(6, { hostname: "chat-site.proxy.example.com", kind: "site", target: "https://happy-animal-123.convex.site", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-chat", projectLabel: "Team chat", isPrimary: true, status: "pending_cert", provisionedAtMs: nowMs - 5_000, createdAt: iso(nowMs - 5_000), updatedAt: iso(nowMs - 5_000), lastSeenAt: null, lastCheckedAt: null, checkedMs: null }),
    // A healthy app without a webhook address.
    route(9, { hostname: "notes.proxy.example.com", kind: "cloud", target: "https://gentle-lark-318.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-notes", projectLabel: "Notes", isPrimary: true, lastSeenAt: iso(nowMs - 40 * 60_000) }),
    // A broken one (E7 left an error behind).
    route(7, { hostname: "habits.proxy.example.com", kind: "cloud", target: "https://quiet-otter-007.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-habits", projectLabel: "Habit tracker", isPrimary: true, pinned: "error", status: "error", statusDetail: "The Cloudflare hostname could not be attached. Delete this route and add it again.", lastSeenAt: null }),
    route(8, { hostname: "booking.proxy.example.com", kind: "cloud", target: "https://brave-fox-042.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-booking", projectLabel: "Booking page", isPrimary: true, enabled: false, pinned: "disabled", status: "disabled", statusDetail: "Paused by you (was active).", lastSeenAt: null }),
  ];
  // Real visitor IP: the storefront is set up and the relay has the value; a second entry belongs to no app here.
  state.clientIp.configs = [
    { id: "cip-shop", siteHost: "calm-otter-456.convex.site", deploymentGroup: "grp-shop", paths: ["/quota-token", "/ip-debug"], secret: "5d2b8f0c41e9a7363b1f9c0d8e2a4b6c7d1e3f5a9b0c2d4e6f8a1b3c5d7e9f02", secretSetAt: iso(nowMs - 20 * hour), createdAt: iso(nowMs - 20 * hour), updatedAt: iso(nowMs - 20 * hour) },
    { id: "cip-legacy", siteHost: "lonely-heron-111.convex.site", deploymentGroup: null, paths: ["/contact"], secret: "9a0e7c5b3d1f2e4a6c8b0d9f1e3a5c7b2d4f6e8a0c1b3d5f7e9a2c4b6d8f0e1a", secretSetAt: iso(nowMs - 60 * hour), createdAt: iso(nowMs - 60 * hour), updatedAt: iso(nowMs - 60 * hour) },
  ];
  state.clientIp.appliedVersion = mockVersion(combinedOf(state.clientIp.configs));
  state.clientIp.appliedAt = iso(nowMs - 19 * hour);
  state.clientIp.changedAt = iso(nowMs - 20 * hour);
  // Enough history to exercise "Load more" (page size 20). Actions are the ones the real API writes.
  const actions: [string, string | null, "ok" | "error", string | null][] = [
    ["auth.login", "demo", "ok", "totp"],
    ["deployment.create", "shop.proxy.example.com", "ok", null],
    ["zone.ech_off", "example.com", "ok", null],
    ["zone.update", "example.com", "ok", "updated enabled=true"],
    ["deployment.update", "shop.proxy.example.com", "ok", null],
    ["deployment.create", "habits.proxy.example.com", "error", "cloudflare_error"],
    ["auth.login", null, "error", "bad_code"],
  ];
  for (let i = 0; i < 46; i += 1) {
    const [action, subject, result, detail] = actions[i % actions.length]!;
    state.audit.unshift({
      id: state.nextAuditId++,
      at: iso(nowMs - (46 - i) * 55 * 60_000),
      actor: result === "error" && action === "auth.login" ? "anonymous" : DEMO.username,
      action,
      subject,
      result,
      detail,
    });
  }
  return state;
}

// ---------------------------------------------------------------------------

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

class HttpError {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly hint: string,
    readonly headers: Record<string, string> = {},
    readonly details?: Record<string, unknown>,
  ) {}
}
const fail = (status: number, code: string, message: string, hint: string, headers?: Record<string, string>, details?: Record<string, unknown>) =>
  new HttpError(status, code, message, hint, headers, details);

/** A handler answer with a status other than 200. */
class Reply {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

export interface MockServer {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  state: MockState;
  controls: {
    reset: (scenario?: Scenario) => void;
    expireSession: () => void;
    /** Another admin changed this route elsewhere: the next save with the old `updatedAt` conflicts (E14). */
    touchRoute: (id?: string) => string | null;
    turnEchOn: (zoneName?: string) => void;
    verifyAllRecords: () => void;
    /** The relay route of an external domain was deleted in the Cloudflare dashboard. */
    deleteExternalRoute: (domainName: string) => void;
    lockLogin: (seconds?: number) => void;
    failNext: (status: number, code: string) => void;
    /** The next deployment delete leaves its `.site` route behind: 502 `deployment_delete_incomplete` (a second delete finishes). */
    failNextDelete: () => void;
  };
}

const SITE_SUFFIX = "-site";
const MAX_IMPORT_UNITS = 40;

export function createMockServer(options: MockOptions = {}): MockServer {
  const now = options.now ?? (() => Date.now());
  const certMs = (options.certSeconds ?? 12) * 1000;
  const latency = options.latency ?? 0;
  let scenario: Scenario = options.scenario ?? "demo";
  let state = load() ?? seed(scenario, now());
  state.clientIp ??= emptyClientIp(); // a demo saved by an older version
  let forcedFailure: { status: number; code: string } | null = null;
  let failDelete = false;
  let lastStamp = 0;

  function load(): MockState | null {
    try {
      const raw = options.storage?.getItem("relay.mock.state");
      return raw ? (JSON.parse(raw) as MockState) : null;
    } catch {
      return null;
    }
  }
  function save() {
    try {
      options.storage?.setItem("relay.mock.state", JSON.stringify(state));
    } catch {
      /* ignore */
    }
  }

  /** A strictly increasing timestamp: every write gets a new `updatedAt`, as on the real server. */
  const stamp = () => {
    lastStamp = Math.max(now(), lastStamp + 1);
    return iso(lastStamp);
  };
  const nextId = (prefix: string) => `${prefix}-${state.seq++}`;
  const log = (action: string, subject: string | null, result: "ok" | "error" = "ok", detail: string | null = null, actor = state.admin?.username ?? "anonymous") => {
    state.audit.unshift({ id: state.nextAuditId++, at: iso(now()), actor, action, subject, result, detail });
  };

  // --- derived state -------------------------------------------------------

  const externalFor = (route: { domainId: string }): ExternalDomain | undefined => state.external.find((d) => d.id === route.domainId);
  const zoneFor = (route: { domainId: string }): MockZone | undefined => state.zones.find((z) => z.domainId === route.domainId);

  /**
   * The simulated Cloudflare for SaaS state of an external route, advanced by checks (`polls`): the hostname is seen
   * after 3 checks (the CNAME is "found"), the certificate is active after 5, and the relay answers after that.
   */
  function saasState(route: MockRoute) {
    const p = route.polls;
    return {
      hostnameStatus: p >= 3 ? "active" : "pending",
      sslStatus: p >= 5 ? "active" : p >= 3 ? "pending_issuance" : "pending_validation",
      verificationErrors: p >= 3 ? [] : ["custom hostname does not CNAME to this zone."],
    };
  }

  const hostZoneOf = (ext: ExternalDomain): MockZone | undefined => state.zones.find((z) => z.id === ext.hostZoneId);
  /** Only the first demo zone has the one-time Cloudflare for SaaS setup done; the others show the checklist. */
  const hostZoneReady = (zone: MockZone | undefined) => zone?.name === "example.com";

  function dnsCard(route: MockRoute): DnsRecordsCard | null {
    const ext = externalFor(route);
    if (!ext) return null;
    const s = saasState(route);
    const fallbackOrigin = `saas.${ext.hostZoneName}`;
    const active = s.hostnameStatus === "active";
    const records: DnsRecordDto[] = [
      {
        id: `${route.id}-cname`,
        purpose: "traffic",
        type: "CNAME",
        name: route.hostname,
        value: fallbackOrigin,
        status: active ? "verified" : "pending",
        required: true,
        detail: s.verificationErrors[0] ?? null,
      },
      {
        id: `${route.id}-ownership`,
        purpose: "ownership",
        type: "TXT",
        name: `_cf-custom-hostname.${route.hostname}`,
        value: "4f1f9d1b-6a0c-4d8e-9d73-0b1d5f7a2c11",
        status: active ? "verified" : "pending",
        required: false,
        detail: "Optional. Only needed to verify the hostname before the CNAME is in place (zero-downtime moves). Not needed for a new hostname.",
      },
    ];
    return {
      hostname: route.hostname,
      domain: ext.name,
      hostZoneName: ext.hostZoneName,
      fallbackOrigin,
      certificateMethod: "http",
      hostnameStatus: s.hostnameStatus,
      sslStatus: s.sslStatus,
      errors: s.verificationErrors,
      records,
    };
  }

  /** What a check finds out about a route (only `check` stores it: the server never promotes a route by itself). */
  function evaluate(route: MockRoute): { status: RouteStatus; detail: string | null } {
    if (route.pinned) return { status: route.pinned, detail: route.statusDetail };
    if (!route.enabled) return { status: "disabled", detail: route.statusDetail };
    if (externalFor(route)) {
      const s = saasState(route);
      if (s.hostnameStatus !== "active") return { status: "pending_dns", detail: s.verificationErrors[0] ?? "Waiting for the CNAME at your DNS provider." };
      return s.sslStatus === "active" ? { status: "active", detail: null } : { status: "pending_cert", detail: "The hostname is active; Cloudflare is issuing its certificate (usually a few minutes)." };
    }
    if (route.status === "pending_cert" && now() - route.provisionedAtMs < certMs) return { status: "pending_cert", detail: null };
    return { status: "active", detail: null };
  }
  const view = (route: MockRoute): RouteDto => ({
    id: route.id,
    hostname: route.hostname,
    kind: route.kind,
    target: route.target,
    enabled: route.enabled,
    status: route.status,
    statusDetail: route.statusDetail,
    lastCheckedAt: route.lastCheckedAt,
    projectLabel: route.projectLabel,
    deploymentGroup: route.deploymentGroup,
    domainId: route.domainId,
    domainName: route.domainName,
    cfResourceType: route.cfResourceType,
    cfResourceId: route.cfResourceId,
    createdAt: route.createdAt,
    updatedAt: route.updatedAt,
  });

  function partnerHost(r: { hostname: string; kind: "cloud" | "site" }): string {
    // `<name>.<base>` <-> `<name>-site.<base>`
    const [label, ...rest] = r.hostname.split(".");
    return r.kind === "cloud" ? `${label}${SITE_SUFFIX}.${rest.join(".")}` : `${label!.replace(/-site$/, "")}.${rest.join(".")}`;
  }

  const groupRows = (group: string) => state.routes.filter((r) => r.deploymentGroup === group);
  const version = (rows: MockRoute[]) => rows.reduce((newest, r) => (r.updatedAt > newest ? r.updatedAt : newest), "");

  function deploymentDto(group: string, withEch: boolean): DeploymentDto {
    const rows = groupRows(group);
    const clouds = rows.filter((r) => r.kind === "cloud").sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.createdAt.localeCompare(b.createdAt));
    const sites = new Map(rows.filter((r) => r.kind === "site").map((r) => [r.hostname, r]));
    const paired = new Set<string>();
    const hostnames: DeploymentHostnameDto[] = clouds.map((cloud) => {
      const site = sites.get(partnerHost(cloud)) ?? null;
      if (site) paired.add(site.id);
      const ext = externalFor(cloud);
      const zone = ext ? hostZoneOf(ext) : zoneFor(cloud);
      return {
        hostname: cloud.hostname,
        primary: cloud.isPrimary,
        domainId: cloud.domainId,
        domainName: cloud.domainName,
        status: worstStatus([cloud.status, ...(site ? [site.status] : [])]),
        echOn: withEch && zone && !zone.missing ? zone.ech === "on" : null,
        cloud: view(cloud),
        site: site ? view(site) : null,
        env: buildEnvLines(cloud.hostname, site?.hostname ?? null),
      };
    });
    const primary = hostnames.find((h) => h.primary) ?? null;
    const first = primary?.cloud ?? hostnames[0]?.cloud ?? null;
    const warnings: ApiWarning[] = hostnames
      .filter((h) => h.echOn === true)
      .map((h) => ({ code: "ech_on", message: `ECH is on for ${externalFor(h.cloud) ? `the host zone ${externalFor(h.cloud)!.hostZoneName}` : h.domainName}. ${h.hostname} works, but some visitors may be blocked.` }));
    const seen = Object.fromEntries(clouds.map((c) => [c.hostname, c.lastSeenAt]));
    return {
      group,
      projectLabel: rows.find((r) => r.projectLabel)?.projectLabel ?? null,
      deployment: first ? (parseDeploymentInput(first.target) ?? null) : null,
      targets: { cloud: first?.target ?? null, site: primary?.site?.target ?? null },
      targetsConsistent: new Set(clouds.map((c) => c.target)).size <= 1,
      primary: primary?.hostname ?? null,
      status: worstStatus(rows.map((r) => r.status)),
      hostnames,
      unpaired: rows.filter((r) => r.kind === "site" && !paired.has(r.id)).map(view),
      createdAt: rows.map((r) => r.createdAt).sort()[0] ?? iso(now()),
      updatedAt: version(rows),
      lastSeen: Object.values(seen).some(Boolean) ? seen : null,
      warnings: withEch ? warnings : [],
    };
  }

  function domainInfo(route: MockRoute) {
    const ext = externalFor(route);
    if (ext) return { id: ext.id, name: ext.name, mode: "external", proxyBase: ext.proxyBase, enabled: true };
    const z = zoneFor(route);
    return { id: route.domainId, name: route.domainName, mode: "cloudflare", proxyBase: z?.proxyBase ?? `proxy.${route.domainName}`, enabled: z?.enabled ?? true };
  }

  function checkItems(route: MockRoute): CheckItem[] {
    const at = iso(route.checkedMs ?? now());
    const ext = externalFor(route);
    const z = ext ? hostZoneOf(ext) : zoneFor(route);
    const s = route.status;
    const item = (id: CheckItem["id"], label: string, state: CheckItem["state"], detail: string | null): CheckItem => ({ id, label, state, detail, checkedAt: at });
    if (ext) {
      const saas = saasState(route);
      const hostActive = saas.hostnameStatus === "active";
      return [
        item("registered", "Route is registered", "pass", null),
        item("custom_hostname", "Custom hostname exists at Cloudflare", s === "error" ? "fail" : "pass", s === "error" ? route.statusDetail : null),
        item("hostname_dns", "Cloudflare sees your CNAME", hostActive ? "pass" : "fail", hostActive ? null : (saas.verificationErrors[0] ?? null)),
        item("certificate", "Certificate is active", saas.sslStatus === "active" ? "pass" : "fail", hostActive ? null : "The certificate is requested after Cloudflare sees your CNAME."),
        item("relay", "Relay answers on the hostname", s === "active" ? "pass" : s === "disabled" ? "skipped" : "fail", s === "active" || s === "disabled" ? null : "Not tested yet: waiting for the CNAME and the certificate."),
        item("ech", "ECH is off for the host zone", !z ? "warn" : z.ech === "off" ? "pass" : "warn", z?.ech === "on" ? `ECH is on for the host zone ${z.name}; your CNAME leads there. Turn it off with POST /api/zones/${z.id}/ech-off.` : null),
      ];
    }
    return [
      item("registered", "Registered in the admin database", "pass", null),
      item(
        "custom_domain",
        "Cloudflare hostname attached",
        s === "error" ? "fail" : s === "pending_dns" ? "fail" : "pass",
        s === "error" ? route.statusDetail : s === "pending_dns" ? "The DNS records are not at your DNS provider yet." : null,
      ),
      item(
        "relay",
        "The relay answers on this hostname",
        s === "active" ? "pass" : s === "disabled" || s === "error" ? "skipped" : "fail",
        s === "pending_cert" ? "The secure connection is not ready yet." : s === "disabled" ? "Paused: the relay is not asked." : null,
      ),
      item("ech", "ECH is off for the domain", ext || !z ? "skipped" : z.ech === "off" ? "pass" : "warn", z?.ech === "on" ? "ECH is on for this domain." : null),
    ];
  }

  // --- helpers -------------------------------------------------------------

  const gone = (id: string) =>
    fail(404, "route_not_found", `No route with id ${id}.`, "It may have been deleted. Reload the list.");
  const find = (id: string): MockRoute => {
    const r = state.routes.find((x) => x.id === id);
    if (!r) throw gone(id);
    return r;
  };
  const groupOrThrow = (groupId: string): MockRoute[] => {
    const rows = groupRows(groupId);
    if (rows.length === 0) throw fail(404, "deployment_not_found", "No deployment with this id.", "It may have been deleted. Reload the list.");
    return rows;
  };
  const staleDeployment = () => fail(409, "conflict", "This deployment was changed by someone else.", "Reload it and apply your change again.");

  const domainChoice = (domainId: string) => {
    const z = state.zones.find((x) => x.domainId !== null && x.domainId === domainId);
    if (z) return { kind: "zone" as const, zone: z };
    const e = state.external.find((x) => x.id === domainId);
    if (e) return { kind: "external" as const, external: e };
    throw fail(404, "domain_not_found", "That domain is not set up.", "Use a domain id from GET /api/zones (domainId) and enable it under Domains first.");
  };

  function checkTarget(target: string, saveAnyway: boolean): string {
    const deployment = parseDeploymentInput(target);
    if (!deployment) throw fail(400, "invalid_target", "That is not a Convex address.", "Paste a deployment name or a https://<name>.convex.cloud or .convex.site URL.");
    if (deployment.endsWith("-000") && !saveAnyway) {
      throw fail(422, "target_unreachable", "This Convex deployment did not answer.", "Check the name, or save anyway if you will create it later.", undefined, { probes: [] });
    }
    return deployment;
  }

  function createPair(
    group: string,
    domainId: string,
    name: string,
    deployment: string,
    includeSite: boolean,
    label: string | null,
    isPrimary: boolean,
  ): { created: MockRoute[]; warnings: ApiWarning[] } {
    const choice = domainChoice(domainId);
    if (choice.kind === "zone") {
      if (!choice.zone.enabled) throw fail(409, "domain_disabled", "This domain is not enabled.", "Enable it under Domains first.");
      if (choice.zone.missing) throw fail(409, "domain_missing", "This zone is no longer in your Cloudflare account.", "Add the domain back to Cloudflare or choose another domain.");
    }
    if (choice.kind === "external" && !hostZoneReady(hostZoneOf(choice.external))) {
      throw fail(409, "host_zone_not_ready", "The host zone has no fallback origin yet, so custom hostnames cannot work.", "Finish the one-time host zone setup first: see the checklist on the Domains screen (README, \"External domains\").");
    }
    const base = choice.kind === "zone" ? choice.zone.proxyBase : choice.external.proxyBase;
    const domainName = choice.kind === "zone" ? choice.zone.name : choice.external.name;
    const stableDomainId = choice.kind === "zone" ? choice.zone.domainId! : choice.external.id;
    if (name === "ratelimit") throw fail(429, "rate_limited", "Cloudflare is asking us to slow down.", "Wait a minute and try again.", { "retry-after": "30" });
    const pair = buildHostnamePair(name, base);
    if (!pair.ok) {
      throw pair.reason === "too_long"
        ? fail(400, "hostname_too_long", "That address would be longer than 253 characters.", "Use a shorter name.")
        : fail(400, "invalid_name", "That name does not make a valid address.", "Use 1-63 lowercase letters, digits or hyphens; it cannot start or end with a hyphen.");
    }
    const wanted = includeSite ? [pair.cloud, pair.site] : [pair.cloud];
    for (const hostname of wanted) {
      const existing = state.routes.find((r) => r.hostname === hostname);
      if (name === "taken" || existing) {
        throw fail(409, "hostname_taken", `${hostname} is already used by another route.`, "Pick a different name, or open the existing route.", undefined, existing ? { existingRouteId: existing.id } : undefined);
      }
    }
    if (name === "dnsrecord") throw fail(409, "dns_record_exists", `${pair.cloud} already has a DNS record.`, "Delete that record in Cloudflare DNS, or pick another name.");

    const urls = convexUrls(deployment);
    const t = stamp();
    const external = choice.kind === "external";
    const make = (hostname: string, kind: "cloud" | "site"): MockRoute => ({
      id: nextId("rt"),
      hostname,
      kind,
      target: kind === "cloud" ? urls.cloud : urls.site,
      enabled: true,
      status: external ? "pending_dns" : "pending_cert",
      statusDetail: external ? "Waiting for the DNS records to appear at your DNS provider." : null,
      lastCheckedAt: null,
      projectLabel: label,
      deploymentGroup: group,
      domainId: stableDomainId,
      domainName,
      cfResourceType: external ? "custom_hostname" : "workers_domain",
      cfResourceId: nextId("cf"),
      createdAt: t,
      updatedAt: t,
      isPrimary,
      lastSeenAt: null,
      provisionedAtMs: now(),
      polls: 0,
      checkedMs: null,
    });
    const created = [make(pair.cloud, "cloud"), ...(includeSite ? [make(pair.site, "site")] : [])];
    state.routes.push(...created);
    const echZone = choice.kind === "zone" ? choice.zone : hostZoneOf(choice.external);
    const warnings: ApiWarning[] =
      echZone && echZone.ech === "on"
        ? [{ code: "ech_on", message: `ECH is on for ${choice.kind === "external" ? `the host zone ${echZone.name}` : echZone.name}. ${pair.cloud} works, but some visitors may be blocked. Turn it off with POST /api/zones/${echZone.id}/ech-off.` }]
        : [];
    return { created, warnings };
  }

  /** E15: records to remove at the provider; the same names the real server lists. */
  function reminderFor(routes: MockRoute[]): DnsReminderRecord[] {
    return routes
      .filter((r) => externalFor(r))
      .flatMap((r) => [
        { type: "CNAME" as const, name: r.hostname, note: "Sends the hostname to Cloudflare. Delete it so the name stops pointing at the relay." },
        { type: "TXT" as const, name: `_acme-challenge.${r.hostname}`, note: "Certificate validation. Only if you added one." },
        { type: "TXT" as const, name: `_cf-custom-hostname.${r.hostname}`, note: "Hostname ownership. Only if you added one." },
      ]);
  }

  const setPrimary = (group: MockRoute[], cloud: MockRoute) => {
    for (const r of group) r.isPrimary = r.hostname === cloud.hostname || r.hostname === partnerHost(cloud);
  };

  // --- router --------------------------------------------------------------

  type Ctx = { body: any; query: URLSearchParams; params: string[] };
  type Handler = (c: Ctx) => unknown;
  const routes: [string, RegExp, boolean, ZodType | null, Handler][] = [];
  const on = (method: string, pattern: string, authed: boolean, schema: ZodType | null, handler: Handler) =>
    routes.push([method, new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, "([^/]+)")}$`), authed, schema, handler]);

  on("GET", "/api/auth/status", false, authStatusSchema, () => ({ setupRequired: state.admin === null, authMode: "password_totp" }));

  on("POST", "/api/auth/setup/start", false, setupStartResponseSchema, ({ body }) => {
    if (state.admin) throw fail(403, "setup_unavailable", "Setup is already complete.", "Setup only works while no admin exists. To start over, run `pnpm admin:reset` (see README).");
    if (body.setupToken !== DEMO.setupToken) throw fail(403, "invalid_setup_token", "Invalid setup token.", "Use the SETUP_TOKEN secret you set with wrangler.");
    if (typeof body.password !== "string" || body.password.length < 12) throw fail(400, "invalid_request", "password: Password must be at least 12 characters.", "Fix the request body and retry.");
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(String(body.username).toLowerCase())) throw fail(400, "invalid_request", "username: Username must be 3-64 characters: letters, digits, '.', '_' or '-'.", "Fix the request body and retry.");
    state.setupTicket = JSON.stringify({ u: String(body.username).toLowerCase(), p: body.password });
    return {
      ticket: "mock-ticket",
      totpSecret: DEMO.totpSecret,
      otpauthUri: `otpauth://totp/Convex%20Relay:${encodeURIComponent(String(body.username).toLowerCase())}?secret=${DEMO.totpSecret}&issuer=Convex%20Relay&algorithm=SHA1&digits=6&period=30`,
      expiresInSeconds: 600,
    };
  });

  on("POST", "/api/auth/setup/finish", false, setupFinishResponseSchema, ({ body }) => {
    if (state.admin) throw fail(403, "setup_unavailable", "Setup is already complete.", "Setup only works while no admin exists. To start over, run `pnpm admin:reset` (see README).");
    if (body.setupToken !== DEMO.setupToken) throw fail(403, "invalid_setup_token", "Invalid setup token.", "Use the SETUP_TOKEN secret you set with wrangler.");
    if (!state.setupTicket || body.ticket !== "mock-ticket") throw fail(400, "invalid_ticket", "Setup session is invalid or expired.", "Start setup again.");
    if (body.code !== DEMO.code) throw fail(400, "invalid_code", "That code is not valid.", "Check your authenticator app and try the current code.");
    const t = JSON.parse(state.setupTicket) as { u: string; p: string };
    state.admin = { username: t.u, password: t.p };
    state.setupTicket = null;
    log("auth.setup_finish", t.u, "ok", null, t.u);
    const words = ["ABCD-EFGH-JKLM-NPQR", "ST2U-VWXY-Z234-5672", "QRST-UVWX-YZ23-4567", "AB23-CD45-EF67-GH23", "JK45-LM67-NP23-QR45", "ST67-UV23-WX45-YZ67", "MN23-PQ45-RS67-TU23", "VW45-XY67-Z234-ABCD", "EF56-GH72-JK34-LM56", "NP72-QR34-ST56-UV72"];
    return { recoveryCodes: words };
  });

  on("POST", "/api/auth/login", false, loginResponseSchema, ({ body }) => {
    const t = now();
    if (state.lockedUntil > t) {
      throw fail(429, "invalid_credentials", "Invalid username, password or code.", "Check your details and try again. After repeated failures login is locked for a while.", {
        "retry-after": String(Math.ceil((state.lockedUntil - t) / 1000)),
      });
    }
    const ok =
      state.admin &&
      String(body.username).trim().toLowerCase() === state.admin.username &&
      body.password === state.admin.password &&
      (body.code === DEMO.code || body.recoveryCode?.toUpperCase().replace(/[\s-]/g, "") === DEMO.recoveryCode.replace(/-/g, ""));
    if (!ok) {
      state.failedLogins += 1;
      log("auth.login", null, "error", "bad_code", "anonymous");
      if (state.failedLogins >= 5) {
        state.failedLogins = 0;
        state.lockedUntil = t + 20_000;
        throw fail(429, "invalid_credentials", "Invalid username, password or code.", "Check your details and try again. After repeated failures login is locked for a while.", { "retry-after": "20" });
      }
      throw fail(401, "invalid_credentials", "Invalid username, password or code.", "Check your details and try again. After repeated failures login is locked for a while.");
    }
    state.failedLogins = 0;
    state.session = true;
    log("auth.login", state.admin!.username, "ok", body.code ? "totp" : "recovery");
    return { username: state.admin!.username, sessionExpiresAt: iso(t + 7 * 86_400_000), recoveryCodesRemaining: body.recoveryCode ? 9 : null };
  });

  on("POST", "/api/auth/logout", true, okResponseSchema, () => {
    log("auth.logout", state.admin?.username ?? null);
    state.session = false;
    return { ok: true };
  });
  on("POST", "/api/auth/logout-all", true, okResponseSchema, () => {
    log("auth.logout_all", state.admin?.username ?? null, "ok", "sessions=1");
    state.session = false;
    return { ok: true };
  });
  on("GET", "/api/me", true, meResponseSchema, () => ({ username: state.admin?.username ?? "demo", sessionExpiresAt: iso(now() + 7 * 86_400_000) }));

  on("GET", "/api/health", true, healthResponseSchema, () => {
    const broken = scenario === "fresh";
    return {
      ok: !broken,
      checks: {
        db: { ok: true, error: null },
        kv: { ok: true, error: null },
        accountId: { ok: true, error: null },
        token: { ok: true, status: "active", error: null },
        permissions: {
          ok: !broken,
          missing: broken ? ["Zone > Zone Settings > Edit"] : [],
          items: [
            { name: "Account > Workers Scripts > Edit", required: true, status: "unverified", detail: "Edit permissions cannot be proven without changing something." },
            { name: "Account > Account Settings > Read", required: true, status: "ok", detail: null },
            { name: "Zone > Zone > Read", required: true, status: "ok", detail: null },
            { name: "Zone > Zone Settings > Edit", required: true, status: broken ? "missing" : "unverified", detail: broken ? "Cloudflare answered 403 when reading zone settings." : "Edit permissions cannot be proven without changing something." },
            { name: "Zone > DNS > Edit", required: true, status: "unverified", detail: null },
            { name: "Zone > Workers Routes > Edit", required: true, status: "unverified", detail: null },
            { name: "Zone > SSL and Certificates > Edit", required: state.external.length > 0, status: "unverified", detail: state.external.length > 0 ? "Read access works; edit access cannot be tested without changing something." : "Only needed for external domains; not checked until you add one." },
          ],
        },
      },
    };
  });

  const zoneDto = (z: MockZone): ZoneSummary => ({
    id: z.id,
    name: z.name,
    status: z.status,
    domainId: z.domainId,
    configured: z.domainId !== null,
    enabled: z.enabled,
    proxyBase: z.proxyBase,
    defaultProxyBase: `proxy.${z.name}`,
    routeCount: z.domainId === null ? 0 : state.routes.filter((r) => r.domainId === z.domainId).length,
    ech: z.missing ? null : z.ech,
    echError: z.missing ? { code: "ech_not_read", message: "The zone is no longer in this Cloudflare account.", hint: "Add it back to Cloudflare." } : null,
    missing: z.missing,
    updatedAt: z.updatedAt,
  });

  on("GET", "/api/zones", true, zoneListResponseSchema, () => ({ zones: state.zones.map(zoneDto) }));
  on("PATCH", "/api/zones/:zoneId", true, zonePatchResponseSchema, ({ body, params }) => {
    const z = state.zones.find((x) => x.id === params[0]);
    if (!z) throw fail(404, "zone_not_found", "Cloudflare does not know this zone.", "Reload the zone list; zones removed from Cloudflare are shown as missing.");
    if (typeof body.enabled !== "boolean" && typeof body.proxyBase !== "string") throw fail(400, "invalid_request", "Send `enabled`, `proxyBase` or both.", "Fix the request body and retry.");
    if ("expectedUpdatedAt" in body && body.expectedUpdatedAt !== z.updatedAt) throw fail(409, "conflict", "This zone was changed by someone else.", "Reload the zone list and apply your change again.");
    if (typeof body.proxyBase === "string") {
      const v = body.proxyBase.trim().toLowerCase();
      if (v !== "" && (!isValidHostname(v) || !(v === z.name || v.endsWith(`.${z.name}`)))) {
        throw fail(400, "invalid_proxy_base", `Proxy base must be ${z.name} or a subdomain of it.`, `Use proxy.${z.name}, another subdomain of ${z.name}, or leave it empty for ${z.name} itself.`);
      }
      z.proxyBase = v === "" ? z.name : v;
    }
    if (typeof body.enabled === "boolean") z.enabled = body.enabled;
    z.domainId ??= `dom-${z.id.slice(0, 8)}`;
    z.updatedAt = stamp();
    log("zone.update", z.name, "ok", `updated enabled=${z.enabled} proxy_base=${z.proxyBase}`);
    return { zone: { id: z.id, name: z.name, enabled: z.enabled, proxyBase: z.proxyBase, updatedAt: z.updatedAt } };
  });
  on("POST", "/api/zones/:zoneId/ech-off", true, echOffResponseSchema, ({ params }) => {
    const z = state.zones.find((x) => x.id === params[0]);
    if (!z) throw fail(404, "zone_not_found", "Cloudflare does not know this zone.", "Reload the zone list.");
    if (scenario === "fresh") {
      log("zone.ech_off", z.name, "error", "missing_permission");
      throw fail(403, "missing_permission", "The API token cannot change zone settings.", "Add the permission Zone > Zone Settings > Edit to the token.");
    }
    z.ech = "off";
    log("zone.ech_off", z.name, "ok", "ech=off verified=true");
    return { zoneId: z.id, ech: "off", verified: true };
  });

  on("POST", "/api/probe", true, probeResponseSchema, ({ body }) => {
    const name = parseDeploymentInput(String(body.target ?? ""));
    if (!name) throw fail(400, "invalid_target", "That is not a Convex address.", "Paste a deployment name or a https://<name>.convex.cloud or .convex.site URL.");
    const urls = convexUrls(name);
    const down = name.endsWith("-000");
    const side = (url: string) => ({ url, ok: !down, status: down ? 404 : 200, error: null });
    return { deployment: name, cloud: side(urls.cloud), site: side(urls.site) };
  });

  // -- routes ---------------------------------------------------------------

  on("GET", "/api/routes/:id", true, routeDetailResponseSchema, ({ params }) => {
    const r = find(params[0]!);
    const card = dnsCard(r);
    const group = groupRows(r.deploymentGroup);
    return {
      route: view(r),
      domain: domainInfo(r),
      siblings: group.filter((x) => x.id !== r.id).map(view),
      url: `https://${r.hostname}`,
      // Like the real server: the first main and the first `.site` route of the whole deployment.
      env: buildEnvLines(group.find((x) => x.kind === "cloud")?.hostname ?? null, group.find((x) => x.kind === "site")?.hostname ?? null),
      dnsRecords: card,
    };
  });

  on("POST", "/api/routes/:id/check", true, routeCheckResponseSchema, ({ params, query }) => {
    const r = find(params[0]!);
    if (r.status !== "provisioning" && r.status !== "disabled") {
      r.polls += 1;
      const next = evaluate(r);
      if (next.status !== r.status) log("route.check", r.hostname, "ok", `${r.status} -> ${next.status}`);
      r.status = next.status;
      r.statusDetail = next.detail;
    }
    r.checkedMs = now();
    r.lastCheckedAt = iso(r.checkedMs);
    const ext = externalFor(r);
    const z = ext ? hostZoneOf(ext) : zoneFor(r);
    const saas = ext ? saasState(r) : null;
    return {
      route: view(r),
      status: r.status,
      statusDetail: r.statusDetail,
      checkedAt: r.lastCheckedAt,
      echOn: !z || z.missing ? null : z.ech === "on",
      checks: checkItems(r),
      reminderDue: r.status === "pending_dns" && now() - Date.parse(r.createdAt) >= 24 * 3_600_000,
      external: saas ? { hostnameStatus: saas.hostnameStatus, sslStatus: saas.sslStatus, verificationErrors: saas.verificationErrors, sslErrors: [], refreshed: query.get("refresh") === "1" && saas.hostnameStatus !== "active" } : null,
    };
  });

  on("PATCH", "/api/routes/:id", true, routePatchResponseSchema, ({ params, body }) => {
    const r = find(params[0]!);
    if (typeof body.expectedUpdatedAt !== "string" || typeof body.enabled !== "boolean") {
      throw fail(400, "invalid_request", "Send `enabled` and `expectedUpdatedAt`.", "Fix the request body and retry.");
    }
    if (body.expectedUpdatedAt !== r.updatedAt) throw fail(409, "conflict", "This route was changed by someone else.", "Reload it and apply your change again.");
    if (r.status === "provisioning") throw fail(409, "route_busy", "This route is still being created.", "Wait for it to finish, or delete it if it is stuck.");
    if (body.enabled !== r.enabled) {
      if (!body.enabled) {
        r.statusDetail = `Paused by you (was ${r.status}).`;
        r.status = "disabled";
      } else {
        const wasActive = /was active/.test(r.statusDetail ?? "");
        r.status = r.pinned === "disabled" ? "active" : wasActive ? "active" : "pending_cert";
        r.statusDetail = null;
        if (r.pinned === "disabled") delete r.pinned;
      }
      r.enabled = body.enabled;
    }
    r.updatedAt = stamp();
    log("route.update", r.hostname, "ok", `enabled=${r.enabled}`);
    return { route: view(r), note: PROPAGATION_NOTE };
  });

  // -- deployments ----------------------------------------------------------

  const groupIds = () => [...new Set(state.routes.map((r) => r.deploymentGroup))];

  on("GET", "/api/deployments", true, deploymentListResponseSchema, ({ query }) => {
    const withEch = query.get("ech") !== "0";
    return {
      deployments: groupIds()
        .map((g) => deploymentDto(g, withEch))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  });
  on("GET", "/api/deployments/:group", true, deploymentDetailResponseSchema, ({ params, query }) => {
    groupOrThrow(params[0]!);
    return { deployment: deploymentDto(params[0]!, query.get("ech") !== "0") };
  });

  on("POST", "/api/deployments", true, deploymentCreateResponseSchema, ({ body }) => {
    if (typeof body.domainId !== "string" || typeof body.name !== "string" || typeof body.target !== "string") {
      throw fail(400, "invalid_request", "Send `domainId`, `name` and `target`.", "Fix the request body and retry.");
    }
    const group = nextId("grp");
    const deployment = checkTarget(body.target, body.saveAnyway === true);
    const label = typeof body.projectLabel === "string" && body.projectLabel.trim() !== "" ? body.projectLabel.trim() : null;
    const { created, warnings } = createPair(group, body.domainId, body.name.trim().toLowerCase(), deployment, body.includeSite !== false, label, true);
    log("deployment.create", created[0]!.hostname);
    return new Reply(201, { group, routes: created.map(view), warnings, note: PROPAGATION_NOTE });
  });

  on("PATCH", "/api/deployments/:group", true, deploymentPatchResponseSchema, ({ params, body, query }) => {
    const rows = groupOrThrow(params[0]!);
    if (typeof body.expectedUpdatedAt !== "string" || (body.target === undefined && body.projectLabel === undefined)) {
      throw fail(400, "invalid_request", "Send at least one of `target` or `projectLabel`, and `expectedUpdatedAt`.", "Fix the request body and retry.");
    }
    if (body.expectedUpdatedAt !== version(rows)) throw staleDeployment();
    const dryRun = query.get("dryRun") === "1";
    const label = body.projectLabel === undefined ? undefined : typeof body.projectLabel === "string" && body.projectLabel.trim() !== "" ? body.projectLabel.trim() : null;
    let urls: { cloud: string; site: string } | null = null;
    const warnings: ApiWarning[] = [];
    if (typeof body.target === "string") {
      const parsed = parseDeploymentInput(body.target);
      if (!parsed) throw fail(400, "invalid_target", "That is not a Convex address.", "Paste a deployment name or a https://<name>.convex.cloud or .convex.site URL.");
      if (parsed.endsWith("-000")) {
        if (!dryRun && body.saveAnyway !== true) throw fail(422, "target_unreachable", "This Convex deployment did not answer.", "Check the name, or send saveAnyway to continue.", undefined, { probes: [] });
        warnings.push({ code: "target_unreachable", message: `${parsed} did not answer; saved anyway.` });
      }
      urls = convexUrls(parsed);
    }
    const affected = urls
      ? rows.map((r) => ({ id: r.id, hostname: r.hostname, kind: r.kind, enabled: r.enabled, from: r.target, to: r.kind === "cloud" ? urls!.cloud : urls!.site }))
      : [];
    if (!dryRun) {
      const t = stamp();
      for (const r of rows) {
        if (urls) r.target = r.kind === "cloud" ? urls.cloud : urls.site;
        if (label !== undefined) r.projectLabel = label;
        r.updatedAt = t;
      }
      log("deployment.update", rows.find((r) => r.kind === "cloud")?.hostname ?? rows[0]!.hostname);
    }
    return {
      group: params[0]!,
      dryRun,
      affected,
      projectLabel: label !== undefined ? label : (rows.find((r) => r.projectLabel)?.projectLabel ?? null),
      updatedAt: dryRun ? version(rows) : version(groupRows(params[0]!)),
      warnings,
      note: dryRun ? null : PROPAGATION_NOTE,
    };
  });

  on("DELETE", "/api/deployments/:group", true, deploymentDeleteResponseSchema, ({ params }) => {
    const rows = groupOrThrow(params[0]!);
    const results = rows.map((r) => ({ id: r.id, hostname: r.hostname, kind: r.kind, outcome: "deleted" as "deleted" | "error", stage: null as string | null, error: null as { code: string; message: string } | null }));
    if (failDelete) {
      failDelete = false;
      const site = results.find((r) => r.kind === "site") ?? results[results.length - 1]!;
      site.outcome = "error";
      site.stage = "custom_domain";
      site.error = { code: "cloudflare_error", message: "Cloudflare could not remove the hostname just now." };
      const row = rows.find((r) => r.id === site.id)!;
      row.status = "error";
      row.statusDetail = "Delete stopped at the Cloudflare hostname. Delete again to finish.";
      row.updatedAt = stamp();
      state.routes = state.routes.filter((r) => r.deploymentGroup !== params[0] || r === row);
      log("deployment.delete", rows[0]!.hostname, "error", "incomplete");
      throw fail(502, "deployment_delete_incomplete", "Some routes of this deployment could not be removed.", "Send the same DELETE again; the routes that are gone are skipped.", undefined, { group: params[0], routes: results });
    }
    const reminder = reminderFor(rows);
    state.routes = state.routes.filter((r) => r.deploymentGroup !== params[0]);
    log("deployment.delete", rows[0]!.hostname);
    return { deleted: true, group: params[0], routes: results, reminder };
  });

  on("POST", "/api/deployments/:group/hostnames", true, hostnameAddResponseSchema, ({ params, body }) => {
    const rows = groupOrThrow(params[0]!);
    if (typeof body.domainId !== "string" || typeof body.name !== "string") throw fail(400, "invalid_request", "Send `domainId` and `name`.", "Fix the request body and retry.");
    if (rows.filter((r) => r.kind === "cloud").length >= MAX_ALIASES_PER_DEPLOYMENT) {
      throw fail(409, "too_many_hostnames", `A deployment can have at most ${MAX_ALIASES_PER_DEPLOYMENT} hostnames.`, "Remove a hostname before adding another.");
    }
    const primary = rows.find((r) => r.kind === "cloud" && r.isPrimary) ?? rows.find((r) => r.kind === "cloud") ?? rows[0]!;
    const hasSite = typeof body.includeSite === "boolean" ? body.includeSite : rows.some((r) => r.kind === "site" && r.hostname === partnerHost(primary));
    const deployment = parseDeploymentInput(primary.target)!;
    const { created, warnings } = createPair(params[0]!, body.domainId, body.name.trim().toLowerCase(), deployment, hasSite, primary.projectLabel, false);
    log("deployment.hostname_add", created[0]!.hostname);
    const dto = deploymentDto(params[0]!, true).hostnames.find((h) => h.hostname === created[0]!.hostname)!;
    return new Reply(201, { group: params[0], hostname: dto, routes: created.map(view), warnings, note: PROPAGATION_NOTE });
  });

  on("DELETE", "/api/deployments/:group/hostnames/:name", true, hostnameRemoveResponseSchema, ({ params, body, query }) => {
    const group = groupOrThrow(params[0]!);
    const host = decodeURIComponent(params[1]!);
    const cloud = group.filter((r) => r.kind === "cloud");
    const target = cloud.find((r) => r.hostname === host);
    if (!target) throw fail(404, "hostname_not_found", `${host} is not a hostname of this deployment.`, "Reload the deployment.", undefined, { candidates: cloud.map((c) => c.hostname) });
    if (cloud.length === 1) throw fail(409, "last_hostname", "This is the only hostname of the deployment.", "Delete the whole deployment instead.");
    const candidates = cloud.filter((r) => r !== target).map((r) => r.hostname);
    const wanted = query.get("newPrimary") ?? body?.newPrimary;
    if (target.isPrimary) {
      if (!wanted) throw fail(409, "primary_required", `${host} is the primary hostname.`, "Choose which remaining hostname becomes the primary (send newPrimary) and repeat the request.", undefined, { candidates });
      const next = cloud.find((r) => r.hostname === wanted && r !== target);
      if (!next) throw fail(400, "invalid_primary", `${wanted} is not one of the remaining hostnames.`, "Pick one of details.candidates.", undefined, { candidates });
      setPrimary(group, next);
    }
    const doomed = group.filter((r) => r === target || r.hostname === partnerHost(target));
    const reminder = reminderFor(doomed);
    state.routes = state.routes.filter((r) => !doomed.includes(r));
    log("deployment.hostname_remove", host);
    const remaining = groupRows(params[0]!).filter((r) => r.kind === "cloud" && r.isPrimary)[0]?.hostname ?? null;
    return { removed: true, group: params[0], hostname: host, routes: doomed.map((d) => ({ id: d.id, hostname: d.hostname, kind: d.kind })), primary: remaining, reminder };
  });

  on("PATCH", "/api/deployments/:group/primary", true, primaryPatchResponseSchema, ({ params, body }) => {
    const group = groupOrThrow(params[0]!);
    if (typeof body.hostname !== "string" || typeof body.expectedUpdatedAt !== "string") throw fail(400, "invalid_request", "Send `hostname` and `expectedUpdatedAt`.", "Fix the request body and retry.");
    if (body.expectedUpdatedAt !== version(group)) throw staleDeployment();
    const next = group.find((r) => r.kind === "cloud" && r.hostname === body.hostname);
    if (!next) throw fail(404, "hostname_not_found", `${body.hostname} is not a hostname of this deployment.`, "Reload the deployment.", undefined, { candidates: group.filter((r) => r.kind === "cloud").map((r) => r.hostname) });
    if (next.isPrimary) return { group: params[0], primary: next.hostname, changed: false, updatedAt: version(group) };
    setPrimary(group, next);
    const t = stamp();
    for (const r of group) r.updatedAt = t;
    log("deployment.primary", next.hostname, "ok", `group=${params[0]}`);
    return { group: params[0], primary: next.hostname, changed: true, updatedAt: t };
  });

  // -- external domains (Mode B) ---------------------------------------------

  const externalDto = (d: ExternalDomain): ExternalDomain => ({ ...d, routeCount: state.routes.filter((r) => r.domainId === d.id).length });

  /** The simulated host zone refuses the route pattern unless it is the set-up demo zone (PRD 3.3.1 fallback demo). */
  const routeRefusal = (zone: { name: string } | undefined, pattern: string) =>
    hostZoneReady(zone as MockZone | undefined) ? null : `Cloudflare refused the route ${pattern}: Route pattern must include your zone name.`
  const refusedWarning = (pattern: string, message: string): ApiWarning => ({
    code: "route_pattern_rejected",
    message: `${message} The domain has no managed route. Either use the one-time fallback (a catch-all Workers route */* for the relay on the host zone, with PASSTHROUGH_UNKNOWN=true and PASSTHROUGH_ZONE=<host zone> on the relay; README, "External domains", step 4), or fix the cause and press Recreate route to retry ${pattern}.`,
  });

  /** The host zone checklist the real server computes from Cloudflare; here from the demo zones (see `hostZoneReady`). */
  function hostZoneSetup(zone: MockZone, proxyBase: string): HostZoneSetupResponse {
    const ready = hostZoneReady(zone);
    const fallback = `saas.${zone.name}`;
    const check = (id: SetupCheckDto["id"], label: string, state: SetupCheckDto["state"], detail: string | null, fix: string | null, step: number, required = true): SetupCheckDto => ({
      id,
      label,
      state,
      detail,
      fix,
      readme: `external-domains-step-${step}`,
      required,
    });
    const checks: SetupCheckDto[] = [
      check("token_permission", "API token may manage custom hostnames", "pass", "Cloudflare accepted the read test. Creating hostnames needs Edit; the first route you add confirms it.", null, 6),
      ready
        ? check("custom_hostnames_enabled", "Custom Hostnames is turned on", "pass", null, null, 1)
        : check("custom_hostnames_enabled", "Custom Hostnames is turned on", "fail", "Cloudflare says no custom hostname quota is allocated to this zone, which is what a zone without Custom Hostnames answers.", `In the Cloudflare dashboard open ${zone.name} > SSL/TLS > Custom Hostnames and press Enable. Cloudflare asks for payment details; the first 100 hostnames are free.`, 1),
      ready
        ? check("fallback_origin", "Fallback origin is set and active", "pass", `Customers point their CNAME at ${fallback}.`, null, 3)
        : check("fallback_origin", "Fallback origin is set and active", "unknown", "Could not read the fallback origin from Cloudflare (custom_hostnames_not_enabled).", "Turn on Custom Hostnames and fix the token permission first.", 3),
      ready
        ? check("fallback_record", "Placeholder DNS record is proxied", "pass", `AAAA ${fallback} is proxied.`, null, 2)
        : check("fallback_record", "Placeholder DNS record is proxied", "unknown", "There is no fallback origin to look the record up for yet.", null, 2),
      ready
        ? check("relay_route", "Relay Worker receives custom hostname traffic", "pass", `*.${proxyBase}/* sends relay-check.${proxyBase} to relay.`, null, 4)
        : check("relay_route", "Relay Worker receives custom hostname traffic", "fail", `No Workers route matches relay-check.${proxyBase}.`, `Add a Workers route *.${proxyBase}/* for the Worker relay on ${zone.name} (Workers & Pages > relay > Settings > Domains & Routes > Add > Route). Without it the hostnames reach Cloudflare but the relay never sees them.`, 4),
      zone.ech === "off"
        ? check("host_zone_ech", "ECH is off for the host zone", "pass", null, null, 5, false)
        : check("host_zone_ech", "ECH is off for the host zone", "warn", `ECH is on for ${zone.name}. Your CNAME leads to ${fallback}, so browsers read ITS DNS answer and use ECH; networks that block ECH cut them off.`, `Press Turn off ECH for ${zone.name} on the Domains screen.`, 5, false),
    ];
    return {
      hostZoneId: zone.id,
      hostZoneName: zone.name,
      proxyBase,
      ready: checks.every((c) => !c.required || c.state === "pass"),
      checks,
      steps: [
        { id: "enable", title: "Turn on Custom Hostnames for the host zone", detail: `Cloudflare dashboard > ${zone.name} > SSL/TLS > Custom Hostnames > Enable. Cloudflare asks for payment details even though the first 100 hostnames are free (extra ones cost $0.10 each; check the current price on Cloudflare's plans page).`, values: [] },
        { id: "dns", title: "Add the placeholder DNS record", detail: `Cloudflare dashboard > ${zone.name} > DNS > Records > Add record. It points nowhere on purpose: the relay answers every request before it reaches an origin.`, values: [{ label: "Type", value: "AAAA" }, { label: "Name", value: "saas" }, { label: "IPv6 address", value: "100::" }, { label: "Proxy status", value: "Proxied (orange cloud)" }] },
        { id: "fallback", title: "Set the fallback origin", detail: "SSL/TLS > Custom Hostnames > Fallback Origin. Wait until its status says Active (about a minute).", values: [{ label: "Fallback origin", value: fallback }] },
        { id: "route", title: "Send custom hostname traffic to the relay", detail: `Workers & Pages > relay > Settings > Domains & Routes > Add > Route (or ${zone.name} > Workers Routes).`, values: [{ label: "Route", value: `*.${proxyBase}/*` }, { label: "Worker", value: "relay" }, { label: "Zone", value: zone.name }] },
        { id: "ech", title: "Keep ECH off on the host zone", detail: `The CNAME you give your DNS provider leads to ${fallback}, so browsers read ITS DNS answer. Use Turn off ECH on the Domains screen.`, values: [] },
        { id: "token", title: "Give the API token the SSL permission", detail: `Cloudflare dashboard > My Profile > API Tokens > edit the token > add Zone > SSL and Certificates > Edit, with ${zone.name} among the zone resources.`, values: [{ label: "Permission", value: "Zone > SSL and Certificates > Edit" }] },
      ],
      relayPattern: `*.${proxyBase}/*`,
      fallbackOrigin: ready ? fallback : null,
      checkedAt: iso(now()),
    };
  }

  on("GET", "/api/external-domains", true, externalDomainListResponseSchema, () => ({ domains: state.external.map(externalDto) }));
  on("GET", "/api/external-domains/setup", true, hostZoneSetupResponseSchema, ({ query }) => {
    const zone = state.zones.find((z) => z.id === query.get("hostZoneId") && z.enabled && !z.missing);
    const base = query.get("proxyBase") ?? "";
    if (!zone) throw fail(404, "host_zone_not_found", "This Cloudflare zone is not set up in this panel.", "Enable the zone on the Domains screen first, then pick it as the host zone.");
    if (!base) throw fail(400, "invalid_request", "proxyBase: Required", "Fix the query string and retry.");
    return hostZoneSetup(zone, base);
  });
  on("GET", "/api/external-domains/:id/setup", true, hostZoneSetupResponseSchema, ({ params }) => {
    const d = state.external.find((x) => x.id === params[0]);
    const zone = d ? hostZoneOf(d) : undefined;
    if (!d || !zone) throw fail(404, "external_domain_not_found", "No external domain with this id.", "Reload the list; it may have been removed.");
    return hostZoneSetup(zone, d.proxyBase);
  });
  on("POST", "/api/external-domains", true, externalDomainCreateResponseSchema, ({ body }) => {
    const zone = state.zones.find((z) => z.id === body.hostZoneId);
    if (!zone) throw fail(404, "host_zone_not_found", "This Cloudflare zone is not set up in this panel.", "Enable the zone on the Domains screen first, then pick it as the host zone.");
    if (!zone.enabled || zone.missing) throw fail(409, "host_zone_disabled", `${zone.name} is disabled.`, "Enable the zone on the Domains screen, then pick it as the host zone.");
    const resolved = resolveExternalDomain({ name: String(body.name ?? ""), proxyBase: typeof body.proxyBase === "string" ? body.proxyBase : undefined, hostZoneName: zone.name });
    if (!resolved.ok) {
      const messages = {
        invalid_domain: ["invalid_domain", "This is not a domain name the relay can use.", "Enter the domain you own at your DNS provider, for example example.com. Apps always live on a subdomain of it (quiz.proxy.example.com): a CNAME cannot be placed on the bare domain, so only subdomains are supported."],
        invalid_proxy_base: ["invalid_proxy_base", "The proxy base is not a valid hostname.", "Use something like proxy.example.com."],
        outside_domain: ["invalid_proxy_base", "The proxy base must be the domain itself or a name inside it.", "Use something like proxy.example.com."],
        inside_host_zone: ["domain_in_host_zone", `This name is inside the host zone ${zone.name}, which is already a Cloudflare zone.`, `Enable ${zone.name} on the Domains screen and use it as a normal Cloudflare zone.`],
      } as const;
      const [code, message, hint] = messages[resolved.reason];
      throw fail(400, code, message, hint);
    }
    if (state.external.some((d) => d.name === resolved.name) || state.zones.some((z) => z.name === resolved.name)) {
      throw fail(409, "domain_name_taken", `${resolved.name} is already registered as a domain.`, "Remove the other entry first, or use another name.");
    }
    const t = stamp();
    const pattern = `*.${resolved.proxyBase}/*`;
    const refusal = routeRefusal(zone, pattern);
    const route = refusal === null ? { state: "present" as const, pattern, id: nextId("wr"), detail: null } : { state: "missing" as const, pattern, id: null, detail: refusal };
    const domain: ExternalDomain = { id: nextId("ext"), name: resolved.name, hostZoneId: zone.id, hostZoneName: zone.name, proxyBase: resolved.proxyBase, routeCount: 0, route, createdAt: t, updatedAt: t };
    state.external.push(domain);
    log("external_domain.create", resolved.name);
    return new Reply(201, { domain: externalDto(domain), warnings: refusal === null ? [] : [refusedWarning(pattern, refusal)] });
  });
  on("DELETE", "/api/external-domains/:id", true, externalDomainDeleteResponseSchema, ({ params }) => {
    const d = state.external.find((x) => x.id === params[0]);
    if (!d) throw fail(404, "external_domain_not_found", "No external domain with this id.", "Reload the list; it may have been removed.");
    const n = state.routes.filter((r) => r.domainId === d.id).length;
    if (n > 0) throw fail(409, "domain_has_routes", `${d.name} still has ${n} ${n === 1 ? "route" : "routes"}.`, "Delete its apps first (Routes screen), then remove the domain.", undefined, { routeCount: n });
    state.external = state.external.filter((x) => x !== d);
    log("external_domain.delete", d.name);
    return { deleted: true, id: d.id, name: d.name, routeDeleted: d.route.id !== null };
  });
  on("POST", "/api/external-domains/:id/route", true, externalDomainRouteResponseSchema, ({ params }) => {
    const d = state.external.find((x) => x.id === params[0]);
    if (!d) throw fail(404, "external_domain_not_found", "No external domain with this id.", "Reload the list; it may have been removed.");
    if (d.route.state === "present") return { domain: externalDto(d), changed: false, warnings: [] };
    const refusal = routeRefusal(hostZoneOf(d), d.route.pattern);
    if (refusal !== null) {
      d.route = { ...d.route, detail: refusal };
      return { domain: externalDto(d), changed: false, warnings: [refusedWarning(d.route.pattern, refusal)] };
    }
    d.route = { state: "present", pattern: d.route.pattern, id: nextId("wr"), detail: null };
    log("external_domain.route", d.name);
    return { domain: externalDto(d), changed: true, warnings: [] };
  });
  on("GET", "/api/audit", true, auditListResponseSchema, ({ query }) => {
    const parsed = auditQuerySchema.safeParse(Object.fromEntries(query));
    if (!parsed.success) throw fail(400, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid request.", "Fix the request and retry.");
    const q = parsed.data;
    const rows = state.audit.filter(
      (e) => (q.cursor === null || e.id < q.cursor) && (q.action === null || e.action === q.action) && (q.fromIso === null || e.at >= q.fromIso) && (q.toBefore === null || e.at < q.toBefore),
    );
    const page = rows.slice(0, q.limit);
    return { entries: page, nextCursor: rows.length > q.limit ? String(page[page.length - 1]!.id) : null };
  });

  // -- export / import ------------------------------------------------------

  on("GET", "/api/export", true, exportDocumentSchema, () => {
    log("transfer.export", null, "ok", `deployments=${groupIds().length}`);
    return {
      version: 1,
      exportedAt: iso(now()),
      domains: state.zones.filter((z) => z.domainId).map((z) => ({ name: z.name, mode: "cloudflare", proxyBase: z.proxyBase, enabled: z.enabled })),
      deployments: groupIds().map((g) => {
        const dto = deploymentDto(g, false);
        return {
          group: g,
          projectLabel: dto.projectLabel,
          primary: dto.primary,
          hostnames: dto.hostnames.flatMap((h) =>
            [h.cloud, ...(h.site ? [h.site] : [])].map((r) => ({ hostname: r.hostname, domain: r.domainName, kind: r.kind, target: r.target, enabled: r.enabled })),
          ),
        };
      }),
    };
  });

  interface Planned {
    item: ImportItem;
    document: { group: string; projectLabel: string | null; primary: string | null };
    entry: { hostname: string; domain: string; kind: "cloud" | "site"; target: string; enabled: boolean };
    existing: MockRoute | undefined;
  }

  function planImport(doc: ReturnType<typeof importDocumentSchema.parse>): Planned[] {
    const planned: Planned[] = [];
    const created = new Map<string, number>();
    for (const deployment of doc.deployments) {
      for (const entry of deployment.hostnames) {
        const index = planned.length;
        const existing = state.routes.find((r) => r.hostname === entry.hostname);
        const item: ImportItem = { index, hostname: entry.hostname, kind: entry.kind, domain: entry.domain, group: deployment.group, action: "unchanged", code: null, message: null, changes: [], dnsChecked: false };
        const conflict = (code: string, message: string) => {
          item.action = "conflict";
          item.code = code;
          item.message = message;
        };
        const zone = state.zones.find((z) => z.name === entry.domain && z.domainId !== null);
        const target = parseDeploymentInput(entry.target);
        if (!isValidHostname(entry.hostname)) conflict("invalid_hostname", `${entry.hostname} is not a valid hostname.`);
        else if (!zone) conflict("domain_missing", `${entry.domain} is not one of this panel's domains.`);
        else if (!zone.enabled) conflict("domain_disabled", `${entry.domain} is not enabled.`);
        else if (zone.missing) conflict("domain_missing", `${entry.domain} is no longer in the Cloudflare account.`);
        else if (!entry.hostname.endsWith(`.${zone.proxyBase}`) && entry.hostname !== zone.proxyBase) conflict("hostname_outside_domain", `${entry.hostname} is not under ${zone.proxyBase}.`);
        else if (!target) conflict("invalid_target", `${entry.target} is not a Convex address.`);
        else if (existing && existing.deploymentGroup !== deployment.group) conflict("hostname_taken", `${entry.hostname} is already used by another deployment (route ${existing.id}).`);
        else if (existing) {
          if (existing.target !== entry.target) item.changes.push("target");
          if (existing.enabled !== entry.enabled) item.changes.push("enabled");
          if ((existing.projectLabel ?? null) !== deployment.projectLabel) item.changes.push("projectLabel");
          if (entry.kind === "cloud" && (deployment.primary === entry.hostname) !== existing.isPrimary) item.changes.push("primary");
          item.action = item.changes.length > 0 ? "update" : "unchanged";
        } else if (entry.hostname.startsWith("dnsrecord.")) {
          conflict("dns_record_exists", `${entry.hostname} already has a DNS record.`);
          item.dnsChecked = true;
        } else {
          const have = new Set(groupRows(deployment.group).filter((r) => r.kind === "cloud").map((r) => r.hostname));
          const already = created.get(deployment.group) ?? 0;
          if (entry.kind === "cloud" && have.size + already >= MAX_ALIASES_PER_DEPLOYMENT) conflict("too_many_hostnames", `A deployment can have at most ${MAX_ALIASES_PER_DEPLOYMENT} hostnames.`);
          else {
            item.action = "create";
            item.dnsChecked = true;
            if (entry.kind === "cloud") created.set(deployment.group, already + 1);
          }
        }
        // A site route is never created alone when its cloud route is a conflict.
        const previous = planned[index - 1];
        if (entry.kind === "site" && item.action === "create" && previous?.item.kind === "cloud" && previous.item.action === "conflict") {
          conflict("paired_route_conflict", `${entry.hostname} is created together with ${previous.item.hostname}, which cannot be imported.`);
        }
        planned.push({ item, document: { group: deployment.group, projectLabel: deployment.projectLabel, primary: deployment.primary }, entry, existing });
      }
    }
    return planned;
  }

  on("POST", "/api/import", true, null, ({ body, query }) => {
    const parsedDoc = importDocumentSchema.safeParse(body);
    if (!parsedDoc.success) {
      const issue = parsedDoc.error.issues[0];
      throw fail(400, "invalid_request", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "Invalid request."}`, "This file is not a Convex Relay export. Use a file created by Export.");
    }
    const doc = parsedDoc.data;
    const planned = planImport(doc);
    const dryRun = query.get("dryRun") === "1";
    const cursor = Number(query.get("cursor") ?? 0);
    if (dryRun) {
      const by = (action: ImportItem["action"]) => planned.filter((p) => p.item.action === action).map((p) => p.item);
      return parseExact(
        importDryRunResponseSchema,
        { dryRun: true, plan: { creates: by("create"), updates: by("update"), unchanged: by("unchanged"), conflicts: by("conflict") }, checkedThrough: planned.length, nextCursor: null, total: planned.length, warnings: [] },
        "import dry run",
      );
    }
    const results: ImportResult[] = [];
    let units = 0;
    let at = cursor;
    // Work in pairs (a cloud route and the site route that follows it) until the request budget is used.
    while (at < planned.length) {
      const pair = [planned[at]!];
      if (planned[at]!.item.kind === "cloud" && planned[at + 1]?.item.kind === "site") pair.push(planned[at + 1]!);
      const cost = pair.reduce((n, p) => n + (p.item.action === "create" ? 9 : p.item.action === "update" ? 5 : 0), 0);
      if (units > 0 && units + cost > MAX_IMPORT_UNITS) break;
      units += cost;
      for (const p of pair) {
        const { item } = p;
        const done = (status: ImportResult["status"], code: string | null = null, message: string | null = null) =>
          results.push({ index: item.index, hostname: item.hostname, kind: item.kind, status, code, message });
        if (item.action === "conflict") done("skipped", item.code, item.message);
        else if (item.action === "unchanged") done("unchanged");
        else if (item.action === "update") {
          const route = state.routes.find((r) => r.hostname === item.hostname)!;
          if (item.changes.includes("target")) route.target = p.entry.target;
          if (item.changes.includes("enabled")) {
            route.enabled = p.entry.enabled;
            route.status = p.entry.enabled ? "pending_cert" : "disabled";
          }
          if (item.changes.includes("projectLabel")) for (const r of groupRows(route.deploymentGroup)) r.projectLabel = p.document.projectLabel;
          if (item.changes.includes("primary")) setPrimary(groupRows(route.deploymentGroup), route);
          route.updatedAt = stamp();
          done("updated");
        } else {
          const zone = state.zones.find((z) => z.name === p.entry.domain)!;
          const t = stamp();
          const route: MockRoute = {
            id: nextId("rt"),
            hostname: p.entry.hostname,
            kind: p.entry.kind,
            target: p.entry.target,
            enabled: p.entry.enabled,
            status: p.entry.enabled ? "pending_cert" : "disabled",
            statusDetail: p.entry.enabled ? null : "Paused by you (was pending_cert).",
            lastCheckedAt: null,
            projectLabel: p.document.projectLabel,
            deploymentGroup: p.document.group,
            domainId: zone.domainId!,
            domainName: zone.name,
            cfResourceType: "workers_domain",
            cfResourceId: nextId("cf"),
            createdAt: t,
            updatedAt: t,
            isPrimary: p.document.primary === p.entry.hostname || (p.entry.kind === "site" && p.document.primary === partnerHost({ hostname: p.entry.hostname, kind: "site" })),
            lastSeenAt: null,
            provisionedAtMs: now(),
            polls: 0,
            checkedMs: null,
          };
          state.routes.push(route);
          done("created");
        }
      }
      at += pair.length;
    }
    const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
    for (const r of results) counts[r.status] += 1;
    const remaining = planned.slice(at).map((p) => ({ index: p.item.index, hostname: p.item.hostname, kind: p.item.kind }));
    log("transfer.import", null, counts.failed > 0 ? "error" : "ok", `created=${counts.created} updated=${counts.updated} skipped=${counts.skipped} failed=${counts.failed}`);
    return parseExact(
      importApplyResponseSchema,
      { dryRun: false, results, remaining, nextCursor: remaining.length > 0 ? at : null, total: planned.length, counts, warnings: [], note: counts.created + counts.updated > 0 ? PROPAGATION_NOTE : null },
      "import result",
    );
  });

  // --- Real visitor IP (CLIENT_IP_SECRETS) ---------------------------------

  const invalid = (issues: { path: PropertyKey[]; message: string }[]) => {
    const issue = issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return fail(400, "invalid_request", `${where}${issue?.message ?? "Invalid request."}`, "Fix the request body and retry.");
  };
  const parseBody = <T,>(schema: ZodType<T>, body: unknown): T => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw invalid(parsed.error.issues);
    return parsed.data;
  };
  const appName = (group: string): string | null => {
    const rows = groupRows(group);
    if (rows.length === 0) return null;
    const primary = rows.find((r) => r.kind === "cloud" && r.isPrimary) ?? rows.find((r) => r.kind === "cloud") ?? rows[0]!;
    return primary.projectLabel ?? primary.hostname;
  };
  const appForHost = (siteHost: string, taken: Set<string>): string | null => {
    const name = siteHost.split(".")[0];
    const groups = [...new Set(state.routes.filter((r) => parseDeploymentInput(r.target) === name).map((r) => r.deploymentGroup))].sort();
    return groups.find((g) => !taken.has(g)) ?? null;
  };
  const clientIpState = (): ClientIpListResponse => {
    const ci = state.clientIp;
    const configs: ClientIpConfigDto[] = [...ci.configs]
      .sort((a, b) => (a.siteHost < b.siteHost ? -1 : 1))
      .map((c) => {
        const name = c.deploymentGroup === null ? null : appName(c.deploymentGroup);
        return { id: c.id, siteHost: c.siteHost, paths: [...c.paths], secret: c.secret, deploymentGroup: name === null ? null : c.deploymentGroup, appName: name, secretSetAt: c.secretSetAt, createdAt: c.createdAt, updatedAt: c.updatedAt };
      });
    const json = combinedOf(ci.configs);
    const version = mockVersion(json);
    return {
      configs,
      combined: { json, version, entries: ci.configs.length, bytes: new TextEncoder().encode(json).length, skipped: [] },
      applied: { version: ci.appliedVersion, at: ci.appliedAt },
      changedAt: ci.changedAt,
      pending: version !== ci.appliedVersion && (ci.configs.length > 0 || ci.appliedVersion !== null),
    };
  };
  const newSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  const clientIpOrThrow = (id: string) => {
    const c = state.clientIp.configs.find((x) => x.id === id);
    if (!c) throw fail(404, "client_ip_not_found", "No Real visitor IP setup with this id.", "Reload the page; it may have been removed.");
    return c;
  };
  const staleClientIp = () => fail(409, "conflict", "This Real visitor IP setup was changed somewhere else.", "Reload it and apply your change again.");
  const hostTakenClientIp = (id: string) => fail(409, "client_ip_host_taken", "This Convex site host already has a Real visitor IP setup.", "Open that setup instead, or remove it first.", undefined, { id });
  const changedClientIp = () => (state.clientIp.changedAt = stamp());

  on("GET", "/api/client-ip", true, clientIpListResponseSchema, () => clientIpState());

  on("POST", "/api/client-ip", true, clientIpListResponseSchema, ({ body }) => {
    const b = parseBody(clientIpCreateRequestSchema, body);
    const existing = state.clientIp.configs.find((c) => c.siteHost === b.siteHost);
    if (existing) throw hostTakenClientIp(existing.id);
    if (b.deploymentGroup !== null) {
      groupOrThrow(b.deploymentGroup);
      if (state.clientIp.configs.some((c) => c.deploymentGroup === b.deploymentGroup)) throw fail(409, "client_ip_exists", "This app already has a Real visitor IP setup.", "Reload the app; its setup is shown there.");
    }
    const t = stamp();
    state.clientIp.configs.push({ id: nextId("cip"), siteHost: b.siteHost, deploymentGroup: b.deploymentGroup, paths: b.paths, secret: newSecret(), secretSetAt: t, createdAt: t, updatedAt: t });
    changedClientIp();
    log("client_ip.create", b.siteHost, "ok", `paths=${b.paths.length}`);
    return new Reply(201, clientIpState());
  });

  on("POST", "/api/client-ip/import", true, clientIpImportResponseSchema, ({ body }) => {
    const b = parseBody(clientIpImportRequestSchema, body);
    const parsed = parseClientIpSecretsImport(b.json);
    if (!parsed.ok) throw fail(400, "invalid_client_ip_json", parsed.message, "Paste the whole CLIENT_IP_SECRETS line exactly as it is on the relay.");
    const ci = state.clientIp;
    const taken = new Set(ci.configs.flatMap((c) => (c.deploymentGroup !== null && appName(c.deploymentGroup) !== null ? [c.deploymentGroup] : [])));
    const results: ClientIpImportResult[] = [];
    const t = stamp();
    for (const e of parsed.entries) {
      const row = ci.configs.find((c) => c.siteHost === e.siteHost);
      if (row) {
        const linked = row.deploymentGroup !== null && appName(row.deploymentGroup) !== null ? row.deploymentGroup : null;
        const group = linked ?? appForHost(e.siteHost, taken);
        if (group !== null) taken.add(group);
        const same = row.secret === e.secret && row.paths.join("\n") === e.paths.join("\n") && group === row.deploymentGroup;
        if (!same) {
          if (row.secret !== e.secret) row.secretSetAt = t;
          Object.assign(row, { secret: e.secret, paths: [...e.paths], deploymentGroup: group, updatedAt: stamp() });
        }
        results.push({ siteHost: e.siteHost, status: same ? "unchanged" : "updated", deploymentGroup: group, appName: group === null ? null : appName(group) });
      } else {
        const group = appForHost(e.siteHost, taken);
        if (group !== null) taken.add(group);
        ci.configs.push({ id: nextId("cip"), siteHost: e.siteHost, deploymentGroup: group, paths: [...e.paths], secret: e.secret, secretSetAt: t, createdAt: t, updatedAt: t });
        results.push({ siteHost: e.siteHost, status: "created", deploymentGroup: group, appName: group === null ? null : appName(group) });
      }
    }
    if (results.some((r) => r.status !== "unchanged")) changedClientIp();
    const current = clientIpState();
    const markedApplied = buildClientIpSecretsJson(parsed.entries) === current.combined.json && ci.appliedVersion !== current.combined.version;
    if (markedApplied) {
      ci.appliedVersion = current.combined.version;
      ci.appliedAt = t;
    }
    const count = (s: string) => results.filter((r) => r.status === s).length;
    log("client_ip.import", null, "ok", `created=${count("created")} updated=${count("updated")} unchanged=${count("unchanged")}`);
    return { results, markedApplied, state: clientIpState() };
  });

  on("POST", "/api/client-ip/applied", true, clientIpListResponseSchema, ({ body }) => {
    const b = parseBody(clientIpAppliedRequestSchema, body);
    const current = clientIpState();
    if (b.version !== current.combined.version) throw fail(409, "client_ip_changed", "The combined value changed after you copied it.", "Copy the new line, paste it into the relay secret, then mark it again.", undefined, { version: current.combined.version });
    state.clientIp.appliedVersion = b.version;
    state.clientIp.appliedAt = stamp();
    log("client_ip.applied", null, "ok", `entries=${current.combined.entries}`);
    return clientIpState();
  });

  on("POST", "/api/client-ip/apply-relay", true, clientIpListResponseSchema, ({ body }) => {
    const b = parseBody(clientIpApplyRelayRequestSchema, body);
    const current = clientIpState();
    if (b.version !== current.combined.version) throw fail(409, "client_ip_changed", "The combined value changed after you opened this.", "Review the new line, then apply it again.", undefined, { version: current.combined.version });
    if (current.combined.entries === 0) throw fail(409, "client_ip_empty", "There is nothing to apply: the line has no apps, and applying it would turn Real visitor IP off for every app.", "Add an app first. To turn it off on purpose, change the relay secret by hand.");
    state.clientIp.appliedVersion = b.version;
    state.clientIp.appliedAt = stamp();
    log("client_ip.apply_relay", null, "ok", `entries=${current.combined.entries}`);
    return clientIpState();
  });

  on("PATCH", "/api/client-ip/:id", true, clientIpListResponseSchema, ({ params, body }) => {
    const b = parseBody(clientIpPatchRequestSchema, body);
    const c = clientIpOrThrow(params[0]!);
    if (b.expectedUpdatedAt !== c.updatedAt) throw staleClientIp();
    if (b.siteHost !== undefined && b.siteHost !== c.siteHost) {
      const other = state.clientIp.configs.find((x) => x.siteHost === b.siteHost);
      if (other) throw hostTakenClientIp(other.id);
    }
    if (b.deploymentGroup !== undefined && b.deploymentGroup !== c.deploymentGroup) groupOrThrow(b.deploymentGroup);
    const next = { siteHost: b.siteHost ?? c.siteHost, paths: b.paths ?? c.paths, deploymentGroup: b.deploymentGroup ?? c.deploymentGroup };
    const changed = next.siteHost !== c.siteHost || next.paths.join("\n") !== c.paths.join("\n") || next.deploymentGroup !== c.deploymentGroup;
    if (changed) {
      Object.assign(c, next, { updatedAt: stamp() });
      changedClientIp();
      log("client_ip.update", c.siteHost);
    }
    return clientIpState();
  });

  on("POST", "/api/client-ip/:id/rotate", true, clientIpListResponseSchema, ({ params, body }) => {
    const b = parseBody(clientIpRotateRequestSchema, body);
    const c = clientIpOrThrow(params[0]!);
    if (b.expectedUpdatedAt !== c.updatedAt) throw staleClientIp();
    const t = stamp();
    Object.assign(c, { secret: newSecret(), secretSetAt: t, updatedAt: t });
    changedClientIp();
    log("client_ip.rotate", c.siteHost);
    return clientIpState();
  });

  on("DELETE", "/api/client-ip/:id", true, clientIpListResponseSchema, ({ params }) => {
    const c = clientIpOrThrow(params[0]!);
    state.clientIp.configs = state.clientIp.configs.filter((x) => x !== c);
    changedClientIp();
    log("client_ip.delete", c.siteHost);
    return clientIpState();
  });

  // --- fetch entry point ---------------------------------------------------

  async function handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const req = new Request(new URL(raw, "http://mock.local").toString(), init);
    const url = new URL(req.url, "http://mock.local");
    const method = req.method.toUpperCase();
    if (latency > 0) await new Promise((r) => setTimeout(r, latency * (0.5 + Math.random())));

    if (forcedFailure && url.pathname.startsWith("/api") && !url.pathname.startsWith("/api/auth")) {
      const f = forcedFailure;
      forcedFailure = null;
      return json(f.status, { error: { code: f.code, message: "Forced failure for testing.", hint: "Try again." } });
    }
    for (const [m, pattern, authed, schema, handler] of routes) {
      if (m !== method) continue;
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      try {
        if (authed && !state.session) throw fail(401, "unauthenticated", "Sign in required.", "Log in, then retry the request.");
        let body: any = {};
        if (method !== "GET" && method !== "DELETE") {
          if (!/^application\/json/i.test(req.headers.get("content-type") ?? "")) throw fail(415, "unsupported_media_type", "Only application/json is accepted.", "Send Content-Type: application/json.");
          const text = await req.text();
          try { body = text ? JSON.parse(text) : {}; } catch { throw fail(400, "invalid_json", "Request body is not valid JSON.", "Send a JSON object."); }
        } else if (method === "DELETE") {
          const text = await req.text().catch(() => "");
          try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
        }
        const result = handler({ body, query: url.searchParams, params: match.slice(1) });
        save();
        const status = result instanceof Reply ? result.status : 200;
        const payload = result instanceof Reply ? result.body : result;
        // The answer must be exactly what the real API's schema describes (the import handler checked its own).
        const checked = schema ? parseExact(schema, payload, `${method} ${url.pathname}`) : payload;
        return json(status, checked);
      } catch (error) {
        save();
        if (error instanceof HttpError) {
          return json(
            error.status,
            { error: { code: error.code, message: error.message, hint: error.hint, ...(error.details ? { details: error.details } : {}) } },
            error.headers,
          );
        }
        throw error;
      }
    }
    return json(404, { error: { code: "not_found", message: "Not found.", hint: "Check the path." } });
  }

  return {
    fetch: (input, init) => handle(input, init),
    get state() {
      return state;
    },
    controls: {
      reset(next) {
        scenario = next ?? scenario;
        state = seed(scenario, now());
        save();
      },
      expireSession() {
        state.session = false;
        save();
      },
      touchRoute(id) {
        const r = id ? state.routes.find((x) => x.id === id) : state.routes.find((x) => x.kind === "cloud" && !x.pinned);
        if (!r) return null;
        // Someone else saved something on this deployment: every route carries the new version.
        const t = iso(now() + 5);
        for (const x of groupRows(r.deploymentGroup)) x.updatedAt = t;
        save();
        return r.id;
      },
      turnEchOn(zoneName = "example.com") {
        const z = state.zones.find((x) => x.name === zoneName);
        if (z) z.ech = "on";
        save();
      },
      deleteExternalRoute(domainName: string) {
        const d = state.external.find((x) => x.name === domainName);
        if (d) d.route = { state: "missing", pattern: d.route.pattern, id: null, detail: `There is no route ${d.route.pattern} for the relay.` };
      },
      verifyAllRecords() {
        for (const r of state.routes) if (externalFor(r)) r.polls = Math.max(r.polls, 7);
        save();
      },
      lockLogin(seconds = 20) {
        state.lockedUntil = now() + seconds * 1000;
        save();
      },
      failNext(status, code) {
        forcedFailure = { status, code };
      },
      failNextDelete() {
        failDelete = true;
      },
    },
  };
}
