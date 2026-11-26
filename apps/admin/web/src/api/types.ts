/**
 * Response/request contract between the dashboard and the admin API.
 *
 * - Endpoints that already exist reuse the types from `@convex-relay/shared`.
 * - Endpoints still being built (routes, deployments, aliases, external domains, export/import) are
 *   described here and parsed with Zod. The mock server implements exactly these shapes, so switching
 *   to the real API needs no UI change as long as it matches (see apps/admin/web/README.md).
 */
import { z } from "zod";

export type {
  AuditEntryDto,
  AuditListResponse,
  AuthStatusResponse,
  EchOffResponse,
  ErrorInfo,
  HealthResponse,
  MeResponse,
  PermissionCheck,
  PermissionStatus,
  ProbeResponse,
  SetupFinishResponse,
  SetupStartResponse,
  ZoneListResponse,
  ZonePatchResponse,
  ZoneSummary,
} from "@convex-relay/shared";

// ---------------------------------------------------------------------------
// shared building blocks (Zod, so live responses are validated)
// ---------------------------------------------------------------------------

const errorInfo = z.object({ code: z.string(), message: z.string(), hint: z.string() });
const isoOrNull = z.string().nullable();

export const authStatusSchema = z.object({ setupRequired: z.boolean(), authMode: z.string() });
export const meSchema = z.object({ username: z.string(), sessionExpiresAt: z.string() });
export const loginResponseSchema = z.object({
  username: z.string(),
  sessionExpiresAt: z.string(),
  recoveryCodesRemaining: z.number().nullable().optional(),
});
export const setupStartSchema = z.object({
  ticket: z.string(),
  totpSecret: z.string(),
  otpauthUri: z.string(),
  expiresInSeconds: z.number(),
});
export const setupFinishSchema = z.object({ recoveryCodes: z.array(z.string()) });
export const okSchema = z.object({ ok: z.boolean() });

export const zoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string().nullable(),
  configured: z.boolean(),
  enabled: z.boolean(),
  proxyBase: z.string(),
  defaultProxyBase: z.string(),
  routeCount: z.number(),
  ech: z.enum(["on", "off"]).nullable(),
  echError: errorInfo.nullable(),
  missing: z.boolean(),
  updatedAt: isoOrNull,
  /** Optional: the id of the stored `domains` row, when the API exposes it. The UI falls back to the zone id. */
  domainId: z.string().optional(),
});
export const zoneListSchema = z.object({ zones: z.array(zoneSchema) });
export const zonePatchSchema = z.object({
  zone: z.object({ id: z.string(), name: z.string(), enabled: z.boolean(), proxyBase: z.string(), updatedAt: isoOrNull }),
});
export const echOffSchema = z.object({ zoneId: z.string(), ech: z.enum(["on", "off"]), verified: z.boolean() });

const permissionCheck = z.object({
  name: z.string(),
  required: z.boolean(),
  status: z.enum(["ok", "missing", "unverified"]),
  detail: z.string().nullable(),
});
const simpleCheck = z.object({ ok: z.boolean(), error: z.string().nullable() });
export const healthSchema = z.object({
  ok: z.boolean(),
  checks: z.object({
    db: simpleCheck,
    kv: simpleCheck,
    accountId: simpleCheck,
    token: z.object({ ok: z.boolean(), status: z.string().nullable(), error: errorInfo.nullable() }),
    permissions: z.object({ ok: z.boolean(), items: z.array(permissionCheck), missing: z.array(z.string()) }),
  }),
});

const probeSide = z.object({
  url: z.string(),
  ok: z.boolean(),
  status: z.number().nullable(),
  error: z.enum(["timeout", "network_error", "redirect"]).nullable(),
});
export const probeSchema = z.object({ deployment: z.string(), cloud: probeSide, site: probeSide });

export const auditListSchema = z.object({
  entries: z.array(
    z.object({
      id: z.number(),
      at: z.string(),
      actor: z.string(),
      action: z.string(),
      subject: z.string().nullable(),
      result: z.enum(["ok", "error"]),
      detail: z.string().nullable(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// routes and deployments (PRD 4.2, 4.3, 4.5)
// ---------------------------------------------------------------------------

export const ROUTE_STATUSES = ["provisioning", "pending_dns", "pending_cert", "active", "error", "disabled"] as const;
export type RouteStatus = (typeof ROUTE_STATUSES)[number];

export const routeSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  /** Name of the domain the hostname lives on (zone name or external domain). */
  domainName: z.string(),
  mode: z.enum(["cloudflare", "external"]),
  deploymentGroup: z.string(),
  projectLabel: z.string().nullable(),
  hostname: z.string(),
  kind: z.enum(["cloud", "site"]),
  targetUrl: z.string(),
  enabled: z.boolean(),
  status: z.enum(ROUTE_STATUSES),
  statusDetail: z.string().nullable(),
  lastCheckedAt: isoOrNull,
  /** The hostname the owner marked as primary (set on both routes of that hostname pair). */
  isPrimary: z.boolean().optional(),
  /** E25: when the relay last served this hostname; best effort, absent when unknown. */
  lastSeenAt: isoOrNull.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RouteDto = z.infer<typeof routeSchema>;

export const routeListSchema = z.object({ routes: z.array(routeSchema) });

export const dnsRecordSchema = z.object({
  id: z.string(),
  /** traffic = CNAME to the fallback origin; cert = certificate validation TXT; ownership = ownership TXT. */
  purpose: z.enum(["traffic", "cert", "ownership"]),
  type: z.enum(["CNAME", "TXT"]),
  /** Full record name, e.g. `shop.proxy.example.com` or `_acme-challenge.shop.proxy.example.com`. */
  name: z.string(),
  value: z.string(),
  status: z.enum(["pending", "verified", "error"]),
  detail: z.string().nullable().optional(),
});
export type DnsRecord = z.infer<typeof dnsRecordSchema>;

export const dnsRecordsCardSchema = z.object({
  /** The hostname the records are for. */
  hostname: z.string(),
  /** The domain at the external DNS provider (used to strip the suffix for providers that want relative names). */
  domain: z.string(),
  fallbackOrigin: z.string(),
  records: z.array(dnsRecordSchema),
});
export type DnsRecordsCard = z.infer<typeof dnsRecordsCardSchema>;

export const domainInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  mode: z.enum(["cloudflare", "external"]),
  proxyBase: z.string(),
  enabled: z.boolean(),
  ech: z.enum(["on", "off"]).nullable(),
});
export type DomainInfo = z.infer<typeof domainInfoSchema>;

export const CHECK_KEYS = ["hostname", "dns", "certificate", "ech", "relay"] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];
export const checkItemSchema = z.object({
  key: z.enum(CHECK_KEYS),
  state: z.enum(["ok", "pending", "failed", "unknown"]),
  at: isoOrNull,
  detail: z.string().nullable(),
});
export type CheckItem = z.infer<typeof checkItemSchema>;

export const routeDetailSchema = z.object({
  route: routeSchema,
  domain: domainInfoSchema,
  /** The other routes of the same deployment group (cloud/site pairs of every hostname). */
  siblings: z.array(routeSchema),
  checks: z.array(checkItemSchema),
  /** Mode B only. */
  dnsRecords: dnsRecordsCardSchema.nullable().optional(),
});
export type RouteDetail = z.infer<typeof routeDetailSchema>;

export const deploymentCreateResponseSchema = z.object({
  group: z.string(),
  routes: z.array(routeSchema),
  note: z.string(),
});
export type DeploymentCreateResponse = z.infer<typeof deploymentCreateResponseSchema>;

export interface DeploymentCreateRequest {
  domainId: string;
  name: string;
  target: string;
  includeSite: boolean;
  projectLabel?: string;
  saveAnyway?: boolean;
}

export interface RoutePatchRequest {
  target?: string;
  projectLabel?: string | null;
  enabled?: boolean;
  /** Optimistic concurrency token (E14): the `updatedAt` the UI last saw. */
  expectedUpdatedAt: string;
}

export const routePatchResponseSchema = z.object({ route: routeSchema, note: z.string().optional() });

export const deleteResponseSchema = z.object({
  deleted: z.array(z.string()),
  /** E15: records the owner should remove at an external DNS provider. */
  reminder: z.array(dnsRecordSchema).optional(),
});

// ---------------------------------------------------------------------------
// aliases (4.5.2), external domains, export/import: may be unavailable (404 not_found)
// ---------------------------------------------------------------------------

export const externalDomainSchema = z.object({
  id: z.string(),
  name: z.string(),
  hostZoneId: z.string(),
  hostZoneName: z.string(),
  /** Hostnames are built as <name>.<proxyBase>, e.g. proxy.example.org. */
  proxyBase: z.string(),
  routeCount: z.number(),
  createdAt: z.string(),
});
export type ExternalDomain = z.infer<typeof externalDomainSchema>;
export const externalDomainListSchema = z.object({
  domains: z.array(externalDomainSchema),
  /** Host-zone setup status (PRD F4): whether the one-time Cloudflare-for-SaaS setup is complete. */
  hostZoneSetup: z
    .array(z.object({ hostZoneId: z.string(), fallbackOriginActive: z.boolean(), routePresent: z.boolean() }))
    .optional(),
});
export const externalDomainCreateSchema = z.object({ domain: externalDomainSchema });

export const exportSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  domains: z.array(z.record(z.string(), z.unknown())),
  routes: z.array(z.record(z.string(), z.unknown())),
});
export type ExportFile = z.infer<typeof exportSchema>;

export const importPreviewSchema = z.object({
  dryRun: z.boolean(),
  creates: z.array(z.string()),
  updates: z.array(z.string()),
  conflicts: z.array(z.object({ hostname: z.string(), reason: z.string() })),
});
export type ImportPreview = z.infer<typeof importPreviewSchema>;

