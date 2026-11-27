import { z } from "zod";
import { MAX_HOSTNAME_LENGTH, isValidHostname } from "./hostname.js";

// ---------------------------------------------------------------------------
// zones (Mode A)
// ---------------------------------------------------------------------------

/** Cloudflare zone ids are 32 lower-case hex characters. */
export const zoneIdSchema = z.string().regex(/^[0-9a-f]{32}$/, { message: "Not a valid Cloudflare zone id." });

/**
 * `PATCH /api/zones/:zoneId`. `proxyBase` is a full hostname inside the zone (`proxy.rulebox.org`);
 * the empty string means the bare zone. That it lies inside the zone is checked against the live
 * zone name by the route. `expectedUpdatedAt` is the optimistic-concurrency token (E14): the
 * `updatedAt` the client last saw, or `null` when it saw no stored row yet.
 */
export const zonePatchRequestSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    proxyBase: z
      .string()
      .trim()
      .toLowerCase()
      .max(MAX_HOSTNAME_LENGTH, { message: "Hostname is longer than 253 characters." })
      .refine((v) => v === "" || isValidHostname(v), { message: "Not a valid hostname." })
      .optional(),
    expectedUpdatedAt: z.string().max(64).nullable().optional(),
  })
  .refine((v) => v.enabled !== undefined || v.proxyBase !== undefined, {
    message: "Send `enabled`, `proxyBase` or both.",
  });
export type ZonePatchRequest = z.infer<typeof zonePatchRequestSchema>;

export interface ErrorInfo {
  code: string;
  message: string;
  hint: string;
}

export interface ZoneSummary {
  id: string;
  name: string;
  /** Cloudflare zone status (`active`, `pending`, ...); `null` for zones Cloudflare no longer returns. */
  status: string | null;
  /** Id of the D1 `domains` row: send it as `domainId` to `POST /api/deployments`. `null` until the zone is configured. */
  domainId: string | null;
  /** A D1 `domains` row exists for this zone. */
  configured: boolean;
  enabled: boolean;
  /** Stored proxy base, or the default (`proxy.<zone>`) when not configured yet. */
  proxyBase: string;
  defaultProxyBase: string;
  routeCount: number;
  /** Live ECH setting; `null` when it could not be read (see `echError`). */
  ech: "on" | "off" | null;
  echError: ErrorInfo | null;
  /** E16: stored in D1 but no longer returned by Cloudflare. Never auto-deleted. */
  missing: boolean;
  /** Optimistic-concurrency token for PATCH; `null` when not configured. */
  updatedAt: string | null;
}

export interface ZoneListResponse {
  zones: ZoneSummary[];
}

export interface ZonePatchResponse {
  zone: Pick<ZoneSummary, "id" | "name" | "enabled" | "proxyBase" | "updatedAt">;
}

export interface EchOffResponse {
  zoneId: string;
  ech: "on" | "off";
  /** False when the follow-up read failed and `ech` is the value from the PATCH response. */
  verified: boolean;
}

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------

export type PermissionStatus = "ok" | "missing" | "unverified";

export interface PermissionCheck {
  /** Permission name exactly as the Cloudflare dashboard shows it, e.g. `Zone > DNS > Edit`. */
  name: string;
  /** False for permissions only needed for optional features (Mode B). */
  required: boolean;
  /** `unverified`: it cannot be tested without changing something, or the test could not run. */
  status: PermissionStatus;
  detail: string | null;
}

export interface HealthResponse {
  ok: boolean;
  checks: {
    db: { ok: boolean; error: string | null };
    kv: { ok: boolean; error: string | null };
    accountId: { ok: boolean; error: string | null };
    token: { ok: boolean; status: string | null; error: ErrorInfo | null };
    permissions: { ok: boolean; items: PermissionCheck[]; missing: string[] };
  };
}

// ---------------------------------------------------------------------------
// probe
// ---------------------------------------------------------------------------

/** `POST /api/probe`. The value is parsed server-side with `parseDeploymentInput` (E5). */
export const probeRequestSchema = z.strictObject({
  target: z.string().max(512, { message: "Target is too long." }),
});
export type ProbeRequest = z.infer<typeof probeRequestSchema>;

export interface ProbeSide {
  url: string;
  ok: boolean;
  /** HTTP status, or `null` when no response arrived. */
  status: number | null;
  /** `timeout` or `network_error` when there was no response; `redirect` for a 3xx (never followed). */
  error: "timeout" | "network_error" | "redirect" | null;
}

export interface ProbeResponse {
  deployment: string;
  cloud: ProbeSide;
  site: ProbeSide;
}

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------

export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 200;

const ISO_INPUT =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2}))?$/;

/**
 * Parse `YYYY-MM-DD` or a full ISO-8601 instant with an explicit zone. Returns the UTC instant as
 * an ISO string, and whether only a date was given. Calendar-invalid dates (2026-02-30) are rejected.
 */
export function parseIsoInput(value: string): { iso: string; dateOnly: boolean } | null {
  const m = ISO_INPUT.exec(value);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  const dateOnly = m[4] === undefined;
  const date = new Date(dateOnly ? `${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z` : value);
  if (Number.isNaN(date.getTime())) return null;
  return { iso: date.toISOString(), dateOnly };
}

const isoInput = z.string().transform((value, ctx) => {
  const parsed = parseIsoInput(value);
  if (!parsed) {
    ctx.addIssue({ code: "custom", message: "Use YYYY-MM-DD or an ISO-8601 time with a zone, e.g. 2026-11-27T10:00:00Z." });
    return z.NEVER;
  }
  return parsed;
});

/**
 * `GET /api/audit` query string. `from` is inclusive; a date-only `to` includes that whole UTC day.
 * Output is already normalised for SQL: `fromIso` (`at >= ?`) and `toBefore` (`at < ?`).
 */
export const auditQuerySchema = z
  .strictObject({
    limit: z
      .string()
      .regex(/^\d{1,4}$/, { message: "limit must be a whole number." })
      .transform(Number)
      .pipe(z.number().min(1, { message: "limit must be at least 1." }).max(AUDIT_MAX_LIMIT, { message: `limit must be at most ${AUDIT_MAX_LIMIT}.` }))
      .optional(),
    cursor: z.string().regex(/^[1-9]\d{0,15}$/, { message: "cursor must be an id from a previous page." }).optional(),
    action: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_.:-]+$/, { message: "action may contain letters, digits and . _ : -" })
      .optional(),
    from: isoInput.optional(),
    to: isoInput.optional(),
  })
  .transform((q, ctx) => {
    const fromIso = q.from?.iso ?? null;
    let toBefore: string | null = null;
    if (q.to) {
      toBefore = q.to.dateOnly
        ? new Date(Date.parse(q.to.iso) + 24 * 60 * 60 * 1000).toISOString()
        : new Date(Date.parse(q.to.iso) + 1).toISOString();
    }
    if (fromIso !== null && toBefore !== null && fromIso >= toBefore) {
      ctx.addIssue({ code: "custom", path: ["from"], message: "`from` must not be after `to`." });
      return z.NEVER;
    }
    return {
      limit: q.limit ?? AUDIT_DEFAULT_LIMIT,
      cursor: q.cursor === undefined ? null : Number(q.cursor),
      action: q.action ?? null,
      fromIso,
      toBefore,
    };
  });
export type AuditQuery = z.output<typeof auditQuerySchema>;

export interface AuditEntryDto {
  id: number;
  at: string;
  actor: string;
  action: string;
  subject: string | null;
  result: "ok" | "error";
  detail: string | null;
}

export interface AuditListResponse {
  entries: AuditEntryDto[];
  /** Pass as `cursor` for the next (older) page; `null` on the last page. */
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// routes and deployments (Mode A)
// ---------------------------------------------------------------------------

export const ROUTE_STATUSES = ["provisioning", "pending_dns", "pending_cert", "active", "error", "disabled"] as const;
export type RouteStatus = (typeof ROUTE_STATUSES)[number];
export type RouteKind = "cloud" | "site";

/** E11: shown after every create / edit. */
export const PROPAGATION_NOTE = "Live everywhere within about 60 seconds.";

/** Id of a route as it appears in `/api/routes/:id`. Lenient on purpose: any id this admin generated. */
export const routeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, { message: "Not a valid route id." });

/** Free-text project label: trimmed, at most 64 characters, no control characters. Empty means "no label". */
export const projectLabelSchema = z
  .string()
  .trim()
  .max(64, { message: "Project label is longer than 64 characters." })
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), { message: "Project label must not contain control characters." })
  .transform((v) => (v === "" ? null : v));

/**
 * `POST /api/deployments`. `name` and `target` are checked by the route (not here) so that each
 * failure has its own error code: E1 `invalid_name`, E4 `hostname_too_long`, E5 `invalid_target`.
 */
export const deploymentCreateRequestSchema = z.strictObject({
  domainId: z.string().min(1).max(64),
  name: z.string().trim().toLowerCase().max(253, { message: "Name is too long." }),
  target: z.string().max(512, { message: "Target is too long." }),
  includeSite: z.boolean().default(true),
  projectLabel: projectLabelSchema.optional(),
  saveAnyway: z.boolean().default(false),
});
export type DeploymentCreateRequest = z.output<typeof deploymentCreateRequestSchema>;

/** `PATCH /api/routes/:id`. `expectedUpdatedAt` is required: it is the optimistic-concurrency token (E14). */
export const routePatchRequestSchema = z
  .strictObject({
    target: z.string().max(512, { message: "Target is too long." }).optional(),
    projectLabel: projectLabelSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    expectedUpdatedAt: z.string().min(1).max(64),
  })
  .refine((v) => v.target !== undefined || v.projectLabel !== undefined || v.enabled !== undefined, {
    message: "Send at least one of `target`, `projectLabel` or `enabled`.",
  });
export type RoutePatchRequest = z.output<typeof routePatchRequestSchema>;

/** `GET /api/routes` query string. Output is normalised (`null` = no filter). */
export const routeListQuerySchema = z
  .strictObject({
    domainId: z.string().min(1).max(64).optional(),
    status: z.enum(ROUTE_STATUSES).optional(),
    q: z.string().trim().toLowerCase().max(253).optional(),
  })
  .transform((q) => ({ domainId: q.domainId ?? null, status: q.status ?? null, q: q.q === undefined || q.q === "" ? null : q.q }));

export interface RouteDto {
  id: string;
  hostname: string;
  kind: RouteKind;
  /** Convex origin the relay forwards to, e.g. `https://gallant-civet-568.convex.cloud`. */
  target: string;
  enabled: boolean;
  status: RouteStatus;
  statusDetail: string | null;
  lastCheckedAt: string | null;
  projectLabel: string | null;
  deploymentGroup: string;
  domainId: string;
  domainName: string;
  cfResourceType: string;
  cfResourceId: string | null;
  createdAt: string;
  /** Optimistic-concurrency token for `PATCH /api/routes/:id` (E14). */
  updatedAt: string;
}

export interface ApiWarning {
  code: string;
  message: string;
}

export interface DeploymentCreateResponse {
  /** `deployment_group` shared by the cloud and site routes. */
  group: string;
  routes: RouteDto[];
  warnings: ApiWarning[];
  /** E11. */
  note: string;
}

export interface RouteListResponse {
  routes: RouteDto[];
}

export interface EnvLines {
  vite: string;
  next: string;
  generic: string;
}

export interface RouteDetailResponse {
  route: RouteDto;
  domain: { id: string; name: string; mode: string; proxyBase: string; enabled: boolean };
  /** Other routes of the same `deployment_group`. */
  siblings: RouteDto[];
  /** `https://<hostname>` of this route. */
  url: string;
  env: EnvLines;
  /** Mode B only: the DNS records the owner adds at the external provider, live from Cloudflare. `null` for Mode A routes. */
  dnsRecords: DnsRecordsCard | null;
}

export interface RoutePatchResponse {
  route: RouteDto;
  note: string;
}

export interface RouteDeleteResponse {
  deleted: true;
  id: string;
  hostname: string;
  /** E15: records to remove at the external DNS provider. Empty for Mode A routes. */
  reminder: DnsReminderRecord[];
}

export type CheckState = "pass" | "fail" | "warn" | "skipped";

export interface CheckItem {
  /**
   * `custom_domain` is the Workers Custom Domain of a Mode A route. Mode B routes report `custom_hostname`
   * (the Cloudflare for SaaS custom hostname), `hostname_dns` (Cloudflare has seen the CNAME) and `certificate`.
   */
  id: "registered" | "custom_domain" | "custom_hostname" | "hostname_dns" | "certificate" | "relay" | "ech";
  label: string;
  state: CheckState;
  detail: string | null;
  checkedAt: string;
}

/** What Cloudflare reported for a Mode B route's custom hostname during a check (statuses verbatim). */
export interface ExternalCheckInfo {
  /** Custom hostname status: `pending`, `active`, `moved`, ...; `null` when Cloudflare no longer has it. */
  hostnameStatus: string | null;
  /** Certificate status: `pending_validation`, `active`, ...; `null` when absent. */
  sslStatus: string | null;
  verificationErrors: string[];
  sslErrors: string[];
  /** True when this check asked Cloudflare to restart validation. */
  refreshed: boolean;
}

export interface RouteCheckResponse {
  route: RouteDto;
  status: RouteStatus;
  statusDetail: string | null;
  checkedAt: string;
  /** E10 / E24: ECH is on for the zone (for Mode B: the HOST zone). A warning, never a failure. `null` when it could not be read. */
  echOn: boolean | null;
  checks: CheckItem[];
  /** E9: a Mode B route has been waiting for its DNS records for more than 24 hours. Always false for Mode A. */
  reminderDue: boolean;
  /** Mode B only; `null` for Mode A routes. */
  external: ExternalCheckInfo | null;
}

// ---------------------------------------------------------------------------
// external domains (Mode B, Cloudflare for SaaS)
// ---------------------------------------------------------------------------

export type DnsRecordPurpose = "traffic" | "cert" | "ownership";
export type DnsRecordState = "pending" | "verified" | "error";

/** One record the owner adds at the external DNS provider. Names and values are complete (`quiz.proxy.example.com`). */
export interface DnsRecordDto {
  id: string;
  /** `traffic`: CNAME to the fallback origin. `cert`: certificate validation. `ownership`: optional hostname pre-validation. */
  purpose: DnsRecordPurpose;
  type: "CNAME" | "TXT";
  name: string;
  value: string;
  /** Live, from Cloudflare: `verified` = Cloudflare has seen it / the step it belongs to is done. */
  status: DnsRecordState;
  /** False for records that are only needed in special cases (pre-validation, DCV delegation). */
  required: boolean;
  detail: string | null;
}

export interface DnsRecordsCard {
  hostname: string;
  /** The external domain the hostname lives in; the provider's DNS screen is for this domain. */
  domain: string;
  hostZoneName: string | null;
  /** CNAME target (the host zone's fallback origin); `null` when it could not be read. */
  fallbackOrigin: string | null;
  /** `ssl.method` Cloudflare uses for the certificate: `http` needs no DNS record besides the CNAME. */
  certificateMethod: string | null;
  hostnameStatus: string | null;
  sslStatus: string | null;
  /** Errors Cloudflare reports for the hostname and the certificate, verbatim. */
  errors: string[];
  records: DnsRecordDto[];
}

/** E15: a record the owner should remove at the provider after a route is deleted. */
export interface DnsReminderRecord {
  type: "CNAME" | "TXT";
  name: string;
  /** What it was for, in a few words. */
  note: string;
}

export const externalDomainCreateRequestSchema = z.strictObject({
  /** The owner's domain (`example.com`). Apps are created on a subdomain of `proxyBase`. */
  name: z.string().trim().toLowerCase().max(MAX_HOSTNAME_LENGTH, { message: "Hostname is longer than 253 characters." }),
  /** Cloudflare zone id of the host zone (an enabled Cloudflare-mode domain of this account). */
  hostZoneId: zoneIdSchema,
  /** Defaults to `proxy.<name>`. Must be the domain or a name inside it. */
  proxyBase: z.string().trim().toLowerCase().max(MAX_HOSTNAME_LENGTH).optional(),
});
export type ExternalDomainCreateRequest = z.output<typeof externalDomainCreateRequestSchema>;

export const externalDomainIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, { message: "Not a valid external domain id." });

/** `GET /api/external-domains/setup` (before the domain exists). */
export const hostZoneSetupQuerySchema = z.strictObject({
  hostZoneId: zoneIdSchema,
  proxyBase: z.string().trim().toLowerCase().max(MAX_HOSTNAME_LENGTH).refine(isValidHostname, { message: "Not a valid hostname." }),
});

/**
 * The Worker route `*.<proxyBase>/*` -> relay that the admin creates on the host zone (PRD 3.3.1).
 * `present`: the stored route exists at Cloudflare. `missing`: nothing makes the relay answer for this base. `manual`: no route of
 * ours, but another relay route covers the base (for example the catch-all fallback). `unknown`: Cloudflare could not be read.
 */
export type ExternalRouteState = "present" | "missing" | "manual" | "unknown";

export interface ExternalRouteDto {
  state: ExternalRouteState;
  /** The pattern the admin manages for this domain (`*.proxy.example.com/*`). */
  pattern: string;
  /** Id of the stored route; `null` when the admin manages none. */
  id: string | null;
  detail: string | null;
}

export interface ExternalDomainDto {
  id: string;
  name: string;
  /** Apps are `<app>.<proxyBase>`. */
  proxyBase: string;
  hostZoneId: string;
  /** Name of the host zone; `null` when it is no longer a domain of this panel. */
  hostZoneName: string | null;
  routeCount: number;
  /** Worker route of this domain on the host zone. The list reads it live (one Cloudflare call per host zone). */
  route: ExternalRouteDto;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalDomainListResponse {
  domains: ExternalDomainDto[];
}

/**
 * `warnings` carries `route_pattern_rejected` when Cloudflare refused the route pattern: the domain is added without a managed
 * route and the owner can use the catch-all fallback from the README, or retry with `POST /api/external-domains/:id/route`.
 */
export interface ExternalDomainCreateResponse {
  domain: ExternalDomainDto;
  warnings: ApiWarning[];
}

/** `POST /api/external-domains/:id/route`: `changed` is false when the route already existed. */
export interface ExternalDomainRouteResponse {
  domain: ExternalDomainDto;
  changed: boolean;
  warnings: ApiWarning[];
}

export interface ExternalDomainDeleteResponse {
  deleted: true;
  id: string;
  name: string;
  /** True when the managed Worker route was deleted with the domain. */
  routeDeleted: boolean;
}

export type SetupCheckState = "pass" | "fail" | "warn" | "unknown";
export type SetupCheckId =
  | "token_permission"
  | "custom_hostnames_enabled"
  | "fallback_origin"
  | "fallback_record"
  | "relay_route"
  | "host_zone_ech";

/** One prerequisite of the host zone (PRD F4), read-only, with the fix in plain language. */
export interface SetupCheckDto {
  id: SetupCheckId;
  label: string;
  state: SetupCheckState;
  detail: string | null;
  /** What to do when it is not `pass`; `null` when nothing is needed. */
  fix: string | null;
  /** Section of README.md that explains the step, e.g. `external-domains-step-2`. */
  readme: string | null;
  /** False for the ECH warning: the zone works without it, but browsers on ECH-blocking networks do not. */
  required: boolean;
}

/** One manual step of the one-time host zone setup, with the exact values to type. */
export interface SetupStep {
  id: string;
  title: string;
  detail: string;
  values: Array<{ label: string; value: string }>;
}

export interface HostZoneSetupResponse {
  hostZoneId: string;
  hostZoneName: string;
  proxyBase: string;
  /** Every required check passes. */
  ready: boolean;
  checks: SetupCheckDto[];
  /** The exact one-time steps for this host zone; the admin never performs them. */
  steps: SetupStep[];
  /** The route pattern the setup recommends (`*.proxy.example.com/*`). */
  relayPattern: string;
  /** What owners point their CNAMEs at; `null` until the fallback origin is set. */
  fallbackOrigin: string | null;
  checkedAt: string;
}

/**
 * Env-var blocks for the route detail screen (PRD F3). `cloud` / `site` are full hostnames of the
 * deployment (either may be absent when only one route exists).
 */
export function buildEnvLines(cloud: string | null, site: string | null): EnvLines {
  const lines = (clientKey: string): string =>
    [cloud === null ? null : `${clientKey}=https://${cloud}`, site === null ? null : `CONVEX_SITE_URL=https://${site}`]
      .filter((line): line is string => line !== null)
      .join("\n");
  return { vite: lines("VITE_CONVEX_URL"), next: lines("NEXT_PUBLIC_CONVEX_URL"), generic: lines("CONVEX_URL") };
}

// ---------------------------------------------------------------------------
// deployment groups, aliases, primary hostname (PRD 4.5, Mode A)
// ---------------------------------------------------------------------------

/**
 * One deployment may carry at most this many hostnames (aliases). It keeps every group-wide request
 * (target change, delete, rollback) inside the free plan's 50 subrequests.
 */
export const MAX_ALIASES_PER_DEPLOYMENT = 5;

/** `deployment_group` id as it appears in `/api/deployments/:groupId`. Lenient: any id this admin generated. */
export const groupIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, { message: "Not a valid deployment id." });

const fullHostnameInput = z.string().trim().toLowerCase().max(MAX_HOSTNAME_LENGTH, { message: "Hostname is longer than 253 characters." });

/** A full hostname used as an alias key in `/api/deployments/:groupId/hostnames/:name`. */
export const hostnameKeySchema = fullHostnameInput.min(1);

/** `POST /api/deployments/:groupId/hostnames`. `includeSite` defaults to what the deployment already has. */
export const hostnameAddRequestSchema = z.strictObject({
  domainId: z.string().min(1).max(64),
  name: z.string().trim().toLowerCase().max(253, { message: "Name is too long." }),
  includeSite: z.boolean().optional(),
});
export type HostnameAddRequest = z.output<typeof hostnameAddRequestSchema>;

/**
 * `DELETE /api/deployments/:groupId/hostnames/:name`. `:name` is the full hostname of the alias's CLOUD route.
 * `newPrimary` (body or query; the query wins) is required when the removed hostname is the primary (E22).
 */
export const hostnameRemoveRequestSchema = z.strictObject({ newPrimary: fullHostnameInput.min(1).optional() });
export type HostnameRemoveRequest = z.output<typeof hostnameRemoveRequestSchema>;

/** `PATCH /api/deployments/:groupId/primary`. `expectedUpdatedAt` is the deployment's `updatedAt` (E14). */
export const primaryPatchRequestSchema = z.strictObject({
  hostname: fullHostnameInput.min(1),
  expectedUpdatedAt: z.string().min(1).max(64),
});
export type PrimaryPatchRequest = z.output<typeof primaryPatchRequestSchema>;

/** `PATCH /api/deployments/:groupId` (E23). A target change applies to every route of the group. */
export const deploymentPatchRequestSchema = z
  .strictObject({
    target: z.string().max(512, { message: "Target is too long." }).optional(),
    projectLabel: projectLabelSchema.nullable().optional(),
    expectedUpdatedAt: z.string().min(1).max(64),
    saveAnyway: z.boolean().default(false),
  })
  .refine((v) => v.target !== undefined || v.projectLabel !== undefined, {
    message: "Send at least one of `target` or `projectLabel`.",
  });
export type DeploymentPatchRequest = z.output<typeof deploymentPatchRequestSchema>;

const flag = z.enum(["1", "true", "0", "false"]);

/** `PATCH /api/deployments/:groupId?dryRun=1` lists the affected hostnames without changing anything. */
export const deploymentPatchQuerySchema = z
  .strictObject({ dryRun: flag.optional() })
  .transform((q) => ({ dryRun: q.dryRun === "1" || q.dryRun === "true" }));

/** `GET /api/deployments?ech=0` skips the (one per distinct zone) ECH reads. */
export const deploymentListQuerySchema = z
  .strictObject({ ech: flag.optional() })
  .transform((q) => ({ ech: !(q.ech === "0" || q.ech === "false") }));

export interface DeploymentHostnameDto {
  /** Full hostname of the cloud route. This is the alias key used in URLs and for `primary`. */
  hostname: string;
  primary: boolean;
  domainId: string;
  domainName: string;
  /** The worst status of the pair (error, provisioning, pending_dns, pending_cert, disabled, active). */
  status: RouteStatus;
  /** ECH of the zone; `null` when it was not read or could not be read. */
  echOn: boolean | null;
  cloud: RouteDto;
  site: RouteDto | null;
  env: EnvLines;
}

/**
 * E25 extension point. Planned: `{ [hostname]: ISO time of the last request }` from the relay's analytics
 * (needs an Analytics-read token permission, so it is not implemented yet). Always `null` for now.
 */
export type LastSeenMap = Record<string, string | null>;

export interface DeploymentDto {
  /** `deployment_group`. */
  group: string;
  projectLabel: string | null;
  /** Convex deployment name derived from the primary cloud route's target, e.g. `gallant-civet-568`. */
  deployment: string | null;
  targets: { cloud: string | null; site: string | null };
  /** False when a route of the group points at a different deployment than the others. */
  targetsConsistent: boolean;
  /** Hostname of the primary alias; `null` only for a group without a cloud route. */
  primary: string | null;
  status: RouteStatus;
  /** Primary first, then oldest first. */
  hostnames: DeploymentHostnameDto[];
  /** Routes that belong to no hostname pair (for example a site route whose cloud route was deleted). */
  unpaired: RouteDto[];
  createdAt: string;
  /** Version token for `expectedUpdatedAt`: the newest `updatedAt` of the group's routes (E14). */
  updatedAt: string;
  /** E25: not implemented, always `null` (see `LastSeenMap`). */
  lastSeen: LastSeenMap | null;
  warnings: ApiWarning[];
}

export interface DeploymentListResponse {
  deployments: DeploymentDto[];
}

export interface DeploymentDetailResponse {
  deployment: DeploymentDto;
}

export interface HostnameAddResponse {
  group: string;
  hostname: DeploymentHostnameDto;
  routes: RouteDto[];
  /** Includes `{ code: "ech_on" }` when the zone's ECH is on (E24). */
  warnings: ApiWarning[];
  note: string;
}

export interface HostnameRemoveResponse {
  removed: true;
  group: string;
  hostname: string;
  routes: Array<{ id: string; hostname: string; kind: RouteKind }>;
  /** The primary after the removal. */
  primary: string | null;
  /** E15: records to remove at the external DNS provider. Empty for Mode A hostnames. */
  reminder: DnsReminderRecord[];
}

export interface PrimaryPatchResponse {
  group: string;
  primary: string;
  /** False when `hostname` already was the primary (nothing was written). */
  changed: boolean;
  updatedAt: string;
}

export interface DeploymentAffectedRoute {
  id: string;
  hostname: string;
  kind: RouteKind;
  enabled: boolean;
  from: string;
  to: string;
}

export interface DeploymentPatchResponse {
  group: string;
  /** True for `?dryRun=1`: nothing was changed. */
  dryRun: boolean;
  affected: DeploymentAffectedRoute[];
  projectLabel: string | null;
  updatedAt: string;
  warnings: ApiWarning[];
  /** E11 note; `null` for a dry run or when nothing changed. */
  note: string | null;
}

export interface DeploymentDeleteRouteResult {
  id: string;
  hostname: string;
  kind: RouteKind;
  outcome: "deleted" | "error";
  /** Where a failed delete stopped: `kv`, `custom_domain` or `database`. */
  stage: string | null;
  error: { code: string; message: string } | null;
}

export interface DeploymentDeleteResponse {
  deleted: true;
  group: string;
  routes: DeploymentDeleteRouteResult[];
  /** E15: records to remove at the external DNS provider. Empty for Mode A deployments. */
  reminder: DnsReminderRecord[];
}

// ---------------------------------------------------------------------------
// export / import (PRD 4.2, E17)
// ---------------------------------------------------------------------------

export const EXPORT_VERSION = 1;
/** Largest import body, in characters of JSON text. */
export const IMPORT_MAX_BYTES = 1024 * 1024;
export const IMPORT_MAX_HOSTNAMES = 200;

export const exportDomainSchema = z.strictObject({
  name: fullHostnameInput.min(1),
  mode: z.enum(["cloudflare", "external"]),
  proxyBase: z.string().max(MAX_HOSTNAME_LENGTH),
  enabled: z.boolean(),
});

export const exportHostnameSchema = z.strictObject({
  hostname: fullHostnameInput.min(1),
  /** Name of the domain that hosts the hostname (not an id). */
  domain: fullHostnameInput.min(1),
  kind: z.enum(["cloud", "site"]),
  target: z.string().max(512),
  enabled: z.boolean(),
});

export const exportDeploymentSchema = z.strictObject({
  group: groupIdSchema,
  projectLabel: projectLabelSchema.nullable(),
  /** Hostname of the primary alias (its cloud route), or `null`. */
  primary: fullHostnameInput.min(1).nullable(),
  hostnames: z.array(exportHostnameSchema).min(1).max(IMPORT_MAX_HOSTNAMES),
});

export const importDocumentSchema = z
  .strictObject({
    version: z.literal(EXPORT_VERSION, { message: `Unsupported export version; this server reads version ${EXPORT_VERSION}.` }),
    exportedAt: z.string().max(64),
    domains: z.array(exportDomainSchema).max(IMPORT_MAX_HOSTNAMES),
    deployments: z.array(exportDeploymentSchema).max(IMPORT_MAX_HOSTNAMES),
  })
  .refine((doc) => doc.deployments.reduce((n, d) => n + d.hostnames.length, 0) <= IMPORT_MAX_HOSTNAMES, {
    message: `At most ${IMPORT_MAX_HOSTNAMES} hostnames per import.`,
    path: ["deployments"],
  });
export type ImportDocument = z.output<typeof importDocumentSchema>;

/** `POST /api/import` query string. `cursor` continues a batched apply (see `ImportApplyResponse.nextCursor`). */
export const importQuerySchema = z
  .strictObject({
    dryRun: flag.optional(),
    cursor: z
      .string()
      .regex(/^\d{1,4}$/, { message: "cursor must be a whole number from a previous response." })
      .transform(Number)
      .optional(),
  })
  .transform((q) => ({ dryRun: q.dryRun === "1" || q.dryRun === "true", cursor: q.cursor ?? 0 }));

export interface ExportDocument {
  version: typeof EXPORT_VERSION;
  exportedAt: string;
  domains: Array<{ name: string; mode: string; proxyBase: string; enabled: boolean }>;
  deployments: Array<{
    group: string;
    projectLabel: string | null;
    primary: string | null;
    hostnames: Array<{ hostname: string; domain: string; kind: RouteKind; target: string; enabled: boolean }>;
  }>;
}

export type ImportAction = "create" | "update" | "unchanged" | "conflict";

export interface ImportItem {
  /** Position in the normalised document (cloud route, then its site route; deployments in order). */
  index: number;
  hostname: string;
  kind: RouteKind;
  domain: string;
  group: string;
  action: ImportAction;
  /** Conflict code (E17) such as `hostname_taken`, `domain_missing`, `dns_record_exists`, `invalid_target`. */
  code: string | null;
  message: string | null;
  /** For updates: `target`, `enabled`, `projectLabel`, `primary`. */
  changes: string[];
  /** For creates: false when the read-only DNS check was not run for this item (over the per-request cap). */
  dnsChecked: boolean;
}

export interface ImportPlan {
  creates: ImportItem[];
  updates: ImportItem[];
  unchanged: ImportItem[];
  conflicts: ImportItem[];
}

export interface ImportDryRunResponse {
  dryRun: true;
  plan: ImportPlan;
  /** Items from here on were classified without the Cloudflare checks (zone, DNS); pass it as `cursor` to check the next batch. */
  checkedThrough: number;
  nextCursor: number | null;
  total: number;
  warnings: ApiWarning[];
}

export type ImportResultStatus = "created" | "updated" | "unchanged" | "skipped" | "failed";

export interface ImportResult {
  index: number;
  hostname: string;
  kind: RouteKind;
  status: ImportResultStatus;
  code: string | null;
  message: string | null;
}

export interface ImportRemaining {
  index: number;
  hostname: string;
  kind: RouteKind;
}

export interface ImportApplyResponse {
  dryRun: false;
  results: ImportResult[];
  /** Items not processed because of the per-request budget. Send the same document again with `cursor=nextCursor`. */
  remaining: ImportRemaining[];
  nextCursor: number | null;
  total: number;
  counts: Record<ImportResultStatus, number>;
  warnings: ApiWarning[];
  note: string | null;
}
