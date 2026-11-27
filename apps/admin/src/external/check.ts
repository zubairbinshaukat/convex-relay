import { CfApiError, type CfClient, type CustomHostname } from "@convex-relay/cf-client";
import type { CheckItem, RouteCheckResponse, RouteStatus } from "@convex-relay/shared";
import type { Context } from "hono";
import { toApiError } from "../cloudflare.js";
import { checkEch, checkRelay, item, persistCheck, type CheckOptions } from "../deployments/check.js";
import { toDto, type RouteRow } from "../deployments/model.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { assessCustomHostname, CERTIFICATE_METHOD, isReminderDue } from "./custom-hostname.js";

/** The custom hostname of a route: by the stored id, or by name for a row whose id was never stored. `null` = gone. */
export async function readCustomHostname(client: CfClient, row: RouteRow): Promise<CustomHostname | null> {
  if (row.host_zone_id === null) {
    throw new ApiError(409, "domain_misconfigured", "The external domain has no host zone.", "Remove the domain and add it again.");
  }
  try {
    if (row.cf_resource_id !== null) return await client.getCustomHostname(row.host_zone_id, row.cf_resource_id);
    return await client.findCustomHostname(row.host_zone_id, row.hostname);
  } catch (error) {
    if (error instanceof CfApiError && error.code === "not_found") return null;
    throw toApiError(error);
  }
}

/**
 * The checks of a Mode B route (PRD F3, E8, E9): what Cloudflare says about the custom hostname (read-only GET, plus
 * a validation restart when asked or when it is `moved`), the relay answering on the hostname once hostname and
 * certificate are both active, and the ECH state of the HOST zone.
 *
 * Subrequests (measured by a test): 1 session + 1 route read + 2 Cloudflare reads (hostname, ECH) + 1 relay fetch +
 * 3 D1 (write, re-read) = about 8; +1 when validation is restarted; +1 audit row when the status changed.
 */
export async function runExternalCheck(c: Context<AppEnv>, row: RouteRow, client: CfClient, options: CheckOptions): Promise<RouteCheckResponse> {
  const fetchFn = c.get("deps").fetch;
  const [hostRead, ech] = await Promise.all([readCustomHostname(client, row), checkEch(client, row)]);
  let host = hostRead;

  // Documented "refresh": a no-change PATCH restarts hostname validation (a Moved hostname goes back to Pending). The
  // dashboard's Re-check button asks for it; a Moved hostname is always restarted so it cannot stay stuck.
  let refreshed = false;
  let refreshNote: string | null = null;
  const state = host === null ? null : assessCustomHostname(host);
  if (host !== null && row.host_zone_id !== null && row.enabled === 1 && ((options.refresh === true && state?.hostname === "waiting") || state?.hostname === "moved")) {
    try {
      const answer = await client.refreshCustomHostname(row.host_zone_id, host.id, CERTIFICATE_METHOD);
      host = { ...host, ...answer, ssl: answer.ssl ?? host.ssl };
      refreshed = true;
    } catch (error) {
      refreshNote = `Cloudflare did not accept the validation restart (${error instanceof CfApiError ? error.code : "unknown"}).`;
    }
  }

  const assessed = assessCustomHostname(host);
  const enabled = row.enabled === 1;

  // The relay test only means something once DNS and certificate are in place.
  let relay: { outcome: "pass" | "unreachable" | "bad" | "skipped"; detail: string | null };
  if (!enabled) relay = await checkRelay(fetchFn, row);
  else if (assessed.status === "ready") relay = await checkRelay(fetchFn, row);
  else relay = { outcome: "skipped", detail: null };

  let status: RouteStatus;
  let detail: string | null;
  if (assessed.status !== "ready") {
    status = assessed.status;
    detail = assessed.detail;
  } else if (relay.outcome === "skipped") {
    // A disabled route: its status is not touched (persistCheck keeps it).
    status = row.status as RouteStatus;
    detail = row.status_detail;
  } else if (relay.outcome === "pass") {
    status = "active";
    detail = null;
  } else if (relay.outcome === "unreachable") {
    status = "pending_cert";
    detail = relay.detail;
  } else {
    status = "error";
    detail = relay.detail;
  }
  if (refreshNote !== null && status !== "active") detail = `${detail ?? ""} ${refreshNote}`.trim();

  const checkedAt = new Date().toISOString();
  const hostnameDnsDetail = assessed.hostname === "active" ? null : assessed.status === "error" || assessed.hostname === "moved" || assessed.hostname === "waiting" ? assessed.detail : null;
  const checks: CheckItem[] = [
    item("registered", "Route is registered", "pass", `Route ${row.id} exists in the database.`, checkedAt),
    item(
      "custom_hostname",
      "Custom hostname exists at Cloudflare",
      host === null ? "fail" : assessed.hostname === "blocked" || assessed.hostname === "failed" || assessed.hostname === "gone" ? "fail" : "pass",
      host === null ? assessed.detail : assessed.hostname === "blocked" || assessed.hostname === "failed" || assessed.hostname === "gone" ? assessed.detail : null,
      checkedAt,
    ),
    item(
      "hostname_dns",
      "Cloudflare sees your CNAME",
      assessed.hostname === "active" ? "pass" : "fail",
      hostnameDnsDetail ?? (assessed.hostname === "missing" ? "The custom hostname does not exist." : null),
      checkedAt,
    ),
    item(
      "certificate",
      "Certificate is active",
      assessed.cert === "active" ? "pass" : "fail",
      assessed.cert === "active"
        ? null
        : assessed.hostname === "active"
          ? assessed.detail
          : "The certificate is requested after Cloudflare sees your CNAME.",
      checkedAt,
    ),
    item(
      "relay",
      "Relay answers on the hostname",
      relay.outcome === "pass" ? "pass" : relay.outcome === "skipped" ? (enabled ? "fail" : "skipped") : "fail",
      relay.outcome === "skipped" && enabled ? "Not tested yet: waiting for the CNAME and the certificate." : relay.detail,
      checkedAt,
    ),
    item("ech", "ECH is off for the host zone", ech.echOn === null ? "warn" : ech.echOn ? "warn" : "pass", ech.detail, checkedAt),
  ];

  const updated = await persistCheck(c, row, status, detail, checkedAt);
  return {
    route: toDto(updated),
    status: toDto(updated).status,
    statusDetail: updated.status_detail,
    checkedAt,
    echOn: ech.echOn,
    checks,
    reminderDue: isReminderDue(updated),
    external: {
      hostnameStatus: host?.status ?? null,
      sslStatus: host?.ssl?.status ?? null,
      verificationErrors: host?.verificationErrors ?? [],
      sslErrors: host?.ssl?.validationErrors ?? [],
      refreshed,
    },
  };
}
