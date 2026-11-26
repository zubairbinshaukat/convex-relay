import { ROUTE_STATUSES, type RouteDto, type RouteKind, type RouteStatus } from "@convex-relay/shared";
import { ApiError } from "../errors.js";

/** A `routes` row joined with the columns of its `domains` row that the handlers need. */
export interface RouteRow {
  id: string;
  domain_id: string;
  deployment_group: string;
  project_label: string | null;
  hostname: string;
  kind: string;
  target_url: string;
  enabled: number;
  cf_resource_type: string;
  cf_resource_id: string | null;
  status: string;
  status_detail: string | null;
  last_checked_at: string | null;
  is_primary: number;
  created_at: string;
  updated_at: string;
  domain_name: string;
  domain_mode: string;
  domain_enabled: number;
  zone_id: string | null;
  proxy_base: string;
}

export const ROUTE_SELECT = `SELECT r.id, r.domain_id, r.deployment_group, r.project_label, r.hostname, r.kind, r.target_url, r.enabled,
  r.cf_resource_type, r.cf_resource_id, r.status, r.status_detail, r.last_checked_at, r.is_primary, r.created_at, r.updated_at,
  d.name AS domain_name, d.mode AS domain_mode, d.enabled AS domain_enabled, d.zone_id AS zone_id, d.proxy_base AS proxy_base
  FROM routes r JOIN domains d ON d.id = r.domain_id`;

export function loadRoute(db: D1Database, id: string): Promise<RouteRow | null> {
  return db.prepare(`${ROUTE_SELECT} WHERE r.id = ?1`).bind(id).first<RouteRow>();
}

export function loadGroup(db: D1Database, group: string): Promise<{ results: RouteRow[] }> {
  return db.prepare(`${ROUTE_SELECT} WHERE r.deployment_group = ?1 ORDER BY r.kind, r.hostname`).bind(group).all<RouteRow>();
}

const asStatus = (value: string): RouteStatus => ((ROUTE_STATUSES as readonly string[]).includes(value) ? (value as RouteStatus) : "error");

export function toDto(row: RouteRow): RouteDto {
  return {
    id: row.id,
    hostname: row.hostname,
    kind: row.kind === "site" ? "site" : "cloud",
    target: row.target_url,
    enabled: row.enabled === 1,
    status: asStatus(row.status),
    statusDetail: row.status_detail,
    lastCheckedAt: row.last_checked_at,
    projectLabel: row.project_label,
    deploymentGroup: row.deployment_group,
    domainId: row.domain_id,
    domainName: row.domain_name,
    cfResourceType: row.cf_resource_type,
    cfResourceId: row.cf_resource_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const routeNotFound = () =>
  new ApiError(404, "route_not_found", "No route with this id.", "Reload the route list; it may have been deleted.");

export const staleRoute = () =>
  new ApiError(409, "conflict", "This route was changed by someone else.", "Reload the route and apply your change again.");

export const dbError = () =>
  new ApiError(500, "database_error", "The database rejected the change.", "Try again; check the Worker logs if it persists.");

export const kindOf =(row: Pick<RouteRow, "kind">): RouteKind => (row.kind === "site" ? "site" : "cloud");

/** Short, secret-free description of a failure, for `status_detail` and the audit log: only error classes and codes. */
export function errorLabel(error: unknown): string {
  if (error instanceof ApiError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name : "unknown";
}
