/**
 * What the dashboard knows about the admin API.
 *
 * - **Wire types and their Zod schemas come from `@convex-relay/shared`** (`responses.ts`). The
 *   dashboard parses every live response with them, the Worker's contract tests parse every real
 *   response with the same code, and the demo server builds its answers with them. Nothing here
 *   re-describes a response the API already has.
 * - **View types** (`RouteView`, `CheckView`, `RouteDetailView`) are UI-only: they combine several
 *   responses into the shape the screens draw. They are never sent or received.
 * - **External domains (Mode B)** and the DNS records card are part of the API (shared schemas); a server that
 *   does not have them answers 404 `not_found`, which the UI shows as "not available in this version yet".
 */
import type {
  CheckItem as ApiCheckItem,
  DeploymentDetailResponse,
  DeploymentDto,
  DnsRecordDto,
  DnsRecordsCard,
  RouteCheckResponse,
  RouteDetailResponse,
  RouteDto,
} from "@convex-relay/shared";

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
  DnsRecordPurpose,
  DnsRecordsCard,
  DnsRecordState,
  DnsReminderRecord,
  ExternalCheckInfo,
  ExternalDomainCreateResponse,
  ExternalDomainDto,
  ExternalRouteDto,
  ExternalRouteState,
  ExternalDomainListResponse,
  HostZoneSetupResponse,
  SetupCheckDto,
  SetupCheckState,
  SetupStep,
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
/** The rows of a Mode B route (external domain): the custom hostname, the CNAME, the certificate, then the same relay and ECH rows. */
export const EXTERNAL_CHECK_KEYS: readonly CheckKey[] = ["registered", "custom_hostname", "hostname_dns", "certificate", "relay", "ech"];

/** One record of the records card (an alias of the shared type, kept short for the screens). */
export type DnsRecord = DnsRecordDto;
export type ExternalDomain = import("@convex-relay/shared").ExternalDomainDto;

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

