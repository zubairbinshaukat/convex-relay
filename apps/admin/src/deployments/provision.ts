import { CfApiError } from "@convex-relay/cf-client";
import {
  buildHostnamePair,
  convexUrls,
  isValidHostname,
  isValidLabel,
  parseDeploymentInput,
  type ApiWarning,
  type ProbeSide,
  type RouteDto,
  type RouteKind,
} from "@convex-relay/shared";
import type { Context } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf, isConfigured, toApiError } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { probeOrigin } from "../probe.js";
import { kvWriteFailed, putRouteKv } from "./kv.js";
import { dbError, errorLabel } from "./model.js";
import { describeLeftovers, rollbackRoutes, type CreatedRoute } from "./rollback.js";
import { CERTIFICATE_METHOD } from "../external/custom-hostname.js";

/*
 * The create pipeline (PRD 3.4, E1-E7) shared by POST /api/deployments, POST /api/deployments/:id/hostnames
 * (aliases) and the import. One implementation of "insert row -> attach Custom Domain -> KV put -> status",
 * and one rollback (rollback.ts), so every caller leaves nothing behind when it fails.
 */

export interface DomainRow {
  id: string;
  name: string;
  mode: string;
  zone_id: string | null;
  /** Mode B: the Cloudflare zone id of the host zone. */
  host_zone_id: string | null;
  /** Mode B: the name of the host zone (for messages); only set by `loadCreatableDomain`. */
  host_zone_name?: string | null;
  proxy_base: string;
  enabled: number;
}

/**
 * A domain that may host routes: an enabled Cloudflare zone (Mode A) or an enabled external domain (Mode B).
 * `zoneId` is the Cloudflare zone the Cloudflare resource of a route lives in: the zone itself for Mode A, the host
 * zone for Mode B (where the custom hostname is created).
 */
export interface CreatableDomain extends DomainRow {
  zoneId: string;
}

export const isExternalDomain = (domain: Pick<DomainRow, "mode">): boolean => domain.mode === "external";

export interface Planned {
  kind: RouteKind;
  hostname: string;
  target: string;
}

export const dnsRecordExists = (hostname: string, types: string[] | null) =>
  new ApiError(
    409,
    "dns_record_exists",
    `${hostname} already has a DNS record or Custom Domain in Cloudflare${types && types.length > 0 ? ` (${types.join(", ")})` : ""}.`,
    "Delete that record in Cloudflare (DNS > Records) or pick another name. The admin never overwrites an existing record.",
    {},
    { hostname },
  );

export const hostnameTaken = (hostname: string, existingRouteId: string | null): ApiError =>
  new ApiError(
    409,
    "hostname_taken",
    `${hostname} is already used by another route.`,
    existingRouteId === null ? "Pick another name." : `Open the existing route (id ${existingRouteId}) or pick another name.`,
    {},
    { hostname, existingRouteId },
  );

const tooLong = () =>
  new ApiError(400, "hostname_too_long", "The full hostname is longer than 253 characters.", "Use a shorter name or a shorter proxy base.");
export const misconfigured = () =>
  new ApiError(409, "domain_misconfigured", "The domain's proxy base is not a valid hostname.", "Fix the proxy base on the Domains screen.");

/** Map what the Workers Custom Domain API says about an already-used hostname onto E3. */
function attachError(hostname: string, error: unknown): unknown {
  if (error instanceof CfApiError && error.code === "conflict") return dnsRecordExists(hostname, null);
  return toApiError(error);
}

/** Mode B: Cloudflare answers 409 / 1406 when the custom hostname already exists. It is never taken over. */
function customHostnameError(hostname: string, error: unknown): unknown {
  if (error instanceof CfApiError && error.code === "conflict") {
    return new ApiError(
      409,
      "custom_hostname_exists",
      `${hostname} is already a custom hostname in the host zone.`,
      "Delete it in Cloudflare (SSL/TLS > Custom Hostnames) or pick another name. The admin never takes over an existing custom hostname.",
      {},
      { hostname },
    );
  }
  return toApiError(error);
}

/** The create call ended without a usable answer, so the custom hostname may exist without us knowing its id. */
const outcomeUnknown = (error: unknown): boolean =>
  error instanceof CfApiError && (error.code === "cloudflare_unreachable" || error.code === "cloudflare_unavailable" || error.code === "unexpected_response");

export function describeProbe(side: ProbeSide): string {
  const host = new URL(side.url).hostname;
  return `${host} ${side.status !== null ? `answered HTTP ${side.status}` : (side.error ?? "failed")}`;
}

export function requireRelayService(c: Context<AppEnv>): string {
  const service = c.env.RELAY_WORKER_NAME;
  if (!isConfigured(service)) {
    throw new ApiError(503, "server_misconfigured", "RELAY_WORKER_NAME is not configured.", "Set RELAY_WORKER_NAME in apps/admin/wrangler.toml and redeploy.");
  }
  return service;
}

/** The domain must exist, be a Cloudflare zone, be enabled and carry a zone id. */
export async function loadCreatableDomain(db: D1Database, domainId: string): Promise<CreatableDomain> {
  const domain = await db
    .prepare(
      "SELECT id, name, mode, zone_id, host_zone_id, proxy_base, enabled, (SELECT h.name FROM domains h WHERE h.mode = 'cloudflare' AND h.zone_id = domains.host_zone_id LIMIT 1) AS host_zone_name FROM domains WHERE id = ?1",
    )
    .bind(domainId)
    .first<DomainRow>();
  if (!domain) {
    throw new ApiError(404, "domain_not_found", "No domain with this id.", "Enable a zone on the Domains screen first, then pick it here.");
  }
  if (domain.mode !== "cloudflare" && domain.mode !== "external") {
    throw new ApiError(409, "domain_unsupported_mode", "This domain cannot host routes.", "Pick a Cloudflare zone or an external domain.");
  }
  if (domain.enabled !== 1) {
    throw new ApiError(409, "domain_disabled", `${domain.name} is disabled.`, "Enable it on the Domains screen, then try again.");
  }
  const zoneId = domain.mode === "external" ? domain.host_zone_id : domain.zone_id;
  if (zoneId === null) throw misconfigured();
  return { ...domain, zoneId };
}

/** E1, E4, E5: everything that can be checked without touching the database. */
export function planRoutes(input: { name: string; target: string; includeSite: boolean }, base: string): Planned[] {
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

export interface PreflightOptions {
  /** E2: no hostname is already a route. Default true. */
  taken?: boolean;
  /** E16: the zone is still in the account. Default true. */
  zone?: boolean;
  /** E3: no DNS record has the exact name. Default true. */
  dns?: boolean;
  /** E6: the Convex deployment answers. Default true; with `saveAnyway` a failure is only a warning. */
  probe?: boolean;
  saveAnyway?: boolean;
}

/**
 * Everything that can be refused without creating anything, in the order the README documents:
 * duplicates (E2), zone (E16), DNS (E3), then the probe (E6) last so hard errors are fixed first.
 * Returns the warnings the create may carry.
 */
export async function preflightRoutes(
  c: Context<AppEnv>,
  domain: CreatableDomain,
  planned: Planned[],
  options: PreflightOptions = {},
): Promise<ApiWarning[]> {
  const db = c.env.DB;
  const client = cf(c);
  const hostnames = planned.map((p) => p.hostname);

  // E2: all names are checked before anything is created. The UNIQUE index is still the real guard (see the insert).
  if (options.taken !== false) {
    const taken = await db
      .prepare(`SELECT id, hostname FROM routes WHERE hostname IN (${hostnames.map((_, i) => `?${i + 1}`).join(", ")})`)
      .bind(...hostnames)
      .first<{ id: string; hostname: string }>();
    if (taken) throw hostnameTaken(taken.hostname, taken.id);
  }

  // E16: a zone that left the account cannot take routes.
  if (options.zone !== false) {
    try {
      await client.getZone(domain.zoneId);
    } catch (error) {
      if (error instanceof CfApiError && error.code === "not_found") {
        throw new ApiError(
          409,
          "domain_missing",
          isExternalDomain(domain) ? `The host zone of ${domain.name} is no longer in your Cloudflare account.` : `${domain.name} is no longer in your Cloudflare account.`,
          "Add the zone back to Cloudflare or choose another domain.",
        );
      }
      throw toApiError(error);
    }
  }

  const warnings: ApiWarning[] = [];

  // Mode B: the hostname is not in a zone of this account, so there is no record to clash with (Cloudflare refuses
  // a duplicate custom hostname itself, 409). What must exist is the host zone's fallback origin; without it the
  // custom hostname could never validate.
  if (isExternalDomain(domain)) {
    let fallback;
    try {
      fallback = await client.getFallbackOrigin(domain.zoneId);
    } catch (error) {
      throw toApiError(error);
    }
    if (fallback === null) {
      throw new ApiError(
        409,
        "host_zone_not_ready",
        "The host zone has no fallback origin yet, so custom hostnames cannot work.",
        "Finish the one-time host zone setup first: see the checklist on the Domains screen (README, \"External domains\").",
        {},
        { hostZoneId: domain.zoneId },
      );
    }
    if (fallback.status !== "active") {
      warnings.push({
        code: "fallback_origin_not_active",
        message: `The host zone's fallback origin ${fallback.origin} is "${fallback.status}", not active yet${fallback.errors[0] ? ` (${fallback.errors[0]})` : ""}. The route is created, but it cannot validate until it is active.`,
      });
    }
  }

  // E3: an existing record with the exact name means the Custom Domain would clash or take it over.
  if (options.dns !== false && !isExternalDomain(domain)) {
    const existing = await Promise.all(hostnames.map((name) => client.listDnsRecords({ zoneId: domain.zoneId, name }))).catch((error: unknown) => {
      throw toApiError(error);
    });
    for (const [i, records] of existing.entries()) {
      const clash = records.filter((r) => r.name.toLowerCase() === hostnames[i]);
      if (clash.length > 0) throw dnsRecordExists(hostnames[i] as string, clash.map((r) => r.type));
    }
  }

  // E6: probe last, so hard errors are fixed first and the soft warning is the only thing left.
  if (options.probe !== false) {
    const probes = await Promise.all(planned.map((p) => probeOrigin(p.target, c.get("deps").fetch)));
    const failed = probes.filter((p) => !p.ok);
    if (failed.length > 0) {
      const message = `The Convex deployment did not answer: ${failed.map(describeProbe).join("; ")}.`;
      if (!options.saveAnyway) {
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
  }
  return warnings;
}

export interface ProvisionArgs {
  group: string;
  projectLabel: string | null;
  domain: CreatableDomain;
  planned: Planned[];
  /** The cloud route with this hostname becomes the primary of the group; `null` = none of them. */
  primaryHostname: string | null;
  /** Audit action for a failed attempt, e.g. `deployment.create`. */
  action: string;
  /** False when the caller writes one summary entry itself (import). */
  auditFailure?: boolean;
}

/**
 * Insert, attach, KV put and status update for every planned route, in order. If any step fails, this
 * request undoes itself (E7): the failing route and every route it already created are rolled back, newest
 * first. A rollback step that fails keeps the row as `error` and says what is left. Always throws an
 * `ApiError` (with `details.stage`, `details.rolledBack`, `details.leftovers`) on failure.
 */
export async function provisionRoutes(c: Context<AppEnv>, args: ProvisionArgs): Promise<RouteDto[]> {
  const { group, domain, planned } = args;
  const db = c.env.DB;
  const service = requireRelayService(c);
  const client = cf(c);
  const external = isExternalDomain(domain);
  const cfType = external ? "custom_hostname" : "workers_domain";
  const now = new Date().toISOString();
  const created: CreatedRoute[] = [];
  const dtos: RouteDto[] = [];
  let stage = "insert";
  try {
    for (const route of planned) {
      const id = crypto.randomUUID();
      const primary = route.kind === "cloud" && args.primaryHostname === route.hostname ? 1 : 0;
      stage = "insert";
      try {
        // (a) The UNIQUE index on hostname is the race guard: the loser of a concurrent create fails here.
        await db
          .prepare(
            `INSERT INTO routes (id, domain_id, deployment_group, project_label, hostname, kind, target_url, enabled, cf_resource_type, cf_resource_id, status, status_detail, last_checked_at, is_primary, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, '${cfType}', NULL, 'provisioning', NULL, NULL, ?9, ?8, ?8)`,
          )
          .bind(id, domain.id, group, args.projectLabel, route.hostname, route.kind, route.target, now, primary)
          .run();
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          const winner = await db.prepare("SELECT id FROM routes WHERE hostname = ?1").bind(route.hostname).first<{ id: string }>();
          throw hostnameTaken(route.hostname, winner?.id ?? null);
        }
        throw dbError();
      }
      const state: CreatedRoute = {
        id,
        hostname: route.hostname,
        cfResourceId: null,
        kvAttempted: false,
        ...(external ? { external: { zoneId: domain.zoneId, lookupOrphan: false } } : {}),
      };
      created.push(state);

      // (b) Mode A: attach the Workers Custom Domain; Cloudflare creates the DNS record and the certificate.
      //     Mode B: create the custom hostname in the host zone; the owner adds the CNAME at their DNS provider.
      stage = external ? "create_custom_hostname" : "attach_domain";
      let attached: { id: string };
      try {
        attached = external
          ? await client.createCustomHostname({ zoneId: domain.zoneId, hostname: route.hostname, method: CERTIFICATE_METHOD })
          : await client.putWorkersDomain({ hostname: route.hostname, service, zoneId: domain.zoneId });
      } catch (error) {
        if (state.external && outcomeUnknown(error)) state.external.lookupOrphan = true;
        throw external ? customHostnameError(route.hostname, error) : attachError(route.hostname, error);
      }
      state.cfResourceId = attached.id;
      stage = "store_domain_id";
      try {
        await db.prepare(`UPDATE routes SET cf_resource_type = '${cfType}', cf_resource_id = ?2 WHERE id = ?1`).bind(id, attached.id).run();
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
      //     Mode B waits for the DNS records of the owner first (E9), so it starts as pending_dns.
      const startStatus = external ? "pending_dns" : "pending_cert";
      stage = "set_status";
      try {
        await db.prepare(`UPDATE routes SET status = '${startStatus}' WHERE id = ?1`).bind(id).run();
      } catch {
        throw dbError();
      }
      dtos.push({
        id,
        hostname: route.hostname,
        kind: route.kind,
        target: route.target,
        enabled: true,
        status: startStatus,
        statusDetail: null,
        lastCheckedAt: null,
        projectLabel: args.projectLabel,
        deploymentGroup: group,
        domainId: domain.id,
        domainName: domain.name,
        cfResourceType: cfType,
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
    if (args.auditFailure !== false) {
      await auditBestEffort(db, {
        actor: c.get("session").username,
        action: args.action,
        subject: planned[0]?.hostname ?? null,
        result: "error",
        detail: `failed at ${stage}: ${errorLabel(base)}; rollback ${report.complete ? "complete" : `incomplete: ${describeLeftovers(report)}`}`,
      });
    }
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
  return dtos;
}
