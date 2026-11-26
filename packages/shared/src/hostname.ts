/**
 * Hostname rules shared by the admin API and (later) the dashboard (PRD E1, E4).
 */

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Maximum length of a full hostname (E4). */
export const MAX_HOSTNAME_LENGTH = 253;

/** Suffix appended to the subdomain label for `.convex.site` routes (PRD D1). */
export const SITE_SUFFIX = "-site";

/** A single DNS label: 1-63 chars, lowercase letters, digits, `-`, not starting or ending with `-` (E1). */
export function isValidLabel(label: string): boolean {
  return LABEL.test(label);
}

/** A full hostname: at least two valid labels, at most 253 characters in total (E4). */
export function isValidHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  const labels = hostname.split(".");
  return labels.length >= 2 && labels.every(isValidLabel);
}

export type HostnamePairResult =
  | { ok: true; cloud: string; site: string }
  | { ok: false; reason: "invalid_label" | "invalid_base" | "too_long" };

/**
 * Build the `<name>.<base>` and `<name>-site.<base>` hostnames for a deployment (PRD 3.4).
 * `base` is the domain's proxy base, e.g. `proxy.rulebox.org` (or the zone itself,
 * `rulebox.org`, when the owner chose an empty proxy prefix).
 */
export function buildHostnamePair(name: string, base: string): HostnamePairResult {
  if (!isValidLabel(name) || !isValidLabel(name + SITE_SUFFIX)) {
    return { ok: false, reason: "invalid_label" };
  }
  if (!isValidHostname(base)) return { ok: false, reason: "invalid_base" };
  const cloud = `${name}.${base}`;
  const site = `${name}${SITE_SUFFIX}.${base}`;
  if (site.length > MAX_HOSTNAME_LENGTH) return { ok: false, reason: "too_long" };
  return { ok: true, cloud, site };
}
