import { CfApiError, type CfClient } from "@convex-relay/cf-client";
import {
  ROUTE_STATUSES,
  buildEnvLines,
  parseDeploymentInput,
  type ApiWarning,
  type DeploymentDto,
  type DeploymentHostnameDto,
  type RouteDto,
  type RouteStatus,
} from "@convex-relay/shared";
import { ApiError } from "../errors.js";
import { echZoneId, isExternal, kindOf, toDto, type RouteRow } from "./model.js";

/*
 * A "deployment" is a `deployment_group`: one or more ALIASES, each a hostname pair (cloud route +
 * optional site route). The pair is recognised by the naming scheme of PRD 3.4 / D1: the site route of
 * `quiz.proxy.rulebox.org` is `quiz-site.proxy.rulebox.org`. Exactly one cloud route carries
 * `is_primary = 1` (migration 0004).
 */

/** At most this many zones get an ECH read per request; the rest report `echOn: null`. */
export const MAX_ECH_ZONES = 10;

export interface Alias {
  cloud: RouteRow;
  site: RouteRow | null;
}

/** `quiz.proxy.rulebox.org` -> `quiz-site.proxy.rulebox.org`; `null` for a name without a dot. */
export function siteHostnameFor(cloudHostname: string): string | null {
  const dot = cloudHostname.indexOf(".");
  return dot < 1 ? null : `${cloudHostname.slice(0, dot)}-site${cloudHostname.slice(dot)}`;
}

/** Primary first, then oldest first (ties by hostname). */
const aliasOrder = (a: RouteRow, b: RouteRow): number =>
  b.is_primary - a.is_primary || a.created_at.localeCompare(b.created_at) || a.hostname.localeCompare(b.hostname);

export function pairRoutes(rows: RouteRow[]): { aliases: Alias[]; unpaired: RouteRow[] } {
  const sites = new Map(rows.filter((r) => kindOf(r) === "site").map((r) => [r.hostname, r]));
  const aliases = rows
    .filter((r) => kindOf(r) === "cloud")
    .sort(aliasOrder)
    .map((cloud): Alias => {
      const key = siteHostnameFor(cloud.hostname);
      const site = key === null ? null : (sites.get(key) ?? null);
      if (site) sites.delete(site.hostname);
      return { cloud, site };
    });
  return { aliases, unpaired: [...sites.values()] };
}

/** The version token of a group (E14): the newest `updated_at` of its routes. */
export const groupVersion = (rows: RouteRow[]): string => rows.reduce((max, r) => (r.updated_at > max ? r.updated_at : max), "");

const STATUS_RANK = ["error", "provisioning", "pending_dns", "pending_cert", "disabled", "active"] as const satisfies readonly RouteStatus[];

/** The status that deserves attention first. */
export function worstStatus(statuses: RouteStatus[]): RouteStatus {
  let worst = STATUS_RANK.length - 1;
  for (const s of statuses) worst = Math.min(worst, STATUS_RANK.indexOf(s));
  return STATUS_RANK[worst] ?? "active";
}

const asStatus = (value: string): RouteStatus => ((ROUTE_STATUSES as readonly string[]).includes(value) ? (value as RouteStatus) : "error");

/**
 * ECH of each distinct zone, read at most once per zone and for at most `MAX_ECH_ZONES` zones (the free
 * plan allows 50 subrequests). There is no stored ECH state, so these are live reads; a failed or skipped
 * read is `null`, never an error. Never called per hostname.
 */
export async function readEchByZone(client: CfClient, zoneIds: Array<string | null>, cap = MAX_ECH_ZONES): Promise<Map<string, boolean | null>> {
  const unique = [...new Set(zoneIds.filter((z): z is string => z !== null))];
  const result = new Map<string, boolean | null>(unique.map((z) => [z, null]));
  await Promise.all(
    unique.slice(0, cap).map(async (zoneId) => {
      try {
        result.set(zoneId, (await client.getEch(zoneId)) === "on");
      } catch (error) {
        if (!(error instanceof CfApiError)) console.error("ech_read_failed");
        result.set(zoneId, null);
      }
    }),
  );
  return result;
}

export function echWarning(domainName: string, zoneId: string | null, hostZone = false): ApiWarning {
  return {
    code: "ech_on",
    message: `ECH is on for ${hostZone ? `the host zone ${domainName}` : domainName}; browsers on ECH-blocking networks cannot connect through this hostname${hostZone ? " (the CNAME at your DNS provider leads to the host zone, so its ECH setting applies)" : ""}.${zoneId === null ? "" : ` Turn it off with POST /api/zones/${zoneId}/ech-off.`}`,
  };
}

export function buildHostnameDto(cloud: RouteDto, site: RouteDto | null, primary: boolean, echOn: boolean | null): DeploymentHostnameDto {
  return {
    hostname: cloud.hostname,
    primary,
    domainId: cloud.domainId,
    domainName: cloud.domainName,
    status: worstStatus([cloud.status, ...(site ? [site.status] : [])]),
    echOn,
    cloud,
    site,
    env: buildEnvLines(cloud.hostname, site?.hostname ?? null),
  };
}

export const toHostnameDto = (alias: Alias, echOn: boolean | null): DeploymentHostnameDto =>
  buildHostnameDto(toDto(alias.cloud), alias.site ? toDto(alias.site) : null, alias.cloud.is_primary === 1, echOn);

export const deploymentNotFound = () =>
  new ApiError(404, "deployment_not_found", "No deployment with this id.", "Reload the deployment list; it may have been deleted.");

export const staleDeployment = () =>
  new ApiError(409, "conflict", "This deployment was changed by someone else.", "Reload the deployment and apply your change again.");

export const hostnameNotFound = (hostname: string, candidates: string[]) =>
  new ApiError(404, "hostname_not_found", `${hostname} is not a hostname of this deployment.`, "Use the cloud hostname of one of the deployment's hostnames.", {}, { candidates });

/** Build the API view of one group. `ech` maps zone id to the ECH read for it (missing = not read). */
export function toDeploymentDto(rows: RouteRow[], ech: Map<string, boolean | null> = new Map()): DeploymentDto {
  const { aliases, unpaired } = pairRoutes(rows);
  const hostnames = aliases.map((a) => toHostnameDto(a, echZoneId(a.cloud) === null ? null : (ech.get(echZoneId(a.cloud)!) ?? null)));
  const lead = aliases.find((a) => a.cloud.is_primary === 1) ?? aliases[0] ?? null;
  const leadSite = lead?.site ?? aliases.find((a) => a.site)?.site ?? unpaired[0] ?? null;
  const names = new Set(rows.map((r) => parseDeploymentInput(r.target_url)));
  const warnings: ApiWarning[] = [];
  const warned = new Set<string>();
  for (const [i, h] of hostnames.entries()) {
    const row = aliases[i]!.cloud;
    if (h.echOn === true && !warned.has(row.domain_id)) {
      warned.add(row.domain_id);
      warnings.push(echWarning(isExternal(row) ? (row.host_zone_name ?? row.domain_name) : row.domain_name, echZoneId(row), isExternal(row)));
    }
  }
  const first = rows[0];
  return {
    group: first?.deployment_group ?? "",
    projectLabel: (lead?.cloud ?? first)?.project_label ?? null,
    deployment: lead ? parseDeploymentInput(lead.cloud.target_url) : null,
    targets: { cloud: lead?.cloud.target_url ?? null, site: leadSite?.target_url ?? null },
    targetsConsistent: names.size <= 1,
    primary: aliases.find((a) => a.cloud.is_primary === 1)?.cloud.hostname ?? null,
    status: worstStatus(rows.map((r) => asStatus(r.status))),
    hostnames,
    unpaired: unpaired.map(toDto),
    createdAt: rows.reduce((min, r) => (r.created_at < min ? r.created_at : min), rows[0]?.created_at ?? ""),
    updatedAt: groupVersion(rows),
    lastSeen: null,
    warnings,
  };
}

/** Rows of many groups, in `ROUTE_SELECT` order, split by `deployment_group`; newest group first. */
export function splitGroups(rows: RouteRow[]): RouteRow[][] {
  const groups = new Map<string, RouteRow[]>();
  for (const row of rows) {
    const list = groups.get(row.deployment_group);
    if (list) list.push(row);
    else groups.set(row.deployment_group, [row]);
  }
  const created = (g: RouteRow[]) => g.reduce((min, r) => (r.created_at < min ? r.created_at : min), g[0]!.created_at);
  return [...groups.values()].sort((a, b) => created(b).localeCompare(created(a)) || a[0]!.deployment_group.localeCompare(b[0]!.deployment_group));
}
