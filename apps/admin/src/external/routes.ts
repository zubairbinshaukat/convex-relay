import {
  externalDomainCreateRequestSchema,
  externalDomainIdSchema,
  hostZoneSetupQuerySchema,
  resolveExternalDomain,
  type ApiWarning,
  type ExternalDomainCreateResponse,
  type ExternalDomainDeleteResponse,
  type ExternalDomainDto,
  type ExternalDomainListResponse,
  type ExternalDomainRouteResponse,
  type ExternalRouteDto,
  type HostZoneSetupResponse,
} from "@convex-relay/shared";
import type { CfClient, WorkersRoute } from "@convex-relay/cf-client";
import { Hono, type Context } from "hono";
import { audit, auditBestEffort } from "../audit.js";
import { cf, isConfigured, toApiError } from "../cloudflare.js";
import { requireRelayService } from "../deployments/provision.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson, readQuery, validate } from "../http.js";
import { ensureRoute, removeRoute, routeState, type EnsureRoute } from "./managed-route.js";
import { readHostZoneSetup, relayPatternFor } from "./setup.js";

export const externalDomainRoutes = new Hono<AppEnv>();

/** The most routes of one external domain whose hostnames the setup check looks at (keeps it to a handful of reads). */
const MAX_COVERED_HOSTNAMES = 20;

interface ExternalRow {
  id: string;
  name: string;
  host_zone_id: string | null;
  proxy_base: string;
  route_id: string | null;
  created_at: string;
  updated_at: string;
  host_zone_name: string | null;
  n: number;
}

const SELECT = `SELECT e.id, e.name, e.host_zone_id, e.proxy_base, e.route_id, e.created_at, e.updated_at,
  (SELECT h.name FROM domains h WHERE h.mode = 'cloudflare' AND h.zone_id = e.host_zone_id LIMIT 1) AS host_zone_name,
  (SELECT COUNT(*) FROM routes r WHERE r.domain_id = e.id) AS n
  FROM domains e WHERE e.mode = 'external'`;

const toDto = (row: ExternalRow, route: ExternalRouteDto): ExternalDomainDto => ({
  id: row.id,
  name: row.name,
  proxyBase: row.proxy_base,
  hostZoneId: row.host_zone_id ?? "",
  hostZoneName: row.host_zone_name,
  routeCount: row.n,
  route,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const idParam = (c: Context<AppEnv>): string => validate(externalDomainIdSchema, c.req.param("id"), "Use an id from GET /api/external-domains.");

const notFound = () => new ApiError(404, "external_domain_not_found", "No external domain with this id.", "Reload the list; it may have been removed.");

/** The host zone must be an enabled Cloudflare-mode domain of this panel (so the token can see it and the owner chose it). */
async function loadHostZone(db: D1Database, zoneId: string): Promise<{ id: string; name: string }> {
  const row = await db
    .prepare("SELECT id, name, enabled FROM domains WHERE mode = 'cloudflare' AND zone_id = ?1")
    .bind(zoneId)
    .first<{ id: string; name: string; enabled: number }>();
  if (!row) {
    throw new ApiError(404, "host_zone_not_found", "This Cloudflare zone is not set up in this panel.", "Enable the zone on the Domains screen first, then pick it as the host zone.");
  }
  if (row.enabled !== 1) {
    throw new ApiError(409, "host_zone_disabled", `${row.name} is disabled.`, "Enable the zone on the Domains screen, then pick it as the host zone.");
  }
  return row;
}

const domainProblem = (reason: "invalid_domain" | "invalid_proxy_base" | "outside_domain" | "inside_host_zone", hostZoneName: string): ApiError => {
  switch (reason) {
    case "invalid_domain":
      return new ApiError(
        400,
        "invalid_domain",
        "This is not a domain name the relay can use.",
        "Enter the domain you own at your DNS provider, for example example.com. Apps always live on a subdomain of it (quiz.proxy.example.com): a CNAME cannot be placed on the bare domain, so only subdomains are supported.",
      );
    case "invalid_proxy_base":
    case "outside_domain":
      return new ApiError(
        400,
        "invalid_proxy_base",
        reason === "outside_domain" ? "The proxy base must be the domain itself or a name inside it." : "The proxy base is not a valid hostname.",
        "Use something like proxy.example.com. Apps will be <app>.<proxy base>, never the bare domain (a CNAME cannot live there).",
      );
    case "inside_host_zone":
      return new ApiError(
        400,
        "domain_in_host_zone",
        `This name is inside the host zone ${hostZoneName}, which is already a Cloudflare zone.`,
        `Enable ${hostZoneName} on the Domains screen and use it as a normal Cloudflare zone; external domains are for names whose DNS is at another provider.`,
      );
  }
};

/** `null` when `RELAY_WORKER_NAME` is not configured (the list then cannot judge the route). */
function relayServiceOf(c: Context<AppEnv>): string | null {
  return isConfigured(c.env.RELAY_WORKER_NAME) ? c.env.RELAY_WORKER_NAME : null;
}

/** The warning that goes with a refused route pattern: what happened and the documented fallback (README, step 4). */
function rejectedWarning(pattern: string, message: string): ApiWarning {
  return {
    code: "route_pattern_rejected",
    message: `${message.trim()} The domain has no managed route. Either use the one-time fallback (a catch-all Workers route */* for the relay on the host zone, with PASSTHROUGH_UNKNOWN=true and PASSTHROUGH_ZONE=<host zone> on the relay; README, "External domains", step 4), or fix the cause and press Recreate route to retry ${pattern}.`,
  };
}

const present = (pattern: string, id: string): ExternalRouteDto => ({ state: "present", pattern, id, detail: null });
const missing = (pattern: string, detail: string): ExternalRouteDto => ({ state: "missing", pattern, id: null, detail });

// ---------------------------------------------------------------------------
// GET /api/external-domains
// ---------------------------------------------------------------------------

/**
 * Stored data plus the route state of each domain, read live from the host zones (ONE Cloudflare call per distinct host
 * zone). A failing read gives route state `unknown`; the list itself never fails because of Cloudflare.
 */
externalDomainRoutes.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(`${SELECT} ORDER BY e.name`).all<ExternalRow>();
  const service = relayServiceOf(c);
  const zones = [...new Set(results.map((r) => r.host_zone_id).filter((z): z is string => z !== null))];
  const routesByZone = new Map<string, WorkersRoute[] | null>();
  if (zones.length > 0 && service !== null) {
    let client: CfClient | null = null;
    try {
      client = cf(c);
    } catch {
      client = null;
    }
    await Promise.all(
      zones.map(async (zone) => {
        try {
          routesByZone.set(zone, client ? await client.listWorkersRoutes(zone) : null);
        } catch {
          routesByZone.set(zone, null);
        }
      }),
    );
  }
  const body: ExternalDomainListResponse = {
    domains: results.map((row) =>
      toDto(row, routeState({ proxyBase: row.proxy_base, routeId: row.route_id, routes: row.host_zone_id === null ? null : (routesByZone.get(row.host_zone_id) ?? null), relayService: service })),
    ),
  };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// POST /api/external-domains
// ---------------------------------------------------------------------------

/**
 * Order (PRD 3.3.1): validate, create the Worker route on the host zone, then store the domain with its `route_id`. If the
 * database write fails the route is deleted again, so nothing is left behind. A pattern Cloudflare refuses does not
 * block the domain: it is added without a route and the answer carries a `route_pattern_rejected` warning. A missing
 * permission or an unreachable Cloudflare does block it (nothing is created).
 */
externalDomainRoutes.post("/", async (c) => {
  const body = await readJson(c, externalDomainCreateRequestSchema);
  const session = c.get("session");
  const db = c.env.DB;
  const reject = async (error: ApiError): Promise<never> => {
    await auditBestEffort(db, { actor: session.username, action: "external_domain.create", subject: body.name, result: "error", detail: `rejected: ${error.code}` });
    throw error;
  };

  const host = await loadHostZone(db, body.hostZoneId).catch((e: unknown) => (e instanceof ApiError ? reject(e) : Promise.reject(e)));
  const resolved = resolveExternalDomain({ name: body.name, proxyBase: body.proxyBase, hostZoneName: host.name });
  if (!resolved.ok) return reject(domainProblem(resolved.reason, host.name));

  const taken = await db.prepare("SELECT 1 AS x FROM domains WHERE name = ?1").bind(resolved.name).first();
  if (taken) return reject(new ApiError(409, "domain_name_taken", `${resolved.name} is already registered as a domain.`, "Remove the other entry first, or use another name."));
  // One route per base: two domains on the same base would share (and one would delete) it.
  const baseTaken = await db
    .prepare("SELECT name FROM domains WHERE mode = 'external' AND host_zone_id = ?1 AND proxy_base = ?2")
    .bind(body.hostZoneId, resolved.proxyBase)
    .first<{ name: string }>();
  if (baseTaken) {
    return reject(new ApiError(409, "proxy_base_taken", `${baseTaken.name} already uses the address base ${resolved.proxyBase} on this host zone.`, "Pick another address base so each domain has its own relay route."));
  }

  const service = requireRelayService(c);
  const client = cf(c);
  const pattern = relayPatternFor(resolved.proxyBase);
  let route: EnsureRoute;
  try {
    route = await ensureRoute(client, { zoneId: body.hostZoneId, proxyBase: resolved.proxyBase, service });
  } catch (error) {
    if (error instanceof ApiError) return reject(error);
    throw error;
  }
  const routeId = route.kind === "rejected" ? null : route.id;

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  /** Only a route this request created is deleted again; an adopted one existed before. Returns a hint when that fails. */
  const undoRoute = async (): Promise<string> => {
    if (route.kind !== "created") return "";
    try {
      await removeRoute(client, body.hostZoneId, route.id);
      return "";
    } catch {
      return ` The Worker route ${pattern} (id ${route.id}) could not be deleted again; remove it in the Cloudflare dashboard (host zone > Workers Routes).`;
    }
  };
  let inserted = false;
  try {
    const result = await db
      .prepare(
        `INSERT INTO domains (id, name, mode, zone_id, host_zone_id, proxy_base, route_id, enabled, created_at, updated_at)
         VALUES (?1, ?2, 'external', NULL, ?3, ?4, ?6, 1, ?5, ?5) ON CONFLICT DO NOTHING`,
      )
      .bind(id, resolved.name, body.hostZoneId, resolved.proxyBase, now, routeId)
      .run();
    inserted = result.meta.changes === 1;
  } catch {
    const left = await undoRoute();
    return reject(new ApiError(500, "database_error", "The database rejected the change.", `Try again; check the Worker logs if it persists.${left}`));
  }
  if (!inserted) {
    const left = await undoRoute();
    return reject(new ApiError(409, "domain_name_taken", `${resolved.name} is already registered as a domain.`, `Remove the other entry first, or use another name.${left}`));
  }

  const warnings: ApiWarning[] = route.kind === "rejected" ? [rejectedWarning(pattern, route.message)] : [];
  await audit(db, {
    actor: session.username,
    action: "external_domain.create",
    subject: resolved.name,
    result: "ok",
    detail: `host_zone=${host.name} proxy_base=${resolved.proxyBase} route=${route.kind}${routeId ? ` ${routeId}` : ""}`,
  });
  const row = await db.prepare(`${SELECT} AND e.id = ?1`).bind(id).first<ExternalRow>();
  const dto = toDto(row!, routeId === null ? missing(pattern, route.kind === "rejected" ? route.message.trim() : `There is no route ${pattern} for the relay.`) : present(pattern, routeId));
  const response: ExternalDomainCreateResponse = { domain: dto, warnings };
  return c.json(response, 201);
});

// ---------------------------------------------------------------------------
// POST /api/external-domains/:id/route  (Recreate route)
// ---------------------------------------------------------------------------

/**
 * Create the managed route again when it is missing (deleted in the dashboard, or its pattern was refused before).
 * Nothing happens when the stored route is still there (`changed: false`). An explicit owner action; audited.
 */
externalDomainRoutes.post("/:id/route", async (c) => {
  const id = idParam(c);
  const session = c.get("session");
  const db = c.env.DB;
  const row = await db.prepare(`${SELECT} AND e.id = ?1`).bind(id).first<ExternalRow>();
  if (!row || row.host_zone_id === null) throw notFound();
  const service = requireRelayService(c);
  const client = cf(c);
  const pattern = relayPatternFor(row.proxy_base);

  let routes: WorkersRoute[];
  try {
    routes = await client.listWorkersRoutes(row.host_zone_id);
  } catch (error) {
    throw toApiError(error);
  }
  const state = routeState({ proxyBase: row.proxy_base, routeId: row.route_id, routes, relayService: service });
  if (state.state === "present") {
    const same: ExternalDomainRouteResponse = { domain: toDto(row, state), changed: false, warnings: [] };
    return c.json(same);
  }

  let route: EnsureRoute;
  try {
    route = await ensureRoute(client, { zoneId: row.host_zone_id, proxyBase: row.proxy_base, service });
  } catch (error) {
    await auditBestEffort(db, { actor: session.username, action: "external_domain.route", subject: row.name, result: "error", detail: error instanceof ApiError ? error.code : "unknown" });
    throw error;
  }
  if (route.kind === "rejected") {
    await auditBestEffort(db, { actor: session.username, action: "external_domain.route", subject: row.name, result: "error", detail: "route_pattern_rejected" });
    const refused: ExternalDomainRouteResponse = { domain: toDto(row, missing(pattern, route.message.trim())), changed: false, warnings: [rejectedWarning(pattern, route.message)] };
    return c.json(refused);
  }
  try {
    await db.prepare("UPDATE domains SET route_id = ?2 WHERE id = ?1").bind(id, route.id).run();
  } catch {
    if (route.kind === "created") await removeRoute(client, row.host_zone_id, route.id).catch(() => undefined);
    throw new ApiError(500, "database_error", "The database rejected the change.", "Try again; check the Worker logs if it persists.");
  }
  await audit(db, { actor: session.username, action: "external_domain.route", subject: row.name, result: "ok", detail: `${route.kind} ${route.id} ${pattern}` });
  const response: ExternalDomainRouteResponse = { domain: toDto({ ...row, route_id: route.id }, present(pattern, route.id)), changed: true, warnings: [] };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// DELETE /api/external-domains/:id
// ---------------------------------------------------------------------------

/**
 * Only without routes. The managed Worker route is deleted first ("already gone" counts as done); if that fails the domain
 * is kept so the delete can be repeated. Only the stored `route_id` is ever deleted, never a route made by hand.
 */
externalDomainRoutes.delete("/:id", async (c) => {
  const id = idParam(c);
  const session = c.get("session");
  const db = c.env.DB;
  const row = await db.prepare(`${SELECT} AND e.id = ?1`).bind(id).first<ExternalRow>();
  if (!row) throw notFound();
  if (row.n > 0) {
    await auditBestEffort(db, { actor: session.username, action: "external_domain.delete", subject: row.name, result: "error", detail: `rejected: domain_has_routes (${row.n})` });
    throw new ApiError(
      409,
      "domain_has_routes",
      `${row.name} still has ${row.n} ${row.n === 1 ? "route" : "routes"}.`,
      "Delete its apps first (Routes screen), then remove the domain.",
      {},
      { routeCount: row.n },
    );
  }
  let routeDeleted = false;
  if (row.route_id !== null && row.host_zone_id !== null) {
    try {
      routeDeleted = await removeRoute(cf(c), row.host_zone_id, row.route_id);
    } catch (error) {
      await auditBestEffort(db, { actor: session.username, action: "external_domain.delete", subject: row.name, result: "error", detail: `route delete failed: ${error instanceof ApiError ? error.code : "unknown"}` });
      if (error instanceof ApiError) {
        throw new ApiError(error.status, error.code, error.message, `${error.hint} The domain was kept; send the delete again to resume.`, error.headers, { ...error.details, stage: "route" });
      }
      throw error;
    }
  }
  // The guard is in the statement too: a route created between the read and this delete keeps the domain.
  const result = await db.prepare("DELETE FROM domains WHERE id = ?1 AND mode = 'external' AND NOT EXISTS (SELECT 1 FROM routes WHERE domain_id = ?1)").bind(id).run();
  if (result.meta.changes !== 1) throw new ApiError(409, "domain_has_routes", `${row.name} got a route while it was being removed.`, "Reload the list and try again.");
  await audit(db, { actor: session.username, action: "external_domain.delete", subject: row.name, result: "ok", detail: `host_zone=${row.host_zone_name ?? row.host_zone_id} route_deleted=${routeDeleted}` });
  const response: ExternalDomainDeleteResponse = { deleted: true, id, name: row.name, routeDeleted };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// host zone setup status (PRD F4): read-only
// ---------------------------------------------------------------------------

/**
 * Four to five Cloudflare reads (custom hostnames, fallback origin, Workers routes, ECH and the placeholder DNS
 * record), all read-only. The host zone setup is never changed here: see setup.ts. Measured by a test.
 */
async function setupFor(c: Context<AppEnv>, host: { name: string }, hostZoneId: string, proxyBase: string, domainId: string | null): Promise<HostZoneSetupResponse> {
  const client = cf(c);
  const relayService = requireRelayService(c);
  let hostnames: string[] = [];
  if (domainId !== null) {
    const { results } = await c.env.DB.prepare("SELECT hostname FROM routes WHERE domain_id = ?1 ORDER BY created_at LIMIT ?2").bind(domainId, MAX_COVERED_HOSTNAMES).all<{ hostname: string }>();
    hostnames = results.map((r) => r.hostname);
  }
  return readHostZoneSetup(client, { hostZoneId, hostZoneName: host.name, proxyBase, hostnames, relayService });
}

/** Before the domain exists: the checklist of the Add external domain form. */
externalDomainRoutes.get("/setup", async (c) => {
  const q = readQuery(c, hostZoneSetupQuerySchema);
  const host = await loadHostZone(c.env.DB, q.hostZoneId);
  return c.json(await setupFor(c, host, q.hostZoneId, q.proxyBase, null));
});

externalDomainRoutes.get("/:id/setup", async (c) => {
  const id = idParam(c);
  const row = await c.env.DB.prepare(`${SELECT} AND e.id = ?1`).bind(id).first<ExternalRow>();
  if (!row || row.host_zone_id === null) throw notFound();
  return c.json(await setupFor(c, { name: row.host_zone_name ?? row.host_zone_id }, row.host_zone_id, row.proxy_base, row.id));
});
