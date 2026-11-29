/**
 * Every API error code the dashboard gives a meaning of its own (a different screen, a focused field,
 * a special message). Everything else is shown with the message and hint the API sent.
 *
 * Each code listed here must be one the real API can emit: `apps/admin/test/contract.test.ts` checks that
 * every entry occurs in the Worker's source and provokes the main ones against the real handlers, so a
 * renamed code on the server fails a test instead of silently losing its message in the UI.
 */
export const ERR = {
  // session and routing
  unauthenticated: "unauthenticated",
  /** The path does not exist on this server: a feature of a later version. Never used for "this route/deployment is gone". */
  notFound: "not_found",
  serverMisconfigured: "server_misconfigured",
  // first-run setup
  setupUnavailable: "setup_unavailable",
  invalidSetupToken: "invalid_setup_token",
  invalidTicket: "invalid_ticket",
  // creating a deployment or an alias
  invalidName: "invalid_name",
  hostnameTooLong: "hostname_too_long",
  invalidTarget: "invalid_target",
  hostnameTaken: "hostname_taken",
  dnsRecordExists: "dns_record_exists",
  targetUnreachable: "target_unreachable",
  tooManyHostnames: "too_many_hostnames",
  domainMissing: "domain_missing",
  // editing and removing
  conflict: "conflict",
  routeBusy: "route_busy",
  lastHostname: "last_hostname",
  primaryRequired: "primary_required",
  invalidPrimary: "invalid_primary",
  deploymentDeleteIncomplete: "deployment_delete_incomplete",
  // external domains (Mode B)
  invalidDomain: "invalid_domain",
  invalidProxyBase: "invalid_proxy_base",
  domainInHostZone: "domain_in_host_zone",
  domainNameTaken: "domain_name_taken",
  domainHasRoutes: "domain_has_routes",
  hostZoneNotReady: "host_zone_not_ready",
  customHostnameExists: "custom_hostname_exists",
  customHostnamesNotEnabled: "custom_hostnames_not_enabled",
  hostnameRejected: "hostname_rejected",
  // Real visitor IP (CLIENT_IP_SECRETS)
  clientIpNotFound: "client_ip_not_found",
  clientIpHostTaken: "client_ip_host_taken",
  clientIpExists: "client_ip_exists",
  clientIpChanged: "client_ip_changed",
  invalidClientIpJson: "invalid_client_ip_json",
  clientIpUnreadable: "client_ip_unreadable",
  clientIpIncomplete: "client_ip_incomplete",
  clientIpEmpty: "client_ip_empty",
  clientIpTooBig: "client_ip_too_big",
  // something that existed is gone
  routeNotFound: "route_not_found",
  deploymentNotFound: "deployment_not_found",
  hostnameNotFound: "hostname_not_found",
  // Cloudflare answers
  missingPermission: "missing_permission",
  rateLimited: "rate_limited",
} as const;

export type ErrCode = (typeof ERR)[keyof typeof ERR];

/** Codes of the non-fatal `warnings` lists in successful answers (`POST /api/deployments`, `.../hostnames`, `PATCH ...`). */
export const WARN = {
  echOn: "ech_on",
  targetUnreachable: "target_unreachable",
  /** `POST /api/external-domains` (and `/:id/route`): Cloudflare refused the Worker route pattern; the domain was added without a route. */
  routePatternRejected: "route_pattern_rejected",
} as const;

/** Codes that mean "the thing you are looking at no longer exists" (deleted elsewhere), as opposed to a missing feature. */
export const GONE_CODES: readonly string[] = [ERR.routeNotFound, ERR.deploymentNotFound, ERR.hostnameNotFound];
