import { CfApiError } from "@convex-relay/cf-client";
import {
  PROPAGATION_NOTE,
  buildHostnamePair,
  convexUrls,
  deploymentCreateRequestSchema,
  isValidHostname,
  isValidLabel,
  parseDeploymentInput,
  type ApiWarning,
  type DeploymentCreateResponse,
  type ProbeSide,
  type RouteDto,
  type RouteKind,
} from "@convex-relay/shared";
import { Hono } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf, isConfigured, toApiError } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson } from "../http.js";
import { probeOrigin } from "../probe.js";
import { putRouteKv, kvWriteFailed } from "./kv.js";
import { dbError, errorLabel } from "./model.js";
import { describeLeftovers, rollbackRoutes, type CreatedRoute } from "./rollback.js";

export const deploymentRoutes = new Hono<AppEnv>();

interface DomainRow {
  id: string;
  name: string;
  mode: string;
  zone_id: string | null;
  proxy_base: string;
  enabled: number;
}

interface Planned {
  kind: RouteKind;
  hostname: string;
  target: string;
}

/** Map what the Workers Custom Domain API says about an already-used hostname onto E3. */
function attachError(hostname: string, error: unknown): unknown {
  if (error instanceof CfApiError && error.code === "conflict") return dnsRecordExists(hostname, null);
  return toApiError(error);
}

const dnsRecordExists = (hostname: string, types: string[] | null) =>
  new ApiError(
    409,
    "dns_record_exists",
    `${hostname} already has a DNS record or Custom Domain in Cloudflare${types && types.length > 0 ? ` (${types.join(", ")})` : ""}.`,
    "Delete that record in Cloudflare (DNS > Records) or pick another name. The admin never overwrites an existing record.",
    {},
    { hostname },
  );

/** E1, E4, E5: everything that can be checked without touching the database. */
function planRoutes(input: { name: string; target: string; includeSite: boolean }, base: string): Planned[] {
  const deployment = parseDeploymentInput(input.target);
  if (deployment === null) {
    throw new ApiError(
      400,
      "invalid_target",
      "Target is not a Convex deployment.",
      "Paste a deployment name such as gallant-civet-568, or an https://<name>.convex.cloud or https://<name>.convex.site URL.",
    );
  }
  if (!isValidLabel(input.name)) {
    throw new ApiError(
      400,
      "invalid_name",
      "Name is not a valid subdomain label.",
      "Use 1-63 lowercase letters, digits or hyphens, with no leading or trailing hyphen.",
    );
  }
  const urls = convexUrls(deployment);
  let cloud: string;
  let site: string | null = null;
  if (input.includeSite) {
    const pair = buildHostnamePair(input.name, base);
    if (!pair.ok) {
      if (pair.reason === "invalid_label") {
        throw new ApiError(400, "invalid_name", "Name is too long once \"-site\" is added.", "Use at most 57 characters, or turn off the .site route.");
      }
      if (pair.reason === "too_long") throw tooLong();
      throw misconfigured();
    }
    cloud = pair.cloud;
    site = pair.site;
  } else {
    if (!isValidHostname(base)) throw misconfigured();
    cloud = `${input.name}.${base}`;
    if (!isValidHostname(cloud)) throw tooLong();
  }
  const planned: Planned[] = [{ kind: "cloud", hostname: cloud, target: urls.cloud }];
  if (site !== null) planned.push({ kind: "site", hostname: site, target: urls.site });
  return planned;
}

const tooLong = () =>
  new ApiError(400, "hostname_too_long", "The full hostname is longer than 253 characters.", "Use a shorter name or a shorter proxy base.");
const misconfigured = () =>
  new ApiError(409, "domain_misconfigured", "The domain's proxy base is not a valid hostname.", "Fix the proxy base on the Domains screen.");

/**
 * POST /api/deployments (PRD 3.4, F2, E1-E7, E11).
 *
 * Subrequest budget (free plan: 50 per request, counting D1, KV and fetch alike to be safe): 19 for a
 * pair on the happy path (D1: session, domain, duplicate check, 3 writes per route, audit = 10;
 * Cloudflare: zone, 2 DNS reads, 2 attaches = 5; probes 2; KV puts 2) and at most about 26 when the
 * second route fails and everything is rolled back (3 more calls per route plus the audit row).
 */
deploymentRoutes.post("/", async (c) => {
  const body = await readJson(c, deploymentCreateRequestSchema);
  const session = c.get("session");
  const db = c.env.DB;
  const service = c.env.RELAY_WORKER_NAME;
  if (!isConfigured(service)) {
    throw new ApiError(503, "server_misconfigured", "RELAY_WORKER_NAME is not configured.", "Set RELAY_WORKER_NAME in apps/admin/wrangler.toml and redeploy.");
  }
  const client = cf(c);

  // Everything that can be refused without creating anything. Rejections are audited too.
  const preflight = async () => {
    // The domain decides the proxy base, so it is loaded before the names are validated (E1, E4, E5).
    const domain = await db
      .prepare("SELECT id, name, mode, zone_id, proxy_base, enabled FROM domains WHERE id = ?1")
      .bind(body.domainId)
      .first<DomainRow>();
    if (!domain) {
      throw new ApiError(404, "domain_not_found", "No domain with this id.", "Enable a zone on the Domains screen first, then pick it here.");
    }
    if (domain.mode !== "cloudflare") {
      throw new ApiError(409, "domain_unsupported_mode", "Only Cloudflare zones can host routes for now.", "Pick a domain that is a Cloudflare zone; external domains come later.");
    }
    if (domain.enabled !== 1) {
      throw new ApiError(409, "domain_disabled", `${domain.name} is disabled.`, "Enable it on the Domains screen, then try again.");
    }
    const zoneId = domain.zone_id;
    if (zoneId === null) throw misconfigured();
    const planned = planRoutes(body, domain.proxy_base);
    const hostnames = planned.map((p) => p.hostname);

    // E2: both names are checked before anything is created. The UNIQUE index is still the real guard (see the insert).
    const taken = await db
      .prepare(`SELECT id, hostname FROM routes WHERE hostname IN (${hostnames.map((_, i) => `?${i + 1}`).join(", ")})`)
      .bind(...hostnames)
      .first<{ id: string; hostname: string }>();
    if (taken) throw hostnameTaken(taken.hostname, taken.id);

    // E16: a zone that left the account cannot take routes.
    try {
      await client.getZone(zoneId);
    } catch (error) {
      if (error instanceof CfApiError && error.code === "not_found") {
        throw new ApiError(409, "domain_missing", `${domain.name} is no longer in your Cloudflare account.`, "Add the zone back to Cloudflare or choose another domain.");
      }
      throw toApiError(error);
    }

    // E3: an existing record with the exact name means the Custom Domain would clash or take it over.
    const existing = await Promise.all(hostnames.map((name) => client.listDnsRecords({ zoneId, name }))).catch((error: unknown) => {
      throw toApiError(error);
    });
    for (const [i, records] of existing.entries()) {
      const clash = records.filter((r) => r.name.toLowerCase() === hostnames[i]);
      if (clash.length > 0) throw dnsRecordExists(hostnames[i] as string, clash.map((r) => r.type));
    }

    // E6: probe last, so hard errors are fixed first and the soft warning is the only thing left.
    const warnings: ApiWarning[] = [];
    const probes = await Promise.all(
      planned.map((p) => probeOrigin(p.target, c.get("deps").fetch)),
    );
    const failed = probes.filter((p) => !p.ok);
    if (failed.length > 0) {
      const message = `The Convex deployment did not answer: ${failed.map(describeProbe).join("; ")}.`;
      if (!body.saveAnyway) {
        throw new ApiError(
          422,
          "target_unreachable",
          message,
          "Check the deployment name, or resend with saveAnyway: true to create the route anyway.",
          {},
          { probes: planned.map((p, i) => ({ kind: p.kind, ...(probes[i] as ProbeSide) })) },
        );
      }
      warnings.push({ code: "target_unreachable", message: `${message} The route was created anyway.` });
    }
    return { domain, zoneId, planned, hostnames, warnings };
  };

  let checked: Awaited<ReturnType<typeof preflight>>;
  try {
    checked = await preflight();
  } catch (error) {
    if (error instanceof ApiError) {
      await auditBestEffort(db, {
        actor: session.username,
        action: "deployment.create",
        subject: `${body.name} on ${body.domainId}`,
        result: "error",
        detail: `rejected: ${error.code}`,
      });
    }
    throw error;
  }
  const { domain, zoneId, planned, hostnames, warnings } = checked;

  // ---- create ----
  const group = crypto.randomUUID();
  const now = new Date().toISOString();
  const created: CreatedRoute[] = [];
  const dtos: RouteDto[] = [];
  let stage = "insert";
  try {
    for (const route of planned) {
      const id = crypto.randomUUID();
      stage = "insert";
      try {
        // (a) The UNIQUE index on hostname is the race guard: the loser of a concurrent create fails here.
        await db
          .prepare(
            `INSERT INTO routes (id, domain_id, deployment_group, project_label, hostname, kind, target_url, enabled, cf_resource_type, cf_resource_id, status, status_detail, last_checked_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, 'workers_domain', NULL, 'provisioning', NULL, NULL, ?8, ?8)`,
          )
          .bind(id, domain.id, group, body.projectLabel ?? null, route.hostname, route.kind, route.target, now)
          .run();
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          const winner = await db.prepare("SELECT id FROM routes WHERE hostname = ?1").bind(route.hostname).first<{ id: string }>();
          throw hostnameTaken(route.hostname, winner?.id ?? null);
        }
        throw dbError();
      }
      const state: CreatedRoute = { id, hostname: route.hostname, cfResourceId: null, kvAttempted: false };
      created.push(state);

      // (b) Attach the Workers Custom Domain; Cloudflare creates the DNS record and the certificate.
      stage = "attach_domain";
      let attached;
      try {
        attached = await client.putWorkersDomain({ hostname: route.hostname, service, zoneId });
      } catch (error) {
        throw attachError(route.hostname, error);
      }
      state.cfResourceId = attached.id;
      stage = "store_domain_id";
      try {
        await db.prepare("UPDATE routes SET cf_resource_type = 'workers_domain', cf_resource_id = ?2 WHERE id = ?1").bind(id, attached.id).run();
      } catch {
        throw dbError();
      }

      // (c) KV: the relay starts serving this hostname.
      stage = "kv_put";
      state.kvAttempted = true;
      try {
        await putRouteKv(c.env.RELAY_ROUTES, route.hostname, route.target);
      } catch {
        throw kvWriteFailed("Nothing was kept; try again.");
      }

      // (d) Mode A certificates are issued after the attach; the check endpoint promotes the route to active.
      stage = "set_status";
      try {
        await db.prepare("UPDATE routes SET status = 'pending_cert' WHERE id = ?1").bind(id).run();
      } catch {
        throw dbError();
      }
      dtos.push({
        id,
        hostname: route.hostname,
        kind: route.kind,
        target: route.target,
        enabled: true,
        status: "pending_cert",
        statusDetail: null,
        lastCheckedAt: null,
        projectLabel: body.projectLabel ?? null,
        deploymentGroup: group,
        domainId: domain.id,
        domainName: domain.name,
        cfResourceType: "workers_domain",
        cfResourceId: attached.id,
        createdAt: now,
        updatedAt: now,
      });
    }
  } catch (error) {
    // E7: undo this route and every route this request already created.
    const report = await rollbackRoutes({ db, kv: c.env.RELAY_ROUTES, client }, [...created].reverse());
    const base =
      error instanceof ApiError
        ? error
        : new ApiError(500, "internal_error", "Something went wrong.", "Try again; check the Worker logs if it persists.");
    await auditBestEffort(db, {
      actor: session.username,
      action: "deployment.create",
      subject: hostnames[0] ?? null,
      result: "error",
      detail: `failed at ${stage}: ${errorLabel(base)}; rollback ${report.complete ? "complete" : `incomplete: ${describeLeftovers(report)}`}`,
    });
    throw new ApiError(
      base.status,
      base.code,
      base.message,
      report.complete
        ? `${base.hint} Everything this request created was rolled back.`
        : `${base.hint} Rollback incomplete: ${describeLeftovers(report)}. Those routes are kept with status error; send DELETE /api/routes/<id> to finish the cleanup.`,
      base.headers,
      { ...base.details, stage, rolledBack: report.complete, leftovers: report.leftovers },
    );
  }

  await auditBestEffort(db, {
    actor: session.username,
    action: "deployment.create",
    subject: hostnames[0] ?? null,
    result: "ok",
    detail: `group=${group} hostnames=${hostnames.join(",")} target=${planned[0]?.target}`,
  });
  const response: DeploymentCreateResponse = { group, routes: dtos, warnings, note: PROPAGATION_NOTE };
  return c.json(response, 201);
});

function hostnameTaken(hostname: string, existingRouteId: string | null): ApiError {
  return new ApiError(
    409,
    "hostname_taken",
    `${hostname} is already used by another route.`,
    existingRouteId === null ? "Pick another name." : `Open the existing route (id ${existingRouteId}) or pick another name.`,
    {},
    { hostname, existingRouteId },
  );
}

function describeProbe(side: ProbeSide): string {
  const host = new URL(side.url).hostname;
  return `${host} ${side.status !== null ? `answered HTTP ${side.status}` : (side.error ?? "failed")}`;
}
