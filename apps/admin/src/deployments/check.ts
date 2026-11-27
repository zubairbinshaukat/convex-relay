import { CfApiError, type CfClient } from "@convex-relay/cf-client";
import { isHostnameWithinZone, type CheckItem, type RouteCheckResponse, type RouteStatus } from "@convex-relay/shared";
import type { Context } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf, toApiError } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { runExternalCheck } from "../external/check.js";
import { echZoneId, isExternal, loadRoute, routeNotFound, toDto, type RouteRow } from "./model.js";

export const RELAY_CHECK_TIMEOUT_MS = 5000;
const RELAY_HEALTH_PATH = "/_relay/health";
const MAX_HEALTH_BODY = 4096;

type DomainState = "present" | "absent";
export type RelayOutcome = "pass" | "unreachable" | "bad" | "skipped";

export const item = (id: CheckItem["id"], label: string, state: CheckItem["state"], detail: string | null, checkedAt: string): CheckItem => ({
  id,
  label,
  state,
  detail,
  checkedAt,
});

/** (ii) Read-only GET of the Custom Domain. A Cloudflare failure other than "gone" aborts the check (nothing is written). */
async function checkDomain(client: CfClient, row: RouteRow, service: string): Promise<{ state: DomainState; detail: string | null }> {
  if (row.cf_resource_id === null) return { state: "absent", detail: "No Cloudflare Custom Domain is recorded for this route." };
  try {
    const domain = await client.getWorkersDomain(row.cf_resource_id);
    if (domain.hostname !== row.hostname) {
      return { state: "absent", detail: `The recorded Custom Domain belongs to ${domain.hostname}, not this route.` };
    }
    if (domain.service !== service) {
      return { state: "absent", detail: `The Custom Domain points at Worker "${domain.service}", not "${service}".` };
    }
    return { state: "present", detail: null };
  } catch (error) {
    if (error instanceof CfApiError && error.code === "not_found") {
      return { state: "absent", detail: "Cloudflare no longer has this Custom Domain (removed in the dashboard?)." };
    }
    throw toApiError(error);
  }
}

/**
 * (iii) `GET https://<hostname>/_relay/health`, 5 s, no redirects. The hostname comes from a D1 row
 * this admin created and is checked to lie inside its zone, so this is not a way to fetch arbitrary URLs.
 * A connection or TLS failure means the certificate is not ready yet.
 */
export async function checkRelay(fetchFn: typeof fetch, row: RouteRow): Promise<{ outcome: RelayOutcome; detail: string | null }> {
  if (row.enabled !== 1) {
    return { outcome: "skipped", detail: "The route is disabled, so the relay answers unknown_host on purpose (E18)." };
  }
  if (!isHostnameWithinZone(row.hostname, row.domain_name)) {
    return { outcome: "bad", detail: "The hostname is not inside its zone; it was not requested." };
  }
  let response: Response;
  try {
    response = await fetchFn(`https://${row.hostname}${RELAY_HEALTH_PATH}`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(RELAY_CHECK_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      outcome: "unreachable",
      detail: timedOut
        ? "No answer within 5 seconds; the certificate is probably still being issued."
        : "Could not connect (TLS or network); the certificate is probably still being issued.",
    };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return { outcome: "bad", detail: `The relay hostname answered HTTP ${response.status}${response.status >= 300 && response.status < 400 ? " (redirect)" : ""}.` };
  }
  let parsed: unknown = null;
  try {
    const text = await response.text();
    if (text.length <= MAX_HEALTH_BODY) parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const body = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  if (body["ok"] === true && body["routed"] === true) return { outcome: "pass", detail: null };
  if (body["ok"] === true && body["routed"] === false) {
    return { outcome: "bad", detail: "The relay is reachable but has no route for this hostname yet (KV can take up to 60 seconds)." };
  }
  return { outcome: "bad", detail: "The hostname answered, but not with the relay's health response." };
}

/** (iv) ECH of the zone (E10, E24): on is a warning, and failing to read it is not a failure either. */
export async function checkEch(client: CfClient, row: RouteRow): Promise<{ echOn: boolean | null; detail: string | null }> {
  const zoneId = echZoneId(row);
  if (zoneId === null) return { echOn: null, detail: "This domain has no Cloudflare zone id." };
  try {
    const value = await client.getEch(zoneId);
    if (value !== "on") return { echOn: false, detail: null };
    // Mode B: the customer's CNAME leads to the host zone, so browsers read the HTTPS record (with ech=) of ITS fallback origin.
    return {
      echOn: true,
      detail: isExternal(row)
        ? `ECH is on for the host zone ${row.host_zone_name ?? zoneId}; your CNAME leads there, so browsers on ECH-blocking networks still cannot connect. Turn it off with POST /api/zones/${zoneId}/ech-off.`
        : `ECH is on for ${row.domain_name}; browsers on ECH-blocking networks still cannot connect. Turn it off with POST /api/zones/${zoneId}/ech-off.`,
    };
  } catch (error) {
    return { echOn: null, detail: `Could not read the ECH setting (${error instanceof CfApiError ? error.code : "unknown"}).` };
  }
}

/** Status the checks imply for an enabled route. */
function derive(domain: DomainState, domainDetail: string | null, relay: { outcome: RelayOutcome; detail: string | null }): { status: RouteStatus; detail: string | null } {
  if (domain === "absent") return { status: "error", detail: domainDetail };
  if (relay.outcome === "pass") return { status: "active", detail: null };
  if (relay.outcome === "unreachable") return { status: "pending_cert", detail: relay.detail };
  return { status: "error", detail: relay.detail };
}

/**
 * Persist what a check found. The write never touches a disabled or still-provisioning route's status, and never
 * bumps `updated_at` (the version owners edit against, E14); the guard lives in SQL so a concurrent PATCH cannot be
 * overwritten. Returns the row as it is after the write.
 */
export async function persistCheck(c: Context<AppEnv>, row: RouteRow, status: RouteStatus, detail: string | null, checkedAt: string): Promise<RouteRow> {
  const db = c.env.DB;
  await db
    .prepare(
      `UPDATE routes SET last_checked_at = ?2,
         status = CASE WHEN enabled = 0 OR status IN ('disabled', 'provisioning') THEN status ELSE ?3 END,
         status_detail = CASE WHEN enabled = 0 OR status IN ('disabled', 'provisioning') THEN status_detail ELSE ?4 END
       WHERE id = ?1`,
    )
    .bind(row.id, checkedAt, status, detail)
    .run();
  const updated = (await loadRoute(db, row.id)) ?? row;
  if (updated.status !== row.status) {
    await auditBestEffort(db, {
      actor: c.get("session").username,
      action: "route.check",
      subject: row.hostname,
      result: "ok",
      detail: `status ${row.status} -> ${updated.status}`,
    });
  }
  return updated;
}

export interface CheckOptions {
  /** Mode B: restart Cloudflare's hostname validation (a no-change PATCH) while the hostname is still pending. */
  refresh?: boolean;
}

/** POST /api/routes/:id/check: run the health checks and persist the result. */
export async function runRouteCheck(c: Context<AppEnv>, id: string, options: CheckOptions = {}): Promise<RouteCheckResponse> {
  const db = c.env.DB;
  const row = await loadRoute(db, id);
  if (!row) throw routeNotFound();
  const client = cf(c);
  if (isExternal(row)) return runExternalCheck(c, row, client, options);
  const fetchFn = c.get("deps").fetch;

  const [domain, relay, ech] = await Promise.all([
    checkDomain(client, row, c.env.RELAY_WORKER_NAME),
    checkRelay(fetchFn, row),
    checkEch(client, row),
  ]);
  const checkedAt = new Date().toISOString();

  const { status, detail } = derive(domain.state, domain.detail, relay);
  const checks: CheckItem[] = [
    item("registered", "Route is registered", "pass", `Route ${row.id} exists in the database.`, checkedAt),
    item("custom_domain", "Workers Custom Domain exists", domain.state === "present" ? "pass" : "fail", domain.detail, checkedAt),
    item(
      "relay",
      "Relay answers on the hostname",
      relay.outcome === "pass" ? "pass" : relay.outcome === "skipped" ? "skipped" : "fail",
      relay.detail,
      checkedAt,
    ),
    item("ech", "ECH is off for the zone", ech.echOn === null ? "warn" : ech.echOn ? "warn" : "pass", ech.detail, checkedAt),
  ];

  const updated = await persistCheck(c, row, status, detail, checkedAt);
  return { route: toDto(updated), status: toDto(updated).status, statusDetail: updated.status_detail, checkedAt, echOn: ech.echOn, checks, reminderDue: false, external: null };
}
