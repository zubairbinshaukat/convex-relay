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

/** True when `hostname` is `zone` itself or a subdomain of it. Both must already be lower-case. */
export function isHostnameWithinZone(hostname: string, zone: string): boolean {
  return hostname === zone || hostname.endsWith(`.${zone}`);
}

/** Default proxy base for a zone (PRD D2). */
export function defaultProxyBase(zoneName: string): string {
  return `proxy.${zoneName}`;
}

/** True for an IPv4 address written as a hostname (every label numeric); such names are never domains. */
export function looksLikeIpAddress(hostname: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Default proxy base for an external domain (Mode B): `proxy.<name>`, except that a name which already starts
 * with `proxy.` is used as it is (the owner typed `proxy.example.com`, so apps go to `<app>.proxy.example.com`).
 */
export function defaultExternalProxyBase(domainName: string): string {
  return domainName.startsWith("proxy.") ? domainName : `proxy.${domainName}`;
}

export type ExternalDomainResult =
  | { ok: true; name: string; proxyBase: string }
  | { ok: false; reason: "invalid_domain" | "invalid_proxy_base" | "outside_domain" | "inside_host_zone" };

/**
 * Validate an external domain (Mode B). Apps always live on a SUBDOMAIN of the base (`<app>.<base>`), because the
 * owner's DNS provider cannot put the CNAME Cloudflare needs at the bare domain (a zone apex). `proxyBase` may be
 * the domain itself or a name inside it; an empty one means the default. A domain inside the host zone is refused:
 * it belongs to Mode A (a Cloudflare zone), and Cloudflare forbids custom hostnames that overlap the host zone.
 */
export function resolveExternalDomain(input: { name: string; proxyBase?: string | undefined; hostZoneName: string }): ExternalDomainResult {
  const name = input.name.trim().toLowerCase();
  if (!isValidHostname(name) || looksLikeIpAddress(name)) return { ok: false, reason: "invalid_domain" };
  const host = input.hostZoneName.toLowerCase();
  if (isHostnameWithinZone(name, host)) return { ok: false, reason: "inside_host_zone" };
  const given = input.proxyBase?.trim().toLowerCase() ?? "";
  const proxyBase = given === "" ? defaultExternalProxyBase(name) : given;
  if (!isValidHostname(proxyBase)) return { ok: false, reason: "invalid_proxy_base" };
  if (!isHostnameWithinZone(proxyBase, name)) return { ok: false, reason: "outside_domain" };
  if (isHostnameWithinZone(proxyBase, host)) return { ok: false, reason: "inside_host_zone" };
  return { ok: true, name, proxyBase };
}

export type ProxyBaseResult =
  | { ok: true; proxyBase: string }
  | { ok: false; reason: "invalid_hostname" | "outside_zone" };

/**
 * Resolve the proxy base the owner typed for a zone (PRD 3.1). The empty string means the bare
 * zone (`<name>.<zone>`); anything else must be a valid hostname that is the zone or inside it.
 */
export function resolveProxyBase(input: string, zoneName: string): ProxyBaseResult {
  const zone = zoneName.toLowerCase();
  const value = input.trim().toLowerCase();
  if (value === "") return { ok: true, proxyBase: zone };
  if (!isValidHostname(value)) return { ok: false, reason: "invalid_hostname" };
  if (!isHostnameWithinZone(value, zone)) return { ok: false, reason: "outside_zone" };
  return { ok: true, proxyBase: value };
}
