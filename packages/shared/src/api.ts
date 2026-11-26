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
}

export interface RoutePatchResponse {
  route: RouteDto;
  note: string;
}

export interface RouteDeleteResponse {
  deleted: true;
  id: string;
  hostname: string;
}

export type CheckState = "pass" | "fail" | "warn" | "skipped";

export interface CheckItem {
  id: "registered" | "custom_domain" | "relay" | "ech";
  label: string;
  state: CheckState;
  detail: string | null;
  checkedAt: string;
}

export interface RouteCheckResponse {
  route: RouteDto;
  status: RouteStatus;
  statusDetail: string | null;
  checkedAt: string;
  /** E10 / E24: ECH is on for the zone. A warning, never a failure. `null` when it could not be read. */
  echOn: boolean | null;
  checks: CheckItem[];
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
