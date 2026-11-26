/**
 * In-repo mock of the admin API. It implements every endpoint the dashboard uses, including the
 * failure cases (E1-E25), so the UI can be developed, demoed and tested without a backend or a
 * Cloudflare account. It speaks through the same `fetch` interface as the real API: install it with
 * `installMock()` (browser, VITE_MOCK=1) or pass `server.fetch` to `vi.stubGlobal("fetch", ...)` in tests.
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
  auditQuerySchema,
  buildHostnamePair,
  convexUrls,
  isValidHostname,
  parseDeploymentInput,
} from "@convex-relay/shared";
import type { AuditEntryDto, ZoneSummary } from "@convex-relay/shared";
import type { DnsRecord, DnsRecordsCard, ExternalDomain, RouteDto, RouteStatus } from "../api/types";

export type Scenario = "demo" | "setup" | "fresh";

export interface MockOptions {
  scenario?: Scenario;
  /** Artificial latency per request, in ms. 0 in tests. */
  latency?: number;
  /** Seconds a new Mode A route stays in `pending_cert` before it turns active. */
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

interface MockRoute extends RouteDto {
  /** ms epoch when the Cloudflare resource was created; status is derived from the age. */
  provisionedAtMs: number;
  /** For Mode B: how many status checks happened (records verify as this grows). */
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
}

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
    over: Partial<MockRoute> & Pick<MockRoute, "hostname" | "kind" | "targetUrl" | "domainName" | "deploymentGroup" | "domainId">,
  ): MockRoute => ({
    id: `rt-${n}`,
    mode: "cloudflare",
    projectLabel: null,
    enabled: true,
    status: "active",
    statusDetail: null,
    lastCheckedAt: iso(nowMs - 12 * 60_000),
    isPrimary: false,
    lastSeenAt: iso(nowMs - 2 * 60_000),
    createdAt: iso(nowMs - 30 * hour),
    updatedAt: iso(nowMs - 30 * hour),
    provisionedAtMs: nowMs - 30 * hour,
    polls: 0,
    checkedMs: nowMs - 12 * 60_000,
    ...over,
  });
  state.routes = [
    // A storefront with two addresses: the primary one and an alias on a second domain.
    route(1, { hostname: "shop.proxy.example.com", kind: "cloud", targetUrl: "https://calm-otter-456.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-shop", projectLabel: "Storefront", isPrimary: true }),
    route(2, { hostname: "shop-site.proxy.example.com", kind: "site", targetUrl: "https://calm-otter-456.convex.site", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-shop", projectLabel: "Storefront", isPrimary: true }),
    // An alias of the same deployment on a domain whose ECH is on (E10, E24).
    route(3, { hostname: "shop.relay.example.net", kind: "cloud", targetUrl: "https://calm-otter-456.convex.cloud", domainName: "example.net", domainId: "dom-net", deploymentGroup: "grp-shop", projectLabel: "Storefront", lastSeenAt: iso(nowMs - 26 * hour) }),
    route(4, { hostname: "shop-site.relay.example.net", kind: "site", targetUrl: "https://calm-otter-456.convex.site", domainName: "example.net", domainId: "dom-net", deploymentGroup: "grp-shop", projectLabel: "Storefront" }),
    // Still getting its certificate: becomes active a few seconds after the demo starts.
    route(5, { hostname: "chat.proxy.example.com", kind: "cloud", targetUrl: "https://happy-animal-123.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-chat", projectLabel: "Team chat", isPrimary: true, provisionedAtMs: nowMs - 5_000, createdAt: iso(nowMs - 5_000), lastSeenAt: null, lastCheckedAt: null, checkedMs: null }),
    route(6, { hostname: "chat-site.proxy.example.com", kind: "site", targetUrl: "https://happy-animal-123.convex.site", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-chat", projectLabel: "Team chat", isPrimary: true, provisionedAtMs: nowMs - 5_000, createdAt: iso(nowMs - 5_000), lastSeenAt: null, lastCheckedAt: null, checkedMs: null }),
    // A healthy app without a webhook address.
    route(9, { hostname: "notes.proxy.example.com", kind: "cloud", targetUrl: "https://gentle-lark-318.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-notes", projectLabel: "Notes", isPrimary: true, lastSeenAt: iso(nowMs - 40 * 60_000) }),
    // A broken one (E7 left an error behind).
    route(7, { hostname: "habits.proxy.example.com", kind: "cloud", targetUrl: "https://quiet-otter-007.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-habits", projectLabel: "Habit tracker", isPrimary: true, pinned: "error", status: "error", statusDetail: "The Cloudflare hostname could not be attached. Delete this route and add it again.", lastSeenAt: null }),
    route(8, { hostname: "booking.proxy.example.com", kind: "cloud", targetUrl: "https://brave-fox-042.convex.cloud", domainName: "example.com", domainId: "dom-main", deploymentGroup: "grp-booking", projectLabel: "Booking page", isPrimary: true, enabled: false, pinned: "disabled", status: "disabled", lastSeenAt: null }),
  ];
  // Enough history to exercise "Load more" (page size 20).
  const actions: [string, string | null, "ok" | "error", string | null][] = [
    ["auth.login", "demo", "ok", "totp"],
    ["route.create", "shop.proxy.example.com", "ok", null],
    ["zone.ech_off", "example.com", "ok", null],
    ["zone.update", "example.com", "ok", "enabled"],
    ["route.update", "shop.proxy.example.com", "ok", "target"],
    ["route.create", "habits.proxy.example.com", "error", "cloudflare_error"],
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
  ) {}
}
const fail = (status: number, code: string, message: string, hint: string, headers?: Record<string, string>) =>
  new HttpError(status, code, message, hint, headers);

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
    lockLogin: (seconds?: number) => void;
    failNext: (status: number, code: string) => void;
  };
}

export function createMockServer(options: MockOptions = {}): MockServer {
  const now = options.now ?? (() => Date.now());
  const certMs = (options.certSeconds ?? 12) * 1000;
  const latency = options.latency ?? 0;
  let scenario: Scenario = options.scenario ?? "demo";
  let state = load() ?? seed(scenario, now());
  let forcedFailure: { status: number; code: string } | null = null;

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

  const nextId = (prefix: string) => `${prefix}-${state.seq++}`;
  const log = (action: string, subject: string | null, result: "ok" | "error" = "ok", detail: string | null = null, actor = state.admin?.username ?? "anonymous") => {
    state.audit.unshift({ id: state.nextAuditId++, at: iso(now()), actor, action, subject, result, detail });
  };

  // --- derived state -------------------------------------------------------

  function externalFor(route: RouteDto): ExternalDomain | undefined {
    return state.external.find((d) => d.id === route.domainId);
  }

  function dnsCard(route: MockRoute): DnsRecordsCard | null {
    const ext = externalFor(route);
    if (!ext) return null;
    const hostZone = ext.hostZoneName;
    const p = route.polls;
    const mk = (id: string, purpose: DnsRecord["purpose"], type: DnsRecord["type"], name: string, value: string, needed: number): DnsRecord => ({
      id: `${route.id}-${id}`,
      purpose,
      type,
      name,
      value,
      status: p >= needed ? "verified" : "pending",
      detail: null,
    });
    return {
      hostname: route.hostname,
      domain: ext.name,
      fallbackOrigin: `saas.${hostZone}`,
      records: [
        mk("traffic", "traffic", "CNAME", route.hostname, `saas.${hostZone}`, 3),
        mk("ownership", "ownership", "TXT", `_cf-custom-hostname.${route.hostname}`, "4f1f9d1b-6a0c-4d8e-9d73-0b1d5f7a2c11", 4),
        mk("cert", "cert", "TXT", `_acme-challenge.${route.hostname}`, "kQ3m8f0hZ2n7bV9xT1cR5yPaW6uLdE4sJgHoNiMvBqA", 5),
      ],
    };
  }

  function statusOf(route: MockRoute): { status: RouteStatus; detail: string | null } {
    if (route.pinned) return { status: route.pinned, detail: route.statusDetail };
    if (!route.enabled) return { status: "disabled", detail: null };
    if (externalFor(route)) {
      const card = dnsCard(route)!;
      const allVerified = card.records.every((r) => r.status === "verified");
      if (!allVerified) return { status: "pending_dns", detail: "Waiting for the DNS records to appear at your DNS provider." };
      return route.polls >= 7 ? { status: "active", detail: null } : { status: "pending_cert", detail: null };
    }
    const age = now() - route.provisionedAtMs;
    if (age < 2_000) return { status: "provisioning", detail: null };
    if (age < certMs) return { status: "pending_cert", detail: null };
    return { status: "active", detail: null };
  }

  function view(route: MockRoute): RouteDto {
    const { status, detail } = statusOf(route);
    const { provisionedAtMs: _p, polls: _n, pinned: _pin, checkedMs: _c, ...dto } = route;
    return { ...dto, status, statusDetail: detail };
  }

  function zoneFor(route: RouteDto): MockZone | undefined {
    return state.zones.find((z) => z.domainId === route.domainId);
  }

  function domainInfo(route: RouteDto) {
    const ext = externalFor(route);
    if (ext) return { id: ext.id, name: ext.name, mode: "external" as const, proxyBase: ext.proxyBase, enabled: true, ech: null };
    const z = zoneFor(route);
    return { id: route.domainId, name: route.domainName, mode: "cloudflare" as const, proxyBase: z?.proxyBase ?? `proxy.${route.domainName}`, enabled: z?.enabled ?? true, ech: z?.ech ?? null };
  }

  function checksFor(route: MockRoute) {
    const { status } = statusOf(route);
    const ext = externalFor(route);
    const stamp = route.checkedMs ? iso(route.checkedMs) : null;
    const z = zoneFor(route);
    const items = [
      { key: "hostname" as const, state: status === "error" ? ("failed" as const) : status === "provisioning" ? ("pending" as const) : ("ok" as const), at: stamp, detail: status === "error" ? route.statusDetail : null },
      ...(ext
        ? [{ key: "dns" as const, state: status === "pending_dns" ? ("pending" as const) : ("ok" as const), at: stamp, detail: null }]
        : []),
      { key: "certificate" as const, state: status === "active" || status === "disabled" ? ("ok" as const) : status === "error" ? ("unknown" as const) : ("pending" as const), at: stamp, detail: null },
      ...(!ext && z ? [{ key: "ech" as const, state: z.ech === "off" ? ("ok" as const) : ("failed" as const), at: stamp, detail: z.ech === "on" ? "ECH is on for this domain." : null }] : []),
      { key: "relay" as const, state: status === "active" ? ("ok" as const) : status === "disabled" ? ("unknown" as const) : ("pending" as const), at: stamp, detail: null },
    ];
    return items;
  }

  function detailOf(route: MockRoute) {
    const group = state.routes.filter((r) => r.deploymentGroup === route.deploymentGroup);
    return {
      route: view(route),
      domain: domainInfo(route),
      siblings: group.filter((r) => r.id !== route.id).map(view),
      checks: checksFor(route),
      dnsRecords: dnsCard(route),
    };
  }

  // --- helpers -------------------------------------------------------------

  const find = (id: string): MockRoute => {
    const r = state.routes.find((x) => x.id === id);
    if (!r) throw fail(404, "not_found", "Route not found.", "It may have been deleted. Reload the list.");
    return r;
  };

  const domainChoice = (domainId: string) => {
    const z = state.zones.find((x) => x.domainId === domainId || x.id === domainId);
    if (z) return { kind: "zone" as const, zone: z };
    const e = state.external.find((x) => x.id === domainId);
    if (e) return { kind: "external" as const, external: e };
    throw fail(400, "unknown_domain", "That domain is not set up yet.", "Enable it under Domains first.");
  };

  function createPair(
    group: string,
    domainId: string,
    name: string,
    target: string,
    includeSite: boolean,
    label: string | null,
    isPrimary: boolean,
    saveAnyway: boolean,
  ): MockRoute[] {
    const choice = domainChoice(domainId);
    if (choice.kind === "zone") {
      if (choice.zone.missing) throw fail(409, "zone_missing", "This zone is no longer in your Cloudflare account.", "Add the domain back to Cloudflare or choose another domain.");
      if (!choice.zone.enabled) throw fail(409, "domain_disabled", "This domain is not enabled.", "Enable it under Domains first.");
    }
    const base = choice.kind === "zone" ? choice.zone.proxyBase : choice.external.proxyBase;
    const domainName = choice.kind === "zone" ? choice.zone.name : choice.external.name;
    const stableDomainId = choice.kind === "zone" ? (choice.zone.domainId ??= `dom-${choice.zone.id.slice(0, 8)}`) : choice.external.id;
    if (choice.kind === "zone") choice.zone.updatedAt ??= iso(now());

    const deployment = parseDeploymentInput(target);
    if (!deployment) throw fail(400, "invalid_target", "That is not a Convex address.", "Paste a deployment name or a https://<name>.convex.cloud or .convex.site URL.");
    if (deployment.endsWith("-000") && !saveAnyway) {
      throw fail(422, "target_unreachable", "This Convex deployment did not answer.", "Check the name, or save anyway if you will create it later.");
    }
    if (name === "ratelimit") throw fail(429, "rate_limited", "Cloudflare is asking us to slow down.", "Wait a minute and try again.", { "retry-after": "30" });
    const pair = buildHostnamePair(name, base);
    if (!pair.ok) throw fail(400, "invalid_hostname", "That name does not make a valid address.", "Use letters, digits and hyphens only.");
    const wanted = includeSite ? [pair.cloud, pair.site] : [pair.cloud];
    for (const hostname of wanted) {
      if (name === "taken" || state.routes.some((r) => r.hostname === hostname)) {
        throw fail(409, "hostname_taken", `${hostname} is already used by another route.`, "Pick a different name, or open the existing route.");
      }
    }
    if (name === "dnsrecord") throw fail(409, "dns_record_exists", `${pair.cloud} already has a DNS record.`, "Delete that record in Cloudflare DNS, or pick another name.");

    const urls = convexUrls(deployment);
    const t = now();
    const make = (hostname: string, kind: "cloud" | "site"): MockRoute => ({
      id: nextId("rt"),
      domainId: stableDomainId,
      domainName,
      mode: choice.kind === "zone" ? "cloudflare" : "external",
      deploymentGroup: group,
      projectLabel: label,
      hostname,
      kind,
      targetUrl: kind === "cloud" ? urls.cloud : urls.site,
      enabled: true,
      status: "provisioning",
      statusDetail: null,
      lastCheckedAt: null,
      isPrimary,
      lastSeenAt: null,
      createdAt: iso(t),
      updatedAt: iso(t),
      provisionedAtMs: t,
      polls: 0,
      checkedMs: null,
    });
    const created = [make(pair.cloud, "cloud"), ...(includeSite ? [make(pair.site, "site")] : [])];
    state.routes.push(...created);
    return created;
  }

  function groupOf(groupId: string): MockRoute[] {
    const routes = state.routes.filter((r) => r.deploymentGroup === groupId);
    if (routes.length === 0) throw fail(404, "not_found", "Deployment not found.", "It may have been deleted. Reload the list.");
    return routes;
  }

  function reminderFor(routes: MockRoute[]): DnsRecord[] {
    return routes.flatMap((r) => dnsCard(r)?.records ?? []);
  }

  // --- router --------------------------------------------------------------

  type Ctx = { body: any; query: URLSearchParams; params: string[] };
  type Handler = (c: Ctx) => unknown | Response;
  const routes: [string, RegExp, boolean, Handler][] = [];
  const on = (method: string, pattern: string, authed: boolean, handler: Handler) =>
    routes.push([method, new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, "([^/]+)")}$`), authed, handler]);

  on("GET", "/api/auth/status", false, () => ({ setupRequired: state.admin === null, authMode: "password_totp" }));

  on("POST", "/api/auth/setup/start", false, ({ body }) => {
    if (state.admin) throw fail(403, "setup_unavailable", "Setup is already complete.", "Setup only works while no admin exists. To start over, run `pnpm admin:reset`.");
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

  on("POST", "/api/auth/setup/finish", false, ({ body }) => {
    if (state.admin) throw fail(403, "setup_unavailable", "Setup is already complete.", "Setup only works while no admin exists.");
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

  on("POST", "/api/auth/login", false, ({ body }) => {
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
      log("auth.login", null, "error", "bad_credentials", "anonymous");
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

  on("POST", "/api/auth/logout", true, () => {
    log("auth.logout", state.admin?.username ?? null);
    state.session = false;
    return { ok: true };
  });
  on("POST", "/api/auth/logout-all", true, () => {
    log("auth.logout_all", state.admin?.username ?? null);
    state.session = false;
    return { ok: true };
  });
  on("GET", "/api/me", true, () => ({ username: state.admin?.username ?? "demo", sessionExpiresAt: iso(now() + 7 * 86_400_000) }));

  on("GET", "/api/health", true, () => {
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
            { name: "Zone > SSL and Certificates > Edit", required: false, status: "unverified", detail: "Only needed for external domains." },
          ],
        },
      },
    };
  });

  const zoneDto = (z: MockZone): ZoneSummary & { domainId?: string } => ({
    id: z.id,
    name: z.name,
    status: z.status,
    configured: z.domainId !== null,
    enabled: z.enabled,
    proxyBase: z.proxyBase,
    defaultProxyBase: `proxy.${z.name}`,
    routeCount: state.routes.filter((r) => r.domainId === z.domainId && z.domainId !== null && r.kind === "cloud").length,
    ech: z.missing ? null : z.ech,
    echError: z.missing ? { code: "zone_missing", message: "The zone is no longer in this Cloudflare account.", hint: "Add it back to Cloudflare." } : null,
    missing: z.missing,
    updatedAt: z.updatedAt,
    ...(z.domainId ? { domainId: z.domainId } : {}),
  });

  on("GET", "/api/zones", true, () => ({ zones: state.zones.map(zoneDto) }));
  on("PATCH", "/api/zones/:zoneId", true, ({ body, params }) => {
    const z = state.zones.find((x) => x.id === params[0]);
    if (!z) throw fail(404, "not_found", "Zone not found.", "Reload the list.");
    if ("expectedUpdatedAt" in body && body.expectedUpdatedAt !== z.updatedAt) throw fail(409, "conflict", "This changed elsewhere.", "Reload and try again.");
    if (typeof body.enabled === "boolean") z.enabled = body.enabled;
    if (typeof body.proxyBase === "string") {
      const v = body.proxyBase.trim().toLowerCase();
      if (v !== "" && (!isValidHostname(v) || !(v === z.name || v.endsWith(`.${z.name}`)))) {
        throw fail(400, "invalid_request", `proxyBase: The address must be ${z.name} or end with .${z.name}.`, "Fix the request body and retry.");
      }
      z.proxyBase = v === "" ? z.name : v;
    }
    z.domainId ??= `dom-${z.id.slice(0, 8)}`;
    z.updatedAt = iso(now() + 1);
    log("zone.update", z.name);
    return { zone: { id: z.id, name: z.name, enabled: z.enabled, proxyBase: z.proxyBase, updatedAt: z.updatedAt } };
  });
  on("POST", "/api/zones/:zoneId/ech-off", true, ({ params }) => {
    const z = state.zones.find((x) => x.id === params[0]);
    if (!z) throw fail(404, "not_found", "Zone not found.", "Reload the list.");
    if (scenario === "fresh") {
      log("zone.ech_off", z.name, "error", "missing_permission");
      throw fail(403, "missing_permission", "The API token cannot change zone settings.", "Add the permission Zone > Zone Settings > Edit to the token.");
    }
    z.ech = "off";
    log("zone.ech_off", z.name);
    return { zoneId: z.id, ech: "off", verified: true };
  });

  on("POST", "/api/probe", true, ({ body }) => {
    const name = parseDeploymentInput(String(body.target ?? ""));
    if (!name) throw fail(400, "invalid_target", "That is not a Convex address.", "Paste a deployment name or a https://<name>.convex.cloud or .convex.site URL.");
    const urls = convexUrls(name);
    const down = name.endsWith("-000");
    const side = (url: string) => ({ url, ok: !down, status: down ? 404 : 200, error: null });
    return { deployment: name, cloud: side(urls.cloud), site: side(urls.site) };
  });

  on("GET", "/api/routes", true, () => ({ routes: state.routes.map(view) }));
  on("GET", "/api/routes/:id", true, ({ params }) => {
    const r = find(params[0]!);
    r.polls += 1;
    return detailOf(r);
  });
  on("POST", "/api/routes/:id/check", true, ({ params }) => {
    const r = find(params[0]!);
    r.polls += 1;
    r.checkedMs = now();
    r.lastCheckedAt = iso(r.checkedMs);
    return detailOf(r);
  });
  on("PATCH", "/api/routes/:id", true, ({ params, body }) => {
    const r = find(params[0]!);
    if (body.expectedUpdatedAt !== r.updatedAt) throw fail(409, "conflict", "This route changed elsewhere.", "Reload to see the latest version, then apply your change again.");
    if (typeof body.projectLabel !== "undefined") {
      for (const g of state.routes.filter((x) => x.deploymentGroup === r.deploymentGroup)) g.projectLabel = body.projectLabel === "" ? null : body.projectLabel;
    }
    if (typeof body.enabled === "boolean") {
      r.enabled = body.enabled;
      const partner = state.routes.find((x) => x.deploymentGroup === r.deploymentGroup && x.id !== r.id && partnerHost(r) === x.hostname);
      if (partner) partner.enabled = body.enabled;
      if (r.pinned === "disabled" && body.enabled) delete r.pinned;
      if (partner?.pinned === "disabled" && body.enabled) delete partner.pinned;
    }
    let note = "Saved. Live everywhere within about 60 seconds.";
    if (typeof body.target === "string") {
      const name = parseDeploymentInput(body.target);
      if (!name) throw fail(400, "invalid_target", "That is not a Convex address.", "Paste a deployment name or a https://<name>.convex.cloud or .convex.site URL.");
      const urls = convexUrls(name);
      for (const g of state.routes.filter((x) => x.deploymentGroup === r.deploymentGroup)) {
        g.targetUrl = g.kind === "cloud" ? urls.cloud : urls.site;
        g.updatedAt = iso(now() + 1);
      }
      note = "Target updated for every hostname of this deployment. Live everywhere within about 60 seconds.";
    }
    r.updatedAt = iso(now() + 1);
    log("route.update", r.hostname);
    return { route: view(r), note };
  });
  on("DELETE", "/api/routes/:id", true, ({ params }) => {
    const r = find(params[0]!);
    const doomed = [r, ...state.routes.filter((x) => x.id !== r.id && x.deploymentGroup === r.deploymentGroup && partnerHost(r) === x.hostname)];
    const reminder = reminderFor(doomed);
    state.routes = state.routes.filter((x) => !doomed.includes(x));
    log("route.delete", r.hostname);
    return { deleted: doomed.map((d) => d.id), ...(reminder.length ? { reminder } : {}) };
  });

  on("POST", "/api/deployments", true, ({ body }) => {
    const group = nextId("grp");
    const created = createPair(group, String(body.domainId), String(body.name ?? "").toLowerCase(), String(body.target ?? ""), body.includeSite !== false, body.projectLabel ? String(body.projectLabel) : null, true, body.saveAnyway === true);
    log("route.create", created[0]!.hostname);
    return { group, routes: created.map(view), note: "Created. Live everywhere within about 60 seconds." };
  });
  on("POST", "/api/deployments/:group/hostnames", true, ({ params, body }) => {
    const existing = groupOf(params[0]!);
    const targetUrl = existing.find((r) => r.kind === "cloud")?.targetUrl ?? existing[0]!.targetUrl;
    const hasSite = existing.some((r) => r.kind === "site");
    const created = createPair(params[0]!, String(body.domainId), String(body.name ?? "").toLowerCase(), targetUrl, hasSite, existing[0]!.projectLabel, false, false);
    log("hostname.add", created[0]!.hostname);
    return { group: params[0], routes: created.map(view), note: "Added. Live everywhere within about 60 seconds." };
  });
  on("DELETE", "/api/deployments/:group/hostnames/:name", true, ({ params, body }) => {
    const group = groupOf(params[0]!);
    const host = decodeURIComponent(params[1]!);
    const cloud = group.filter((r) => r.kind === "cloud");
    const target = cloud.find((r) => r.hostname === host);
    if (!target) throw fail(404, "not_found", "That hostname is not part of this deployment.", "Reload the list.");
    if (cloud.length === 1) throw fail(409, "last_hostname", "This is the only hostname of the deployment.", "Delete the whole deployment instead.");
    if (target.isPrimary) {
      const next = body?.newPrimary ? cloud.find((r) => r.hostname === body.newPrimary && r !== target) : undefined;
      if (!next) throw fail(409, "primary_required", "This is the primary hostname.", "Choose which remaining hostname becomes primary.");
      for (const r of group) r.isPrimary = r.hostname === next.hostname || r.hostname === partnerHost(next);
    }
    const doomed = group.filter((r) => r === target || r.hostname === partnerHost(target));
    const reminder = reminderFor(doomed);
    state.routes = state.routes.filter((r) => !doomed.includes(r));
    log("hostname.remove", host);
    return { deleted: doomed.map((d) => d.id), ...(reminder.length ? { reminder } : {}) };
  });
  on("PATCH", "/api/deployments/:group/primary", true, ({ params, body }) => {
    const group = groupOf(params[0]!);
    const next = group.find((r) => r.kind === "cloud" && r.hostname === body.hostname);
    if (!next) throw fail(404, "not_found", "That hostname is not part of this deployment.", "Reload the list.");
    for (const r of group) r.isPrimary = r.hostname === next.hostname || r.hostname === partnerHost(next);
    log("hostname.primary", next.hostname);
    return { ok: true };
  });

  on("GET", "/api/external-domains", true, () => ({
    domains: state.external.map((d) => ({ ...d, routeCount: state.routes.filter((r) => r.domainId === d.id && r.kind === "cloud").length })),
    hostZoneSetup: state.zones.filter((z) => z.enabled && !z.missing).map((z) => ({ hostZoneId: z.id, fallbackOriginActive: z.name === "example.com", routePresent: z.name === "example.com" })),
  }));
  on("POST", "/api/external-domains", true, ({ body }) => {
    const name = String(body.name ?? "").trim().toLowerCase();
    if (!isValidHostname(name)) throw fail(400, "invalid_request", "name: Not a valid hostname.", "Type the domain only, like example.com.");
    const zone = state.zones.find((z) => z.id === body.hostZoneId && z.enabled && !z.missing);
    if (!zone) throw fail(400, "invalid_request", "hostZoneId: Pick one of your enabled Cloudflare domains.", "Enable a Cloudflare domain first.");
    if (state.external.some((d) => d.name === name) || state.zones.some((z) => z.name === name)) throw fail(409, "domain_exists", `${name} is already added.`, "Open it in the list below.");
    const domain: ExternalDomain = { id: nextId("ext"), name, hostZoneId: zone.id, hostZoneName: zone.name, proxyBase: `proxy.${name}`, routeCount: 0, createdAt: iso(now()) };
    state.external.push(domain);
    log("external_domain.create", name);
    return { domain };
  });
  on("DELETE", "/api/external-domains/:id", true, ({ params }) => {
    const d = state.external.find((x) => x.id === params[0]);
    if (!d) throw fail(404, "not_found", "Domain not found.", "Reload the list.");
    if (state.routes.some((r) => r.domainId === d.id)) throw fail(409, "domain_in_use", "This domain still has routes.", "Delete its routes first.");
    state.external = state.external.filter((x) => x !== d);
    log("external_domain.delete", d.name);
    return { ok: true };
  });

  on("GET", "/api/audit", true, ({ query }) => {
    const parsed = auditQuerySchema.safeParse(Object.fromEntries(query));
    if (!parsed.success) throw fail(400, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid request.", "Fix the query string and retry.");
    const q = parsed.data;
    const rows = state.audit.filter(
      (e) => (q.cursor === null || e.id < q.cursor) && (q.action === null || e.action === q.action) && (q.fromIso === null || e.at >= q.fromIso) && (q.toBefore === null || e.at < q.toBefore),
    );
    const page = rows.slice(0, q.limit);
    return { entries: page, nextCursor: rows.length > q.limit ? String(page[page.length - 1]!.id) : null };
  });

  on("GET", "/api/export", true, () => ({
    version: 1,
    exportedAt: iso(now()),
    domains: state.zones.filter((z) => z.domainId).map((z) => ({ name: z.name, mode: "cloudflare", proxyBase: z.proxyBase, enabled: z.enabled })),
    routes: state.routes.map((r) => ({ hostname: r.hostname, kind: r.kind, target: r.targetUrl, domain: r.domainName, projectLabel: r.projectLabel, enabled: r.enabled })),
  }));
  on("POST", "/api/import", true, ({ body, query }) => {
    const incoming = Array.isArray(body?.routes) ? (body.routes as { hostname?: unknown; target?: unknown }[]) : null;
    if (body?.version !== 1 || !incoming) throw fail(400, "invalid_request", "This file is not a Convex Relay export.", "Use a file created by Export routes.");
    const creates: string[] = [];
    const updates: string[] = [];
    const conflicts: { hostname: string; reason: string }[] = [];
    for (const item of incoming) {
      const host = String(item.hostname ?? "");
      const existing = state.routes.find((r) => r.hostname === host);
      if (!isValidHostname(host)) conflicts.push({ hostname: host || "(empty)", reason: "Not a valid hostname." });
      else if (typeof item.target !== "string" || !parseDeploymentInput(item.target)) conflicts.push({ hostname: host, reason: "The target is not a Convex address." });
      else if (!existing) creates.push(host);
      else if (existing.targetUrl !== item.target) updates.push(host);
    }
    const dryRun = query.get("dryRun") === "1";
    if (!dryRun) log("import.apply", `${creates.length} new, ${updates.length} updated`);
    return { dryRun, creates, updates, conflicts };
  });

  function partnerHost(r: RouteDto): string {
    // `<name>.<base>` <-> `<name>-site.<base>`
    const [label, ...rest] = r.hostname.split(".");
    return r.kind === "cloud" ? `${label}-site.${rest.join(".")}` : `${label!.replace(/-site$/, "")}.${rest.join(".")}`;
  }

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
    for (const [m, pattern, authed, handler] of routes) {
      if (m !== method) continue;
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      try {
        if (authed && !state.session) throw fail(401, "unauthenticated", "Sign in required.", "Log in, then retry the request.");
        let body: any = {};
        if (method !== "GET" && method !== "DELETE") {
          const text = await req.text();
          try { body = text ? JSON.parse(text) : {}; } catch { throw fail(400, "invalid_json", "Request body is not valid JSON.", "Send a JSON object."); }
          if (!/^application\/json/i.test(req.headers.get("content-type") ?? "")) throw fail(415, "unsupported_media_type", "Only application/json is accepted.", "Send Content-Type: application/json.");
        } else if (method === "DELETE") {
          const text = await req.text().catch(() => "");
          try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
        }
        const result = handler({ body, query: url.searchParams, params: match.slice(1) });
        save();
        return result instanceof Response ? result : json(200, result);
      } catch (error) {
        save();
        if (error instanceof HttpError) {
          return json(error.status, { error: { code: error.code, message: error.message, hint: error.hint } }, error.headers);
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
        r.updatedAt = iso(now() + 5);
        save();
        return r.id;
      },
      turnEchOn(zoneName = "example.com") {
        const z = state.zones.find((x) => x.name === zoneName);
        if (z) z.ech = "on";
        save();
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
    },
  };
}



