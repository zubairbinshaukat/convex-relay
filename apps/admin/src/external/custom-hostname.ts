import type { CustomHostname, CustomHostnameValidationRecord, DcvMethod } from "@convex-relay/cf-client";
import type { DnsRecordDto, DnsRecordState, DnsRecordsCard, DnsReminderRecord, RouteStatus } from "@convex-relay/shared";
import type { RouteRow } from "../deployments/model.js";

/*
 * Everything the admin knows about the lifecycle of a Cloudflare for SaaS custom hostname (Mode B), in one place:
 * which certificate validation method it asks for, how Cloudflare's statuses map onto route statuses, how the DNS
 * records card is built, and what to remind the owner to remove. Sources: docs/cloudflare-for-saas-notes.md.
 */

/**
 * Certificate validation method requested when a custom hostname is created. `http`: the owner adds one CNAME and
 * Cloudflare serves the validation token itself, for issuance and renewals. `txt` would also work but needs the
 * owner to add `_acme-challenge` TXT records per hostname (PRD 3.2 amended 2026-11-27).
 */
export const CERTIFICATE_METHOD: DcvMethod = "http";

/** E9: a route that has waited this long for its DNS records gets a reminder. Cloudflare itself gives up after 7 days. */
export const REMINDER_AFTER_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// status mapping
// ---------------------------------------------------------------------------

/**
 * How a custom hostname's `status` reads. Every value of the API enum is listed (docs/cloudflare-for-saas-notes.md):
 * the docs only describe active, pending, active_redeploying, blocked, moved and deleted; the other values are
 * transitional (provisioning, migration, Cloudflare's own test states) and read as "still waiting".
 */
export type HostnameState = "active" | "waiting" | "moved" | "blocked" | "failed" | "gone";

const HOSTNAME_STATES: Record<string, HostnameState> = {
  active: "active",
  active_redeploying: "active",
  pending: "waiting",
  pending_provisioned: "waiting",
  provisioned: "waiting",
  pending_migration: "waiting",
  test_pending: "waiting",
  test_active: "waiting",
  test_active_apex: "waiting",
  moved: "moved",
  blocked: "blocked",
  pending_blocked: "blocked",
  test_blocked: "blocked",
  test_failed: "failed",
  deleted: "gone",
  pending_deletion: "gone",
};

export const hostnameState = (status: string | null): HostnameState => (status === null ? "waiting" : (HOSTNAME_STATES[status] ?? "waiting"));

/** How a certificate's `ssl.status` reads. Every value of the API enum is listed. */
export type CertState = "active" | "waiting" | "failed";

const CERT_STATES: Record<string, CertState> = {
  active: "active",
  // Still served while it is being renewed.
  pending_expiration: "active",
  initializing: "waiting",
  pending_validation: "waiting",
  pending_issuance: "waiting",
  pending_deployment: "waiting",
  staging_deployment: "waiting",
  staging_active: "waiting",
  holding_deployment: "waiting",
  pending_cleanup: "waiting",
  backup_issued: "waiting",
  initializing_timed_out: "failed",
  validation_timed_out: "failed",
  issuance_timed_out: "failed",
  deployment_timed_out: "failed",
  deletion_timed_out: "failed",
  expired: "failed",
  deleted: "failed",
  pending_deletion: "failed",
  deactivating: "failed",
  inactive: "failed",
};

export const certState = (status: string | null): CertState => (status === null ? "waiting" : (CERT_STATES[status] ?? "waiting"));

const BLOCKED_DETAIL =
  "Cloudflare has blocked this hostname (it was probably flagged for abuse before). Only Cloudflare can lift this: email abusereply@cloudflare.com with the domain and why you own it.";

export interface ExternalAssessment {
  /** What the hostname alone (without the relay test) implies; `active` only when hostname and certificate are both active. */
  status: RouteStatus | "ready";
  detail: string | null;
  hostname: HostnameState | "missing";
  cert: CertState | "missing";
}

/**
 * The route status Cloudflare's own state implies (E8, E9). `ready` means "hostname and certificate are active:
 * the relay test decides between active, pending_cert and error".
 */
export function assessCustomHostname(host: CustomHostname | null): ExternalAssessment {
  if (host === null) {
    return { status: "error", detail: "Cloudflare no longer has this custom hostname (deleted in the dashboard?). Delete the route and create it again.", hostname: "missing", cert: "missing" };
  }
  const hostState = hostnameState(host.status);
  const certStatus = host.ssl?.status ?? null;
  const certKind = certState(certStatus);
  const make = (status: ExternalAssessment["status"], detail: string | null): ExternalAssessment => ({ status, detail, hostname: hostState, cert: certKind });

  if (hostState === "blocked") return make("error", BLOCKED_DETAIL);
  if (hostState === "failed") return make("error", `Cloudflare could not validate this hostname (status ${host.status}). ${host.verificationErrors[0] ?? "Re-check after fixing the CNAME."}`);
  if (hostState === "gone") return make("error", "Cloudflare has deleted this custom hostname (status deleted: the CNAME was missing for too long). Delete the route and create it again.");
  if (hostState === "moved") {
    return make(
      "pending_dns",
      "Cloudflare stopped waiting for the CNAME (it was missing for 7 days, or it was removed or points somewhere else). Add the CNAME shown below, then press Re-check: that restarts validation.",
    );
  }
  if (hostState === "waiting") {
    return make("pending_dns", host.verificationErrors[0] ?? "Waiting for the CNAME at your DNS provider. Records can take a few minutes to be seen.");
  }
  // The hostname is active.
  if (certKind === "failed") {
    return make("error", `The certificate cannot be issued (status ${certStatus}). ${host.ssl?.validationErrors[0] ?? "Press Re-check to try again; if it keeps failing, look for CAA records at your DNS provider that block Cloudflare's certificate authorities."}`);
  }
  if (certKind === "waiting") {
    const reason = host.ssl?.validationErrors[0];
    return make("pending_cert", reason ? `The certificate is not issued yet: ${reason}` : "The hostname is active; Cloudflare is issuing its certificate (usually a few minutes).");
  }
  return make("ready", null);
}

/** E9: the route has waited for its DNS records longer than 24 hours. */
export function isReminderDue(row: Pick<RouteRow, "status" | "created_at">, now = Date.now()): boolean {
  if (row.status !== "pending_dns") return false;
  const created = Date.parse(row.created_at);
  return Number.isFinite(created) && now - created >= REMINDER_AFTER_MS;
}

// ---------------------------------------------------------------------------
// the DNS records card
// ---------------------------------------------------------------------------

const RECORD_OK = new Set(["active", "verified", "valid", "validated", "success", "complete", "completed"]);

/** The API schema calls a validation record's `status` a free string: known good/bad words are mapped, anything else is "pending". */
export function recordState(status: string | null, done: boolean): DnsRecordState {
  if (done) return "verified";
  const s = (status ?? "").toLowerCase();
  if (RECORD_OK.has(s)) return "verified";
  if (/fail|error|invalid|timed_out|expired|blocked/.test(s)) return "error";
  return "pending";
}

export interface CardInput {
  row: Pick<RouteRow, "hostname" | "domain_name" | "host_zone_name">;
  /** `null` when Cloudflare could not be read (the card then only has the CNAME, marked pending). */
  host: CustomHostname | null;
  fallbackOrigin: string | null;
  /** Why Cloudflare could not be read, shown as an error line. */
  readError?: string | null;
}

/** What the owner has to put in DNS for one route, with the live state of each record. */
export function buildDnsRecordsCard(input: CardInput): DnsRecordsCard {
  const { row, host, fallbackOrigin } = input;
  const hostState = host ? hostnameState(host.status) : "waiting";
  const ssl = host?.ssl ?? null;
  const certDone = certState(ssl?.status ?? null) === "active";
  const guess = row.host_zone_name === null ? null : `saas.${row.host_zone_name}`;
  const target = fallbackOrigin ?? guess ?? "(not set: ask the owner of the host zone)";

  const records: DnsRecordDto[] = [];

  // 1. The CNAME that sends the hostname to Cloudflare. It is what hostname validation looks for.
  let cnameState: DnsRecordState;
  let cnameDetail: string | null;
  if (host === null) {
    cnameState = "pending";
    cnameDetail = input.readError ?? "Cloudflare could not be read, so this record's state is unknown.";
  } else if (hostState === "active") {
    cnameState = "verified";
    cnameDetail = null;
  } else if (hostState === "waiting") {
    cnameState = "pending";
    cnameDetail = host.verificationErrors[0] ?? "Not seen by Cloudflare yet. New records can take a few minutes.";
  } else if (hostState === "moved") {
    cnameState = "error";
    cnameDetail = "Cloudflare no longer sees this record pointing at the fallback origin. Add it again, then press Re-check.";
  } else {
    cnameState = "error";
    cnameDetail = hostState === "blocked" ? BLOCKED_DETAIL : (host.verificationErrors[0] ?? "Cloudflare could not validate this hostname.");
  }
  if (fallbackOrigin === null && host !== null) cnameDetail = `${cnameDetail ?? ""} The host zone's fallback origin could not be read; ${target} is the recommended name.`.trim();
  records.push({ id: "cname", purpose: "traffic", type: "CNAME", name: row.hostname, value: target, status: cnameState, required: true, detail: cnameDetail });

  // 2. Certificate validation records, only when the hostname uses TXT validation (HTTP validation needs none).
  if (host && ssl?.method === "txt") {
    ssl.validationRecords.forEach((r: CustomHostnameValidationRecord, i) => {
      if (r.txtName === null || r.txtValue === null) return;
      records.push({
        id: `cert-txt-${i}`,
        purpose: "cert",
        type: "TXT",
        name: r.txtName,
        value: r.txtValue,
        status: recordState(r.status, certDone),
        required: true,
        detail: "Certificate validation. Add every certificate TXT record shown.",
      });
    });
    ssl.dcvDelegationRecords.forEach((r, i) => {
      if (r.cname === null || r.cnameTarget === null) return;
      records.push({
        id: `cert-delegation-${i}`,
        purpose: "cert",
        type: "CNAME",
        name: r.cname,
        value: r.cnameTarget,
        status: recordState(r.status, certDone),
        required: false,
        detail: "Optional. Lets Cloudflare renew the certificate without new TXT records. Remove any _acme-challenge TXT record of the same name first.",
      });
    });
  }

  // 3. Optional ownership pre-validation (verify the hostname before the CNAME switches traffic).
  if (host?.ownershipVerification) {
    records.push({
      id: "ownership",
      purpose: "ownership",
      type: "TXT",
      name: host.ownershipVerification.name,
      value: host.ownershipVerification.value,
      status: recordState(null, hostState === "active"),
      required: false,
      detail: "Optional. Only needed to verify the hostname before the CNAME is in place (zero-downtime moves). Not needed for a new hostname.",
    });
  }

  return {
    hostname: row.hostname,
    domain: row.domain_name,
    hostZoneName: row.host_zone_name,
    fallbackOrigin,
    certificateMethod: ssl?.method ?? null,
    hostnameStatus: host?.status ?? null,
    sslStatus: ssl?.status ?? null,
    errors: host ? [...host.verificationErrors, ...(ssl?.validationErrors ?? [])] : input.readError ? [input.readError] : [],
    records,
  };
}

// ---------------------------------------------------------------------------
// E15
// ---------------------------------------------------------------------------

/**
 * Records to remove at the external provider after a route is deleted (E15). The names are fixed by Cloudflare's
 * scheme, so no Cloudflare call is needed; the TXT records only exist if the owner added them.
 */
export function reminderRecords(hostname: string): DnsReminderRecord[] {
  return [
    { type: "CNAME", name: hostname, note: "Sends the hostname to Cloudflare. Delete it so the name stops pointing at the relay." },
    { type: "TXT", name: `_acme-challenge.${hostname}`, note: "Certificate validation. Only if you added one." },
    { type: "TXT", name: `_cf-custom-hostname.${hostname}`, note: "Hostname ownership. Only if you added one." },
  ];
}

/** The reminders for several routes, without duplicates. */
export function reminderFor(rows: Array<Pick<RouteRow, "hostname" | "domain_mode">>): DnsReminderRecord[] {
  const seen = new Set<string>();
  const out: DnsReminderRecord[] = [];
  for (const row of rows) {
    if (row.domain_mode !== "external") continue;
    for (const record of reminderRecords(row.hostname)) {
      const key = `${record.type} ${record.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(record);
    }
  }
  return out;
}
