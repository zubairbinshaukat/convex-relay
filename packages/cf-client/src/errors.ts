/** Shape of every error the admin API returns (PRD 4.2). Mirrors `ApiErrorBody["error"]` in shared. */
export interface ApiErrorShape {
  code: string;
  message: string;
  hint: string;
}

export type CfErrorCode =
  | "invalid_token"
  | "missing_permission"
  | "rate_limited"
  | "cloudflare_unavailable"
  | "cloudflare_unreachable"
  | "not_found"
  | "conflict"
  /** 403 / API code 1404: Cloudflare for SaaS (Custom Hostnames) is not enabled for the zone. */
  | "custom_hostnames_not_enabled"
  /** 403 / API code 1405: the zone's custom hostname quota is used up. */
  | "custom_hostnames_quota"
  /** 400 / API codes 1407-1411, 1469: Cloudflare refuses this hostname itself. */
  | "hostname_rejected"
  | "cloudflare_error"
  | "unexpected_response";

/** One entry of the `errors` array in a Cloudflare API envelope. */
export interface CfMessage {
  code: number;
  message: string;
}

export interface CfApiErrorInit {
  code: CfErrorCode;
  /** HTTP status, or 0 when no response was received. */
  status: number;
  cfErrors?: CfMessage[];
  /** Operation name, e.g. `listZones`. */
  operation: string;
  /** Token permissions the failed operation needs (E12); set only for `missing_permission`. */
  missingPermissions?: string[];
  attempts?: number;
}

const HINTS: Record<CfErrorCode, (e: CfApiError) => string> = {
  invalid_token: () =>
    "The Cloudflare API token is invalid, expired or revoked. Create a new token and run `wrangler secret put CF_API_TOKEN`.",
  missing_permission: (e) =>
    `Add ${e.missingPermissions.map((p) => `"${p}"`).join(" and ")} to the API token (and include this zone/account in its resources).`,
  rate_limited: () => "Cloudflare is rate limiting this account. Wait a minute and try again.",
  cloudflare_unavailable: () => "Cloudflare returned a server error. Try again shortly.",
  cloudflare_unreachable: () => "Could not reach the Cloudflare API. Check connectivity and try again.",
  not_found: () => "Cloudflare does not know this resource. It may have been deleted already.",
  conflict: () => "Cloudflare reports that this resource (for example a DNS record or Custom Domain for the hostname) already exists.",
  custom_hostnames_not_enabled: () =>
    "Enable Custom Hostnames on the host zone first: Cloudflare dashboard > the zone > SSL/TLS > Custom Hostnames > Enable (Cloudflare asks for payment details; the first 100 hostnames are free).",
  custom_hostnames_quota: () => "The host zone has used up its custom hostname quota. Delete hostnames you no longer use or raise the quota in Cloudflare.",
  hostname_rejected: () =>
    "Cloudflare does not accept this hostname for a custom hostname (for example example.com / example.net / example.org, reserved names, IP addresses or names that are too long). Use your real domain.",
  cloudflare_error: () => "Cloudflare rejected the request; see the message for details.",
  unexpected_response: () => "Cloudflare returned a response this client does not understand.",
};

/** Error raised by `CfClient`. Never contains the API token. */
export class CfApiError extends Error {
  readonly code: CfErrorCode;
  readonly status: number;
  readonly cfErrors: CfMessage[];
  readonly operation: string;
  readonly missingPermissions: string[];
  readonly attempts: number;

  constructor(init: CfApiErrorInit) {
    const detail = (init.cfErrors ?? []).map((e) => e.message).filter(Boolean).join("; ");
    super(detail || `Cloudflare ${init.operation} failed (${init.code}, status ${init.status})`);
    this.name = "CfApiError";
    this.code = init.code;
    this.status = init.status;
    this.cfErrors = init.cfErrors ?? [];
    this.operation = init.operation;
    this.missingPermissions = init.missingPermissions ?? [];
    this.attempts = init.attempts ?? 1;
  }

  /** True when the failure is a token that lacks a permission (E12). */
  get isMissingPermission(): boolean {
    return this.code === "missing_permission";
  }

  /** Map to the `{ code, message, hint }` body used by the admin API. */
  toApiError(): ApiErrorShape {
    return { code: this.code, message: this.message, hint: HINTS[this.code](this) };
  }
}
