import {
  externalDomainCreateRequestSchema,
  externalDomainIdSchema,
  hostZoneSetupQuerySchema,
  resolveExternalDomain,
  type ExternalDomainCreateResponse,
  type ExternalDomainDeleteResponse,
  type ExternalDomainDto,
  type ExternalDomainListResponse,
  type HostZoneSetupResponse,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { audit, auditBestEffort } from "../audit.js";
import { cf } from "../cloudflare.js";
import { requireRelayService } from "../deployments/provision.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson, readQuery, validate } from "../http.js";
import { readHostZoneSetup } from "./setup.js";

export const externalDomainRoutes = new Hono<AppEnv>();

/** The most routes of one external domain whose hostnames the setup check looks at (keeps it to a handful of reads). */
const MAX_COVERED_HOSTNAMES = 20;

interface ExternalRow {
  id: string;
  name: string;
  host_zone_id: string | null;
  proxy_base: string;
  created_at: string;
  updated_at: string;
  host_zone_name: string | null;
  n: number;
}

const SELECT = `SELECT e.id, e.name, e.host_zone_id, e.proxy_base, e.created_at, e.updated_at,
  (SELECT h.name FROM domains h WHERE h.mode = 'cloudflare' AND h.zone_id = e.host_zone_id LIMIT 1) AS host_zone_name,
  (SELECT COUNT(*) FROM routes r WHERE r.domain_id = e.id) AS n
  FROM domains e WHERE e.mode = 'external'`;

const toDto = (row: ExternalRow): ExternalDomainDto => ({
  id: row.id,
  name: row.name,
  proxyBase: row.proxy_base,
  hostZoneId: row.host_zone_id ?? "",
  hostZoneName: row.host_zone_name,
  routeCount: row.n,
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

// ---------------------------------------------------------------------------
// GET /api/external-domains
// ---------------------------------------------------------------------------

/** Stored data only: no Cloudflare call, so the list also works before Cloudflare is configured. */
externalDomainRoutes.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(`${SELECT} ORDER BY e.name`).all<ExternalRow>();
  const body: ExternalDomainListResponse = { domains: results.map(toDto) };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// POST /api/external-domains
// ---------------------------------------------------------------------------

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

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `INSERT INTO domains (id, name, mode, zone_id, host_zone_id, proxy_base, enabled, created_at, updated_at)
       VALUES (?1, ?2, 'external', NULL, ?3, ?4, 1, ?5, ?5) ON CONFLICT DO NOTHING`,
    )
    .bind(id, resolved.name, body.hostZoneId, resolved.proxyBase, now)
    .run();
  if (result.meta.changes !== 1) {
    return reject(new ApiError(409, "domain_name_taken", `${resolved.name} is already registered as a domain.`, "Remove the other entry first, or use another name."));
  }
  await audit(db, { actor: session.username, action: "external_domain.create", subject: resolved.name, result: "ok", detail: `host_zone=${host.name} proxy_base=${resolved.proxyBase}` });
  const row = await db.prepare(`${SELECT} AND e.id = ?1`).bind(id).first<ExternalRow>();
  const response: ExternalDomainCreateResponse = { domain: toDto(row!) };
  return c.json(response, 201);
});

// ---------------------------------------------------------------------------
// DELETE /api/external-domains/:id
// ---------------------------------------------------------------------------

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
  // The guard is in the statement too: a route created between the read and this delete keeps the domain.
  const result = await db.prepare("DELETE FROM domains WHERE id = ?1 AND mode = 'external' AND NOT EXISTS (SELECT 1 FROM routes WHERE domain_id = ?1)").bind(id).run();
  if (result.meta.changes !== 1) throw new ApiError(409, "domain_has_routes", `${row.name} got a route while it was being removed.`, "Reload the list and try again.");
  await audit(db, { actor: session.username, action: "external_domain.delete", subject: row.name, result: "ok", detail: `host_zone=${row.host_zone_name ?? row.host_zone_id}` });
  const response: ExternalDomainDeleteResponse = { deleted: true, id, name: row.name };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// host zone setup status (PRD F4): read-only
// ---------------------------------------------------------------------------

/**
 * Four to five Cloudflare reads (custom hostnames, fallback origin, Workers routes, ECH and the placeholder DNS
 * record), all read-only. Nothing is ever changed here: see setup.ts. Measured by a test.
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
