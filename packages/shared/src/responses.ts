import { z } from "zod";
import type {
  AuditEntryDto,
  AuditListResponse,
  ApiWarning,
  DeploymentAffectedRoute,
  DeploymentDeleteResponse,
  DeploymentDeleteRouteResult,
  DeploymentDetailResponse,
  DeploymentDto,
  DeploymentHostnameDto,
  DeploymentListResponse,
  DeploymentPatchResponse,
  DeploymentCreateResponse,
  DnsRecordDto,
  DnsRecordsCard,
  DnsReminderRecord,
  EchOffResponse,
  EnvLines,
  ErrorInfo,
  ExportDocument,
  ExternalCheckInfo,
  ExternalDomainCreateResponse,
  ExternalDomainDeleteResponse,
  ExternalDomainDto,
  ExternalDomainListResponse,
  ExternalDomainRouteResponse,
  ExternalRouteDto,
  HealthResponse,
  HostZoneSetupResponse,
  SetupCheckDto,
  SetupStep,
  RouteDeleteResponse,
  HostnameAddResponse,
  HostnameRemoveResponse,
  ImportApplyResponse,
  ImportDryRunResponse,
  ImportItem,
  ImportResult,
  PermissionCheck,
  PrimaryPatchResponse,
  ProbeResponse,
  RouteCheckResponse,
  RouteDetailResponse,
  RouteDto,
  RouteListResponse,
  RoutePatchResponse,
  ZoneListResponse,
  ZonePatchResponse,
  ZoneSummary,
  CheckItem,
} from "./api.js";
import { ROUTE_STATUSES } from "./api.js";
import type {
  AuthStatusResponse,
  LoginResponse,
  MeResponse,
  OkResponse,
  SetupFinishResponse,
  SetupStartResponse,
} from "./auth.js";

/**
 * Zod schemas for every JSON response of the admin API. They are the single description of the wire
 * format: the dashboard parses live responses with them, the contract tests parse every real
 * response with them, and the dashboard's demo server builds its answers with them.
 *
 * Each schema is checked against the hand-written response interface in `api.ts` / `auth.ts` at
 * compile time (see `SchemaChecks` at the bottom), so the two cannot drift apart. The objects are
 * deliberately not `strict`: a client keeps working when the server adds a field. `parseExact` is
 * the strict variant used by tests.
 */

const isoOrNull = z.string().nullable();

export const errorInfoSchema = z.object({ code: z.string(), message: z.string(), hint: z.string() });

// -- auth ---------------------------------------------------------------------------------------

export const authStatusSchema = z.object({ setupRequired: z.boolean(), authMode: z.literal("password_totp") });
export const setupStartResponseSchema = z.object({
  ticket: z.string(),
  totpSecret: z.string(),
  otpauthUri: z.string(),
  expiresInSeconds: z.number(),
});
export const setupFinishResponseSchema = z.object({ recoveryCodes: z.array(z.string()) });
export const loginResponseSchema = z.object({
  username: z.string(),
  sessionExpiresAt: z.string(),
  recoveryCodesRemaining: z.number().nullable(),
});
export const meResponseSchema = z.object({ username: z.string(), sessionExpiresAt: z.string() });
export const okResponseSchema = z.object({ ok: z.literal(true) });

// -- zones --------------------------------------------------------------------------------------

export const zoneSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string().nullable(),
  /** The `domains` row id to send as `domainId` when creating a deployment; `null` while not configured. */
  domainId: z.string().nullable(),
  configured: z.boolean(),
  enabled: z.boolean(),
  proxyBase: z.string(),
  defaultProxyBase: z.string(),
  routeCount: z.number(),
  ech: z.enum(["on", "off"]).nullable(),
  echError: errorInfoSchema.nullable(),
  missing: z.boolean(),
  updatedAt: isoOrNull,
});
export const zoneListResponseSchema = z.object({ zones: z.array(zoneSummarySchema) });
export const zonePatchResponseSchema = z.object({
  zone: z.object({ id: z.string(), name: z.string(), enabled: z.boolean(), proxyBase: z.string(), updatedAt: isoOrNull }),
});
export const echOffResponseSchema = z.object({ zoneId: z.string(), ech: z.enum(["on", "off"]), verified: z.boolean() });

// -- health, probe, audit -----------------------------------------------------------------------

export const permissionCheckSchema = z.object({
  name: z.string(),
  required: z.boolean(),
  status: z.enum(["ok", "missing", "unverified"]),
  detail: z.string().nullable(),
});
const simpleCheck = z.object({ ok: z.boolean(), error: z.string().nullable() });
export const healthResponseSchema = z.object({
  ok: z.boolean(),
  checks: z.object({
    db: simpleCheck,
    kv: simpleCheck,
    accountId: simpleCheck,
    token: z.object({ ok: z.boolean(), status: z.string().nullable(), error: errorInfoSchema.nullable() }),
    permissions: z.object({ ok: z.boolean(), items: z.array(permissionCheckSchema), missing: z.array(z.string()) }),
  }),
});

const probeSideSchema = z.object({
  url: z.string(),
  ok: z.boolean(),
  status: z.number().nullable(),
  error: z.enum(["timeout", "network_error", "redirect"]).nullable(),
});
export const probeResponseSchema = z.object({ deployment: z.string(), cloud: probeSideSchema, site: probeSideSchema });

export const auditEntrySchema = z.object({
  id: z.number(),
  at: z.string(),
  actor: z.string(),
  action: z.string(),
  subject: z.string().nullable(),
  result: z.enum(["ok", "error"]),
  detail: z.string().nullable(),
});
export const auditListResponseSchema = z.object({ entries: z.array(auditEntrySchema), nextCursor: z.string().nullable() });

// -- routes -------------------------------------------------------------------------------------

export const routeStatusSchema = z.enum(ROUTE_STATUSES);

export const routeDtoSchema = z.object({
  id: z.string(),
  hostname: z.string(),
  kind: z.enum(["cloud", "site"]),
  target: z.string(),
  enabled: z.boolean(),
  status: routeStatusSchema,
  statusDetail: z.string().nullable(),
  lastCheckedAt: isoOrNull,
  projectLabel: z.string().nullable(),
  deploymentGroup: z.string(),
  domainId: z.string(),
  domainName: z.string(),
  cfResourceType: z.string(),
  cfResourceId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const apiWarningSchema = z.object({ code: z.string(), message: z.string() });
export const envLinesSchema = z.object({ vite: z.string(), next: z.string(), generic: z.string() });

// -- external domains (Mode B) ------------------------------------------------------------------

export const dnsRecordSchema = z.object({
  id: z.string(),
  purpose: z.enum(["traffic", "cert", "ownership"]),
  type: z.enum(["CNAME", "TXT"]),
  name: z.string(),
  value: z.string(),
  status: z.enum(["pending", "verified", "error"]),
  required: z.boolean(),
  detail: z.string().nullable(),
});
export const dnsRecordsCardSchema = z.object({
  hostname: z.string(),
  domain: z.string(),
  hostZoneName: z.string().nullable(),
  fallbackOrigin: z.string().nullable(),
  certificateMethod: z.string().nullable(),
  hostnameStatus: z.string().nullable(),
  sslStatus: z.string().nullable(),
  errors: z.array(z.string()),
  records: z.array(dnsRecordSchema),
});
export const dnsReminderRecordSchema = z.object({ type: z.enum(["CNAME", "TXT"]), name: z.string(), note: z.string() });

export const externalRouteSchema = z.object({
  state: z.enum(["present", "missing", "manual", "unknown"]),
  pattern: z.string(),
  id: z.string().nullable(),
  detail: z.string().nullable(),
});
export const externalDomainSchema = z.object({
  id: z.string(),
  name: z.string(),
  proxyBase: z.string(),
  hostZoneId: z.string(),
  hostZoneName: z.string().nullable(),
  routeCount: z.number(),
  route: externalRouteSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const externalDomainListResponseSchema = z.object({ domains: z.array(externalDomainSchema) });
export const externalDomainCreateResponseSchema = z.object({ domain: externalDomainSchema, warnings: z.array(apiWarningSchema) });
export const externalDomainRouteResponseSchema = z.object({ domain: externalDomainSchema, changed: z.boolean(), warnings: z.array(apiWarningSchema) });
export const externalDomainDeleteResponseSchema = z.object({ deleted: z.literal(true), id: z.string(), name: z.string(), routeDeleted: z.boolean() });

export const setupCheckSchema = z.object({
  id: z.enum(["token_permission", "custom_hostnames_enabled", "fallback_origin", "fallback_record", "relay_route", "host_zone_ech"]),
  label: z.string(),
  state: z.enum(["pass", "fail", "warn", "unknown"]),
  detail: z.string().nullable(),
  fix: z.string().nullable(),
  readme: z.string().nullable(),
  required: z.boolean(),
});
export const setupStepSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  values: z.array(z.object({ label: z.string(), value: z.string() })),
});
export const hostZoneSetupResponseSchema = z.object({
  hostZoneId: z.string(),
  hostZoneName: z.string(),
  proxyBase: z.string(),
  ready: z.boolean(),
  checks: z.array(setupCheckSchema),
  steps: z.array(setupStepSchema),
  relayPattern: z.string(),
  fallbackOrigin: z.string().nullable(),
  checkedAt: z.string(),
});

// -- routes (continued) -------------------------------------------------------------------------

export const routeListResponseSchema = z.object({ routes: z.array(routeDtoSchema) });
export const routeDetailResponseSchema = z.object({
  route: routeDtoSchema,
  domain: z.object({ id: z.string(), name: z.string(), mode: z.string(), proxyBase: z.string(), enabled: z.boolean() }),
  siblings: z.array(routeDtoSchema),
  url: z.string(),
  env: envLinesSchema,
  dnsRecords: dnsRecordsCardSchema.nullable(),
});
export const routePatchResponseSchema = z.object({ route: routeDtoSchema, note: z.string() });
export const routeDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  id: z.string(),
  hostname: z.string(),
  reminder: z.array(dnsReminderRecordSchema),
});

export const checkItemSchema = z.object({
  id: z.enum(["registered", "custom_domain", "custom_hostname", "hostname_dns", "certificate", "relay", "ech"]),
  label: z.string(),
  state: z.enum(["pass", "fail", "warn", "skipped"]),
  detail: z.string().nullable(),
  checkedAt: z.string(),
});
export const externalCheckInfoSchema = z.object({
  hostnameStatus: z.string().nullable(),
  sslStatus: z.string().nullable(),
  verificationErrors: z.array(z.string()),
  sslErrors: z.array(z.string()),
  refreshed: z.boolean(),
});
export const routeCheckResponseSchema = z.object({
  route: routeDtoSchema,
  status: routeStatusSchema,
  statusDetail: z.string().nullable(),
  checkedAt: z.string(),
  echOn: z.boolean().nullable(),
  checks: z.array(checkItemSchema),
  reminderDue: z.boolean(),
  external: externalCheckInfoSchema.nullable(),
});

// -- deployments --------------------------------------------------------------------------------

export const deploymentCreateResponseSchema = z.object({
  group: z.string(),
  routes: z.array(routeDtoSchema),
  warnings: z.array(apiWarningSchema),
  note: z.string(),
});

export const deploymentHostnameSchema = z.object({
  hostname: z.string(),
  primary: z.boolean(),
  domainId: z.string(),
  domainName: z.string(),
  status: routeStatusSchema,
  echOn: z.boolean().nullable(),
  cloud: routeDtoSchema,
  site: routeDtoSchema.nullable(),
  env: envLinesSchema,
});

export const deploymentDtoSchema = z.object({
  group: z.string(),
  projectLabel: z.string().nullable(),
  deployment: z.string().nullable(),
  targets: z.object({ cloud: z.string().nullable(), site: z.string().nullable() }),
  targetsConsistent: z.boolean(),
  primary: z.string().nullable(),
  status: routeStatusSchema,
  hostnames: z.array(deploymentHostnameSchema),
  unpaired: z.array(routeDtoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastSeen: z.record(z.string(), z.string().nullable()).nullable(),
  warnings: z.array(apiWarningSchema),
});
export const deploymentListResponseSchema = z.object({ deployments: z.array(deploymentDtoSchema) });
export const deploymentDetailResponseSchema = z.object({ deployment: deploymentDtoSchema });

export const hostnameAddResponseSchema = z.object({
  group: z.string(),
  hostname: deploymentHostnameSchema,
  routes: z.array(routeDtoSchema),
  warnings: z.array(apiWarningSchema),
  note: z.string(),
});
export const hostnameRemoveResponseSchema = z.object({
  removed: z.literal(true),
  group: z.string(),
  hostname: z.string(),
  routes: z.array(z.object({ id: z.string(), hostname: z.string(), kind: z.enum(["cloud", "site"]) })),
  primary: z.string().nullable(),
  reminder: z.array(dnsReminderRecordSchema),
});
export const primaryPatchResponseSchema = z.object({
  group: z.string(),
  primary: z.string(),
  changed: z.boolean(),
  updatedAt: z.string(),
});
export const deploymentPatchResponseSchema = z.object({
  group: z.string(),
  dryRun: z.boolean(),
  affected: z.array(
    z.object({
      id: z.string(),
      hostname: z.string(),
      kind: z.enum(["cloud", "site"]),
      enabled: z.boolean(),
      from: z.string(),
      to: z.string(),
    }),
  ),
  projectLabel: z.string().nullable(),
  updatedAt: z.string(),
  warnings: z.array(apiWarningSchema),
  note: z.string().nullable(),
});
export const deploymentDeleteRouteResultSchema = z.object({
  id: z.string(),
  hostname: z.string(),
  kind: z.enum(["cloud", "site"]),
  outcome: z.enum(["deleted", "error"]),
  stage: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export const deploymentDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  group: z.string(),
  routes: z.array(deploymentDeleteRouteResultSchema),
  reminder: z.array(dnsReminderRecordSchema),
});

// -- export / import ----------------------------------------------------------------------------

export const exportDocumentSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  domains: z.array(z.object({ name: z.string(), mode: z.string(), proxyBase: z.string(), enabled: z.boolean() })),
  deployments: z.array(
    z.object({
      group: z.string(),
      projectLabel: z.string().nullable(),
      primary: z.string().nullable(),
      hostnames: z.array(
        z.object({
          hostname: z.string(),
          domain: z.string(),
          kind: z.enum(["cloud", "site"]),
          target: z.string(),
          enabled: z.boolean(),
        }),
      ),
    }),
  ),
});

export const importItemSchema = z.object({
  index: z.number(),
  hostname: z.string(),
  kind: z.enum(["cloud", "site"]),
  domain: z.string(),
  group: z.string(),
  action: z.enum(["create", "update", "unchanged", "conflict"]),
  code: z.string().nullable(),
  message: z.string().nullable(),
  changes: z.array(z.string()),
  dnsChecked: z.boolean(),
});
export const importDryRunResponseSchema = z.object({
  dryRun: z.literal(true),
  plan: z.object({
    creates: z.array(importItemSchema),
    updates: z.array(importItemSchema),
    unchanged: z.array(importItemSchema),
    conflicts: z.array(importItemSchema),
  }),
  checkedThrough: z.number(),
  nextCursor: z.number().nullable(),
  total: z.number(),
  warnings: z.array(apiWarningSchema),
});
const importResultStatus = z.enum(["created", "updated", "unchanged", "skipped", "failed"]);
export const importResultSchema = z.object({
  index: z.number(),
  hostname: z.string(),
  kind: z.enum(["cloud", "site"]),
  status: importResultStatus,
  code: z.string().nullable(),
  message: z.string().nullable(),
});
export const importApplyResponseSchema = z.object({
  dryRun: z.literal(false),
  results: z.array(importResultSchema),
  remaining: z.array(z.object({ index: z.number(), hostname: z.string(), kind: z.enum(["cloud", "site"]) })),
  nextCursor: z.number().nullable(),
  total: z.number(),
  counts: z.object({
    created: z.number(),
    updated: z.number(),
    unchanged: z.number(),
    skipped: z.number(),
    failed: z.number(),
  }),
  warnings: z.array(apiWarningSchema),
  note: z.string().nullable(),
});
/** `POST /api/import` answers with one of the two, depending on `?dryRun=1`. */
export const importResponseSchema = z.discriminatedUnion("dryRun", [importDryRunResponseSchema, importApplyResponseSchema]);

// -- strict comparison for tests and the demo server --------------------------------------------

/**
 * Parse `value` with `schema` and fail when the schema silently dropped a key or filled in a default,
 * i.e. when the response has a field the schema does not describe. Used by the contract tests and the
 * demo server, so the wire format and the schemas must agree in both directions.
 */
export function parseExact<T extends z.ZodType>(schema: T, value: unknown, label = "response"): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${label} does not match its schema: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  }
  const extra = diffKeys(value, parsed.data, "");
  if (extra.length > 0) throw new Error(`${label} has fields the schema does not describe: ${extra.join(", ")}`);
  return parsed.data;
}

function diffKeys(raw: unknown, parsed: unknown, path: string): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) return raw.flatMap((item, i) => diffKeys(item, parsed[i], `${path}[${i}]`));
  if (raw !== null && typeof raw === "object" && parsed !== null && typeof parsed === "object") {
    const known = parsed as Record<string, unknown>;
    return Object.entries(raw as Record<string, unknown>).flatMap(([key, child]) =>
      key in known ? diffKeys(child, known[key], path === "" ? key : `${path}.${key}`) : [path === "" ? key : `${path}.${key}`],
    );
  }
  return [];
}

// -- compile-time agreement with the response interfaces ----------------------------------------

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
type Out<S extends z.ZodType> = z.output<S>;

export type SchemaChecks = [
  Assert<Same<Out<typeof errorInfoSchema>, ErrorInfo>>,
  Assert<Same<Out<typeof authStatusSchema>, AuthStatusResponse>>,
  Assert<Same<Out<typeof setupStartResponseSchema>, SetupStartResponse>>,
  Assert<Same<Out<typeof setupFinishResponseSchema>, SetupFinishResponse>>,
  Assert<Same<Out<typeof loginResponseSchema>, LoginResponse>>,
  Assert<Same<Out<typeof meResponseSchema>, MeResponse>>,
  Assert<Same<Out<typeof okResponseSchema>, OkResponse>>,
  Assert<Same<Out<typeof zoneSummarySchema>, ZoneSummary>>,
  Assert<Same<Out<typeof zoneListResponseSchema>, ZoneListResponse>>,
  Assert<Same<Out<typeof zonePatchResponseSchema>, ZonePatchResponse>>,
  Assert<Same<Out<typeof echOffResponseSchema>, EchOffResponse>>,
  Assert<Same<Out<typeof permissionCheckSchema>, PermissionCheck>>,
  Assert<Same<Out<typeof healthResponseSchema>, HealthResponse>>,
  Assert<Same<Out<typeof probeResponseSchema>, ProbeResponse>>,
  Assert<Same<Out<typeof auditEntrySchema>, AuditEntryDto>>,
  Assert<Same<Out<typeof auditListResponseSchema>, AuditListResponse>>,
  Assert<Same<Out<typeof routeDtoSchema>, RouteDto>>,
  Assert<Same<Out<typeof apiWarningSchema>, ApiWarning>>,
  Assert<Same<Out<typeof envLinesSchema>, EnvLines>>,
  Assert<Same<Out<typeof routeListResponseSchema>, RouteListResponse>>,
  Assert<Same<Out<typeof routeDetailResponseSchema>, RouteDetailResponse>>,
  Assert<Same<Out<typeof dnsRecordSchema>, DnsRecordDto>>,
  Assert<Same<Out<typeof dnsRecordsCardSchema>, DnsRecordsCard>>,
  Assert<Same<Out<typeof dnsReminderRecordSchema>, DnsReminderRecord>>,
  Assert<Same<Out<typeof externalDomainSchema>, ExternalDomainDto>>,
  Assert<Same<Out<typeof externalDomainListResponseSchema>, ExternalDomainListResponse>>,
  Assert<Same<Out<typeof externalDomainCreateResponseSchema>, ExternalDomainCreateResponse>>,
  Assert<Same<Out<typeof externalDomainRouteResponseSchema>, ExternalDomainRouteResponse>>,
  Assert<Same<Out<typeof externalRouteSchema>, ExternalRouteDto>>,
  Assert<Same<Out<typeof externalDomainDeleteResponseSchema>, ExternalDomainDeleteResponse>>,
  Assert<Same<Out<typeof setupCheckSchema>, SetupCheckDto>>,
  Assert<Same<Out<typeof setupStepSchema>, SetupStep>>,
  Assert<Same<Out<typeof hostZoneSetupResponseSchema>, HostZoneSetupResponse>>,
  Assert<Same<Out<typeof externalCheckInfoSchema>, ExternalCheckInfo>>,
  Assert<Same<Out<typeof routeDeleteResponseSchema>, RouteDeleteResponse>>,
  Assert<Same<Out<typeof routePatchResponseSchema>, RoutePatchResponse>>,
  Assert<Same<Out<typeof checkItemSchema>, CheckItem>>,
  Assert<Same<Out<typeof routeCheckResponseSchema>, RouteCheckResponse>>,
  Assert<Same<Out<typeof deploymentCreateResponseSchema>, DeploymentCreateResponse>>,
  Assert<Same<Out<typeof deploymentHostnameSchema>, DeploymentHostnameDto>>,
  Assert<Same<Out<typeof deploymentDtoSchema>, DeploymentDto>>,
  Assert<Same<Out<typeof deploymentListResponseSchema>, DeploymentListResponse>>,
  Assert<Same<Out<typeof deploymentDetailResponseSchema>, DeploymentDetailResponse>>,
  Assert<Same<Out<typeof hostnameAddResponseSchema>, HostnameAddResponse>>,
  Assert<Same<Out<typeof hostnameRemoveResponseSchema>, HostnameRemoveResponse>>,
  Assert<Same<Out<typeof primaryPatchResponseSchema>, PrimaryPatchResponse>>,
  Assert<Same<Out<typeof deploymentPatchResponseSchema>, DeploymentPatchResponse>>,
  Assert<Same<Out<typeof deploymentDeleteRouteResultSchema>, DeploymentDeleteRouteResult>>,
  Assert<Same<Out<typeof deploymentDeleteResponseSchema>, DeploymentDeleteResponse>>,
  Assert<Same<Out<typeof exportDocumentSchema>, ExportDocument>>,
  Assert<Same<Out<typeof importItemSchema>, ImportItem>>,
  Assert<Same<Out<typeof importResultSchema>, ImportResult>>,
  Assert<Same<Out<typeof importDryRunResponseSchema>, ImportDryRunResponse>>,
  Assert<Same<Out<typeof importApplyResponseSchema>, ImportApplyResponse>>,
];
// Referenced so `noUnusedLocals` stays quiet about the type-only imports above in tooling that checks them.
export type DeploymentAffectedRouteCheck = Assert<
  Same<Out<typeof deploymentPatchResponseSchema>["affected"][number], DeploymentAffectedRoute>
>;
