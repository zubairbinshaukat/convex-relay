/**
 * What the dashboard knows about the admin API.
 *
 * - **Wire types and their Zod schemas come from `@convex-relay/shared`** (`responses.ts`). The
 *   dashboard parses every live response with them, the Worker's contract tests parse every real
 *   response with the same code, and the demo server builds its answers with them. Nothing here
 *   re-describes a response the API already has.
 * - **View types** (`RouteView`, `CheckView`, `RouteDetailView`) are UI-only: they combine several
 *   responses into the shape the screens draw. They are never sent or received.
 * - **Planned features** (external domains / "Mode B", DNS record cards) have no endpoint yet. They are
 *   described at the bottom of this file as optional extensions; a server without them answers
 *   404 `not_found`, which the UI shows as "not available in this version yet".
 */
import { deploymentDeleteResponseSchema, hostnameRemoveResponseSchema, routeDetailResponseSchema } from "@convex-relay/shared";
import type {
  CheckItem as ApiCheckItem,
  DeploymentDetailResponse,
  DeploymentDto,
  RouteCheckResponse,
  RouteDetailResponse,
  RouteDto,
} from "@convex-relay/shared";
import { z } from "zod";

export type {
  ApiWarning,
  AuditEntryDto,
  AuditListResponse,
  AuthStatusResponse,
  CheckState,
  DeploymentCreateResponse,
  DeploymentDeleteResponse,
  DeploymentDetailResponse,
  DeploymentDto,
  DeploymentHostnameDto,
  DeploymentListResponse,
  DeploymentPatchResponse,
  EchOffResponse,
  EnvLines,
  ErrorInfo,
  ExportDocument,
  HealthResponse,
  HostnameAddResponse,
  HostnameRemoveResponse,
  ImportApplyResponse,
  ImportDryRunResponse,
  ImportItem,
  ImportResult,
  LoginResponse,
  MeResponse,
  PermissionCheck,
  PermissionStatus,
  PrimaryPatchResponse,
  ProbeResponse,
  RouteCheckResponse,
  RouteDetailResponse,
  RouteDto,
  RouteStatus,
  SetupFinishResponse,
  SetupStartResponse,
  ZoneListResponse,
  ZonePatchResponse,
  ZoneSummary,
} from "@convex-relay/shared";
export { ROUTE_STATUSES } from "@convex-relay/shared";

// ---------------------------------------------------------------------------
// UI view types
// ---------------------------------------------------------------------------

/** A route as the screens draw it: the API route plus what the deployment says about it. */
export type RouteView = RouteDto & {
  /** The route belongs to the primary hostname of its deployment (both its main and its `.site` route). */
  isPrimary: boolean;
  /** E25: when the relay last served this hostname. The API does not provide it yet, so this is `null` today. */
  lastSeenAt: string | null;
};

/** The keys of a health check row. They are the API's own check ids. */
export type CheckKey = ApiCheckItem["id"];
export const CHECK_KEYS: readonly CheckKey[] = ["registered", "custom_domain", "relay", "ech"];

/** One row of the health checklist, in the words of the UI (`pending` = "still waiting", not an API state). */
export interface CheckView {
  key: CheckKey;
  state: "ok" | "pending" | "failed" | "unknown";
  at: string | null;
  detail: string | null;
}

/** Everything the route detail drawer draws, assembled from four calls (see `useRouteDetail`). */
export interface RouteDetailView {
  route: RouteView;
  /** The other routes of the deployment, from `GET /api/deployments/:group`. */
  siblings: RouteView[];
  /** The domain the route lives on, from `GET /api/routes/:id`. */
  domain: RouteDetailResponse["domain"];
  /** The whole deployment: hostnames, primary and the version token (`updatedAt`) for edits. */
  deployment: DeploymentDto;
  /** The result of the last `POST /api/routes/:id/check`; `null` when the check itself failed (see `checkError`). */
  check: RouteCheckResponse | null;
  checkError: unknown;
  checks: CheckView[];
  /** Mode B only (planned): the DNS records the owner has to add at an external provider. */
  dnsRecords: DnsRecordsCard | null;
}

export interface RoutesData {
  routes: RouteView[];
  deployments: DeploymentDto[];
}

export interface DeploymentCreateRequest {
  domainId: string;
  name: string;
  target: string;
  includeSite: boolean;
  projectLabel?: string;
  saveAnyway?: boolean;
}

export type DeploymentDetail = DeploymentDetailResponse["deployment"];

// ---------------------------------------------------------------------------
// Planned features (no endpoint in the API yet)
// ---------------------------------------------------------------------------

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

/** `GET /api/routes/:id` for a Mode B route would add the record card. Absent in every real response today. */
export const routeDetailWireSchema = routeDetailResponseSchema.extend({ dnsRecords: dnsRecordsCardSchema.nullish() });

/** Deleting a Mode B deployment would remind the owner of the records to remove (E15). Absent today. */
export const deploymentDeleteWireSchema = deploymentDeleteResponseSchema.extend({ reminder: z.array(dnsRecordSchema).optional() });
export const hostnameRemoveWireSchema = hostnameRemoveResponseSchema.extend({ reminder: z.array(dnsRecordSchema).optional() });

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
