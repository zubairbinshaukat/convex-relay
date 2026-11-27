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
  /** Mode B: Cloudflare zone id of the host zone (the zone Cloudflare for SaaS runs on); 
ull for Mode A. */
  host_zone_id: string | null;
  /** Mode B: name of the host zone's domain row, for messages. */
  host_zone_name: string | null;
  proxy_base: string;
}

export const ROUTE_SELECT = `SELECT r.id, r.domain_id, r.deployment_group, r.project_label, r.hostname, r.kind, r.target_url, r.enabled,
  r.cf_resource_type, r.cf_resource_id, r.status, r.status_detail, r.last_checked_at, r.is_primary, r.created_at, r.updated_at,
  d.name AS domain_name, d.mode AS domain_mode, d.enabled AS domain_enabled, d.zone_id AS zone_id, d.host_zone_id AS host_zone_id, d.proxy_base AS proxy_base,
  (SELECT h.name FROM domains h WHERE h.mode = 'cloudflare' AND h.zone_id = d.host_zone_id LIMIT 1) AS host_zone_name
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

export const kindOf = (row: Pick<RouteRow, "kind">): RouteKind => (row.kind === "site" ? "site" : "cloud");

/** The route belongs to an external domain (Mode B): its Cloudflare resource is a custom hostname in the host zone. */
export const isExternal = (row: Pick<RouteRow, "domain_mode">): boolean => row.domain_mode === "external";

/**
 * The Cloudflare zone whose ECH setting matters for a route (E10, E24): the zone itself in Mode A, the HOST zone in
 * Mode B (the customer's CNAME makes browsers read the HTTPS record of the host zone's fallback origin).
 */
export const echZoneId = (row: Pick<RouteRow, "zone_id" | "host_zone_id">): string | null => row.zone_id ?? row.host_zone_id;

/** Short, secret-free description of a failure, for `status_detail` and the audit log: only error classes and codes. */
export function errorLabel(error: unknown): string {
  if (error instanceof ApiError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name : "unknown";
}
