import { CfApiError } from "@convex-relay/cf-client";
import {
  EXPORT_VERSION,
  IMPORT_MAX_BYTES,
  MAX_ALIASES_PER_DEPLOYMENT,
  PROPAGATION_NOTE,
  importDocumentSchema,
  importQuerySchema,
  isHostnameWithinZone,
  isValidHostname,
  type ApiWarning,
  type ExportDocument,
  type ImportApplyResponse,
  type ImportDocument,
  type ImportDryRunResponse,
  type ImportItem,
  type ImportPlan,
  type ImportRemaining,
  type ImportResult,
  type ImportResultStatus,
  type RouteKind,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { auditBestEffort } from "./audit.js";
import { cf } from "./cloudflare.js";
import { dnsRecordExists, provisionRoutes, requireRelayService, type CreatableDomain, type DomainRow, type Planned } from "./deployments/provision.js";
import { pairRoutes, splitGroups } from "./deployments/group-model.js";
import { kindOf, ROUTE_SELECT, type RouteRow } from "./deployments/model.js";
import { switchPrimary } from "./deployments/primary.js";
import { patchRoute, resolveRouteTarget } from "./deployments/routes.js";
import type { AppEnv } from "./env.js";
import { ApiError } from "./errors.js";
import { readJson, readQuery } from "./http.js";

export const transferRoutes = new Hono<AppEnv>();

/** Routes read for one export or import plan. A free-plan install has a handful. */
const MAX_ROWS = 2000;

// ---------------------------------------------------------------------------
// GET /api/export
// ---------------------------------------------------------------------------

/**
 * Everything the panel configures, without secrets or Cloudflare ids: domains (name, mode, proxy base,
 * enabled) and deployments. A deployment lists its hostnames cloud route first, then that alias's site
 * route (the order the import processes them in). `group` is kept so an import can tell "same deployment"
 * from "another deployment that uses the hostname" (E17). Routes still `provisioning` are left out. The
 * import accepts at most `IMPORT_MAX_HOSTNAMES` hostnames per document.
 */
transferRoutes.get("/export", async (c) => {
  const db = c.env.DB;
  const [domainResult, routeResult] = await Promise.all([
    db.prepare("SELECT name, mode, proxy_base, enabled FROM domains ORDER BY name").all<{ name: string; mode: string; proxy_base: string; enabled: number }>(),
    db.prepare(`${ROUTE_SELECT} WHERE r.status <> 'provisioning' ORDER BY r.created_at, r.hostname LIMIT ${MAX_ROWS}`).all<RouteRow>(),
  ]);
  const doc: ExportDocument = {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    domains: domainResult.results.map((d) => ({ name: d.name, mode: d.mode, proxyBase: d.proxy_base, enabled: d.enabled === 1 })),
    deployments: splitGroups(routeResult.results)
      .reverse()
      .map((rows) => {
        const { aliases, unpaired } = pairRoutes(rows);
        const flat = [...aliases.flatMap((a) => (a.site ? [a.cloud, a.site] : [a.cloud])), ...unpaired];
        return {
          group: rows[0]!.deployment_group,
          projectLabel: (aliases[0]?.cloud ?? rows[0]!).project_label,
          primary: aliases.find((a) => a.cloud.is_primary === 1)?.cloud.hostname ?? null,
          hostnames: flat.map((r) => ({ hostname: r.hostname, domain: r.domain_name, kind: kindOf(r), target: r.target_url, enabled: r.enabled === 1 })),
        };
      }),
  };
  await auditBestEffort(db, {
    actor: c.get("session").username,
    action: "transfer.export",
    subject: null,
    result: "ok",
    detail: `domains=${doc.domains.length} deployments=${doc.deployments.length} hostnames=${doc.deployments.reduce((n, d) => n + d.hostnames.length, 0)}`,
  });
  return c.json(doc, 200, { "content-disposition": 'attachment; filename="convex-relay-export.json"' });
});

// ---------------------------------------------------------------------------
// POST /api/import
// ---------------------------------------------------------------------------

/*
 * Budget. A free-plan Worker may make 50 subrequests per request (D1, KV and fetch all counted). Creating one
 * alias pair through the normal pipeline costs 19 in POST /api/deployments/:id/hostnames (11 D1, 6 Cloudflare,
 * 2 KV, measured), of which 3 are per-request fixed costs (session, group read, audit). The import has no
 * probe and writes one summary audit row per call, and the DNS and zone checks are made once, so an apply call
 * that creates two pairs measures 31 in total, and 31 when both pairs fail and are rolled back (4 of those
 * are per-request: session, the two plan reads and the audit row).
 *
 * The call works through at most `IMPORT_UNIT_BUDGET` estimated units, deliberately pessimistic (a created
 * route is counted as 9, an edited route as 5, a zone read, and a primary move as 1): that is two alias pairs per call
 * (4 routes), a margin of about 20 subrequests for Cloudflare retries (the client retries 429s up to 3 times).
 * The estimate is made before the Cloudflare checks, so a create that the checks then turn into a conflict still
 * reserves its share of that call. Anything beyond the budget is reported in `remaining` and continues with
 * `cursor=nextCursor`. A dry run has no writes; it is limited by `IMPORT_DNS_CHECK_CAP` read-only DNS checks.
 */
const COST_CREATE_ROUTE = 9;
const COST_UPDATE_ROUTE = 5;
const COST_PRIMARY = 1;
const COST_ZONE_READ = 1;
export const IMPORT_UNIT_BUDGET = 40;
/** Read-only DNS checks (one subrequest each) a dry run makes per request. */
export const IMPORT_DNS_CHECK_CAP = 30;

interface Host {
  hostname: string;
  domain: string;
  kind: RouteKind;
  target: string;
  enabled: boolean;
}
type DocDeployment = ImportDocument["deployments"][number];

interface Entry {
  index: number;
  unit: number;
  deployment: DocDeployment;
  host: Host;
}

interface PlanEntry extends Entry {
  item: ImportItem;
  domain: CreatableDomain | null;
  /** Canonical origin for `host.target`, `null` when it is not valid. */
  target: string | null;
  existing: RouteRow | null;
}

/**
 * Put every deployment's hostnames in processing order: a cloud route immediately followed by its site route
 * (the naming scheme of D1), then lone site routes. A unit is such a pair (or a lone route); the cursor of a
 * batched import always points at a unit boundary.
 */
function normalise(doc: ImportDocument): Entry[] {
  const entries: Entry[] = [];
  let unit = 0;
  for (const deployment of doc.deployments) {
    const sites = new Map(deployment.hostnames.filter((h) => h.kind === "site").map((h) => [h.hostname, h]));
    const push = (...hosts: Host[]) => {
      for (const host of hosts) entries.push({ index: entries.length, unit, deployment, host });
      unit += 1;
    };
    for (const host of deployment.hostnames.filter((h) => h.kind === "cloud")) {
      const dot = host.hostname.indexOf(".");
      const partnerName = dot < 1 ? null : `${host.hostname.slice(0, dot)}-site${host.hostname.slice(dot)}`;
      const partner = partnerName === null ? undefined : sites.get(partnerName);
      if (partner) sites.delete(partner.hostname);
      push(host, ...(partner ? [partner] : []));
    }
    for (const site of sites.values()) push(site);
  }
  return entries;
}

const conflict = (item: ImportItem, code: string, message: string): void => {
  item.action = "conflict";
  item.code = code;
  item.message = message;
  item.changes = [];
};

function toCreatable(domain: DomainRow): CreatableDomain | null {
  const zoneId = domain.mode === "external" ? domain.host_zone_id : domain.zone_id;
  return zoneId === null ? null : { ...domain, zoneId };
}

interface PlanContext {
  domains: Map<string, DomainRow>;
  routes: Map<string, RouteRow>;
  groups: Map<string, RouteRow[]>;
}

/** Classify every item without touching Cloudflare (E17). The Cloudflare checks come later and may add conflicts. */
function classify(entries: Entry[], ctx: PlanContext, warnings: ApiWarning[]): PlanEntry[] {
  const seen = new Set<string>();
  const aliasCount = new Map<string, number>();
  for (const [group, rows] of ctx.groups) aliasCount.set(group, rows.filter((r) => kindOf(r) === "cloud").length);
  const planned = entries.map((entry): PlanEntry => {
    const { host, deployment } = entry;
    const item: ImportItem = {
      index: entry.index,
      hostname: host.hostname,
      kind: host.kind,
      domain: host.domain,
      group: deployment.group,
      action: "unchanged",
      code: null,
      message: null,
      changes: [],
      dnsChecked: false,
    };
    const plan: PlanEntry = { ...entry, item, domain: null, target: null, existing: null };

    if (seen.has(host.hostname)) {
      conflict(item, "duplicate_in_document", `${host.hostname} appears more than once in the document.`);
      return plan;
    }
    seen.add(host.hostname);
    if (!isValidHostname(host.hostname)) {
      conflict(item, "invalid_hostname", `${host.hostname} is not a valid hostname.`);
      return plan;
    }
    const domain = ctx.domains.get(host.domain);
    if (!domain) {
      conflict(item, "domain_missing", `Domain ${host.domain} is not set up in this panel. Enable the zone on the Domains screen first.`);
      return plan;
    }
    if (domain.mode !== "cloudflare" && domain.mode !== "external") {
      conflict(item, "domain_unsupported_mode", `${domain.name} cannot host routes.`);
      return plan;
    }
    if (domain.enabled !== 1) {
      conflict(item, "domain_disabled", `${domain.name} is disabled. Enable it on the Domains screen first.`);
      return plan;
    }
    const creatable = toCreatable(domain);
    if (!creatable) {
      conflict(item, "domain_misconfigured", `${domain.name} has no Cloudflare zone id${domain.mode === "external" ? " (host zone)" : ""}.`);
      return plan;
    }
    plan.domain = creatable;
    if (!isHostnameWithinZone(host.hostname, domain.name)) {
      conflict(item, "hostname_outside_domain", `${host.hostname} is not inside ${domain.name}.`);
      return plan;
    }
    try {
      plan.target = resolveRouteTarget(host.target, host.kind);
    } catch (error) {
      if (error instanceof ApiError) conflict(item, error.code, error.message);
      else throw error;
      return plan;
    }

    const existing = ctx.routes.get(host.hostname) ?? null;
    plan.existing = existing;
    if (existing) {
      if (existing.deployment_group !== deployment.group) {
        conflict(item, "hostname_taken", `${host.hostname} is already used by another deployment (route ${existing.id}).`);
        return plan;
      }
      if (kindOf(existing) !== host.kind) {
        conflict(item, "kind_mismatch", `${host.hostname} exists as a ${kindOf(existing)} route, not a ${host.kind} route.`);
        return plan;
      }
      if (existing.domain_name !== domain.name) {
        conflict(item, "domain_mismatch", `${host.hostname} exists on ${existing.domain_name}, not on ${domain.name}.`);
        return plan;
      }
      const changes: string[] = [];
      if (existing.target_url !== plan.target) changes.push("target");
      if ((existing.enabled === 1) !== host.enabled) changes.push("enabled");
      if (existing.project_label !== deployment.projectLabel) changes.push("projectLabel");
      if (host.kind === "cloud" && deployment.primary === host.hostname && existing.is_primary !== 1) changes.push("primary");
      if (changes.length > 0 && existing.status === "provisioning") {
        conflict(item, "route_busy", `${host.hostname} is still being created.`);
        return plan;
      }
      item.action = changes.length > 0 ? "update" : "unchanged";
      item.changes = changes;
      return plan;
    }

    if (host.kind === "cloud") {
      const count = (aliasCount.get(deployment.group) ?? 0) + 1;
      if (count > MAX_ALIASES_PER_DEPLOYMENT) {
        conflict(item, "too_many_hostnames", `A deployment can have at most ${MAX_ALIASES_PER_DEPLOYMENT} hostnames.`);
        return plan;
      }
      aliasCount.set(deployment.group, count);
    }
    item.action = "create";
    return plan;
  });

  applyPairRule(planned);
  for (const d of new Set(entries.map((e) => e.deployment))) {
    if (d.primary !== null && !d.hostnames.some((h) => h.kind === "cloud" && h.hostname === d.primary)) {
      warnings.push({ code: "unknown_primary", message: `Deployment ${d.group}: primary ${d.primary} is not one of its cloud hostnames; it is ignored.` });
    }
  }
  return planned;
}

/** A site route whose own cloud route is a conflict is not created alone. Run again after the Cloudflare checks. */
function applyPairRule(planned: PlanEntry[]): void {
  const byUnit = new Map<number, PlanEntry[]>();
  for (const p of planned) byUnit.set(p.unit, [...(byUnit.get(p.unit) ?? []), p]);
  for (const members of byUnit.values()) {
    const cloud = members.find((m) => m.host.kind === "cloud");
    if (cloud && cloud.item.action === "conflict" && cloud.existing === null) {
      for (const m of members) {
        if (m.host.kind === "site" && m.item.action === "create") conflict(m.item, "paired_route_conflict", `Its cloud route ${cloud.host.hostname} is a conflict (${cloud.item.code}).`);
      }
    }
  }
}
/**
 * The read-only Cloudflare checks for items that would be created: the zone still exists (E16) once per
 * zone, and no DNS record has the hostname (E3) once per hostname. A Cloudflare failure other than "zone
 * not found" leaves the item unchecked (`dnsChecked: false`) and adds a warning; the create pipeline still
 * refuses a clash later, so nothing unsafe depends on this check.
 */
async function checkCloudflare(c: Context<AppEnv>, creates: PlanEntry[], warnings: ApiWarning[]): Promise<void> {
  if (creates.length === 0) return;
  const client = cf(c);
  const zones = new Map<string, "ok" | "missing" | "unknown">();
  for (const p of creates) {
    const zoneId = p.domain!.zoneId;
    if (zones.has(zoneId)) continue;
    try {
      await client.getZone(zoneId);
      zones.set(zoneId, "ok");
    } catch (error) {
      const gone = error instanceof CfApiError && error.code === "not_found";
      zones.set(zoneId, gone ? "missing" : "unknown");
      if (!gone) warnings.push({ code: "cloudflare_check_failed", message: `Could not read zone ${p.domain!.name} from Cloudflare (${error instanceof CfApiError ? error.code : "unknown"}); DNS was not checked for it.` });
    }
  }
  for (const p of creates) {
    const state = zones.get(p.domain!.zoneId);
    if (state === "missing") {
      conflict(p.item, "domain_missing", `${p.domain!.name} is no longer in your Cloudflare account.`);
      continue;
    }
    if (state !== "ok") continue;
    // Mode B: the hostname is not in a zone of this account, so there is no DNS record to clash with; Cloudflare
    // refuses a duplicate custom hostname when the create runs.
    if (p.domain!.mode === "external") continue;
    try {
      const records = await client.listDnsRecords({ zoneId: p.domain!.zoneId, name: p.host.hostname });
      const clash = records.filter((r) => r.name.toLowerCase() === p.host.hostname);
      p.item.dnsChecked = true;
      if (clash.length > 0) conflict(p.item, "dns_record_exists", dnsRecordExists(p.host.hostname, clash.map((r) => r.type)).message);
    } catch (error) {
      warnings.push({ code: "cloudflare_check_failed", message: `Could not read DNS records for ${p.host.hostname} (${error instanceof CfApiError ? error.code : "unknown"}); it was not checked.` });
    }
  }
}

const toPlan = (planned: PlanEntry[]): ImportPlan => {
  const pick = (action: ImportItem["action"]) => planned.filter((p) => p.item.action === action).map((p) => p.item);
  return { creates: pick("create"), updates: pick("update"), unchanged: pick("unchanged"), conflicts: pick("conflict") };
};

/** Cost of one unit in apply mode (see the budget note above). */
function unitCost(members: PlanEntry[], seenZones: Set<string>): number {
  let cost = 0;
  let hasCreate = false;
  for (const m of members) {
    if (m.item.action === "create") {
      cost += COST_CREATE_ROUTE;
      hasCreate = true;
      if (!seenZones.has(m.domain!.zoneId)) cost += COST_ZONE_READ;
    } else if (m.item.action === "update") {
      cost += m.item.changes.filter((ch) => ch !== "primary").length > 0 ? COST_UPDATE_ROUTE : 0;
    }
  }
  if (hasCreate || members.some((m) => m.item.changes.includes("primary"))) cost += COST_PRIMARY;
  return cost;
}

transferRoutes.post("/import", async (c) => {
  const q = readQuery(c, importQuerySchema);
  const doc = await readJson(c, importDocumentSchema, IMPORT_MAX_BYTES);
  const db = c.env.DB;
  const session = c.get("session");

  const [domainResult, routeResult] = await Promise.all([
    db.prepare("SELECT id, name, mode, zone_id, host_zone_id, proxy_base, enabled FROM domains").all<DomainRow>(),
    db.prepare(`${ROUTE_SELECT} LIMIT ${MAX_ROWS}`).all<RouteRow>(),
  ]);
  const ctx: PlanContext = {
    domains: new Map(domainResult.results.map((d) => [d.name, d])),
    routes: new Map(routeResult.results.map((r) => [r.hostname, r])),
    groups: new Map(),
  };
  for (const r of routeResult.results) ctx.groups.set(r.deployment_group, [...(ctx.groups.get(r.deployment_group) ?? []), r]);

  const warnings: ApiWarning[] = [];
  const planned = classify(normalise(doc), ctx, warnings);
  const units: PlanEntry[][] = [];
  for (const p of planned) (units[units.length - 1]?.[0]?.unit === p.unit ? units[units.length - 1]! : units[units.push([]) - 1]!).push(p);
  const start = units.findIndex((u) => u[0]!.index >= q.cursor);
  const pending = start < 0 ? [] : units.slice(start);

  // ---- choose the units of this request ----
  const window: PlanEntry[][] = [];
  if (q.dryRun) {
    let checks = 0;
    for (const u of pending) {
      const creates = u.filter((m) => m.item.action === "create").length;
      if (window.length > 0 && checks + creates > IMPORT_DNS_CHECK_CAP) break;
      checks += creates;
      window.push(u);
    }
  } else {
    let spent = 0;
    const zones = new Set<string>();
    for (const u of pending) {
      const cost = unitCost(u, zones);
      if (window.length > 0 && spent + cost > IMPORT_UNIT_BUDGET) break;
      spent += cost;
      for (const m of u) if (m.item.action === "create") zones.add(m.domain!.zoneId);
      window.push(u);
    }
  }
  const inWindow = window.flat();
  const nextUnit = pending[window.length];
  const nextCursor = nextUnit ? nextUnit[0]!.index : null;

  await checkCloudflare(c, inWindow.filter((p) => p.item.action === "create"), warnings);
  applyPairRule(planned);

  if (q.dryRun) {
    const response: ImportDryRunResponse = {
      dryRun: true,
      plan: toPlan(planned),
      checkedThrough: inWindow.length > 0 ? inWindow[inWindow.length - 1]!.index : q.cursor - 1,
      nextCursor,
      total: planned.length,
      warnings,
    };
    return c.json(response);
  }

  // ---- apply ----
  if (inWindow.some((p) => p.item.action === "create")) requireRelayService(c);
  const usable = new Set(planned.filter((p) => p.item.action !== "conflict").map((p) => p.host.hostname));
  const results: ImportResult[] = [];
  const primaryOf = new Map<string, { id: string; hostname: string } | null>();
  for (const [group, rows] of ctx.groups) {
    const p = rows.find((r) => r.is_primary === 1);
    primaryOf.set(group, p ? { id: p.id, hostname: p.hostname } : null);
  }
  const idOf = new Map(routeResult.results.map((r) => [r.hostname, r.id]));
  const result = (p: PlanEntry, status: ImportResultStatus, code: string | null = null, message: string | null = null) =>
    results.push({ index: p.index, hostname: p.host.hostname, kind: p.host.kind, status, code, message });
  const failure = (error: unknown): { code: string; message: string } =>
    error instanceof ApiError ? { code: error.code, message: error.message } : { code: "internal_error", message: "Something went wrong." };

  for (const unit of window) {
    const group = unit[0]!.deployment.group;
    const label = unit[0]!.deployment.projectLabel;
    const failed = new Map<number, { code: string; message: string }>();

    // updates: the normal PATCH code, one route at a time
    for (const p of unit.filter((m) => m.item.action === "update")) {
      const fields = p.item.changes.filter((ch) => ch !== "primary");
      if (fields.length === 0) continue;
      try {
        await patchRoute(
          c,
          p.existing!,
          {
            ...(fields.includes("target") ? { target: p.host.target } : {}),
            ...(fields.includes("enabled") ? { enabled: p.host.enabled } : {}),
            ...(fields.includes("projectLabel") ? { projectLabel: label } : {}),
          },
          { audit: false },
        );
      } catch (error) {
        failed.set(p.index, failure(error));
      }
    }

    // creates: the normal create pipeline, the pair of a unit together so a failure rolls back both
    const creates = unit.filter((m) => m.item.action === "create");
    const created = new Set<number>();
    if (creates.length > 0) {
      const toCreate: Planned[] = creates.map((p) => ({ kind: p.host.kind, hostname: p.host.hostname, target: p.target! }));
      try {
        const routes = await provisionRoutes(c, {
          group,
          projectLabel: label,
          domain: creates[0]!.domain!,
          planned: toCreate,
          primaryHostname: null,
          action: "transfer.import",
          auditFailure: false,
        });
        for (const r of routes) idOf.set(r.hostname, r.id);
        for (const p of creates) created.add(p.index);
      } catch (error) {
        const f = failure(error);
        for (const p of creates) failed.set(p.index, f);
      }
    }

    // primary: the document's primary when it exists, else the oldest cloud route if the group has none
    const cloudCreated = creates.find((m) => m.host.kind === "cloud" && created.has(m.index));
    const wanted = unit[0]!.deployment.primary;
    const wantedId = wanted === null || !usable.has(wanted) ? undefined : idOf.get(wanted);
    const current = primaryOf.get(group) ?? null;
    let primaryError: { code: string; message: string } | null = null;
    const moveTo = wantedId !== undefined && current?.hostname !== wanted ? { id: wantedId, hostname: wanted! } : current === null && cloudCreated ? { id: idOf.get(cloudCreated.host.hostname)!, hostname: cloudCreated.host.hostname } : null;
    if (moveTo && (created.size > 0 || unit.some((m) => m.item.changes.includes("primary")))) {
      try {
        const ok = await switchPrimary(db, { group, fromId: current?.id ?? null, toId: moveTo.id, ts: new Date().toISOString(), expectedVersion: null });
        if (ok) primaryOf.set(group, moveTo);
        else primaryError = { code: "conflict", message: "The primary hostname was changed by someone else; it was left as it is." };
      } catch {
        primaryError = { code: "database_error", message: "The database rejected the primary change." };
      }
    }

    for (const p of unit) {
      const f = failed.get(p.index);
      if (p.item.action === "conflict") result(p, "skipped", p.item.code, p.item.message);
      else if (p.item.action === "unchanged") result(p, "unchanged");
      else if (f) result(p, "failed", f.code, f.message);
      else if (p.item.action === "create") result(p, "created");
      else if (p.item.changes.includes("primary") && primaryError) result(p, "failed", primaryError.code, primaryError.message);
      else result(p, "updated");
    }
  }

  const remaining: ImportRemaining[] = pending
    .slice(window.length)
    .flat()
    .filter((p) => p.item.action === "create" || p.item.action === "update")
    .map((p) => ({ index: p.index, hostname: p.host.hostname, kind: p.host.kind }));
  const counts: Record<ImportResultStatus, number> = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  for (const r of results) counts[r.status] += 1;
  await auditBestEffort(db, {
    actor: session.username,
    action: "transfer.import",
    subject: null,
    result: counts.failed > 0 ? "error" : "ok",
    detail: `created=${counts.created} updated=${counts.updated} unchanged=${counts.unchanged} skipped=${counts.skipped} failed=${counts.failed} remaining=${remaining.length} cursor=${q.cursor}`,
  });
  const response: ImportApplyResponse = {
    dryRun: false,
    results,
    remaining,
    nextCursor,
    total: planned.length,
    counts,
    warnings,
    note: counts.created + counts.updated > 0 ? PROPAGATION_NOTE : null,
  };
  return c.json(response);
});
