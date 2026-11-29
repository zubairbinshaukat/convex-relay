import { CfApiError, type CfErrorCode, type CfMessage } from "./errors.js";
import {
  accountSchema,
  customHostnameSchema,
  dnsRecordSchema,
  envelopeSchema,
  echSettingSchema,
  fallbackOriginSchema,
  tokenVerifySchema,
  validationRecordSchema,
  workersDomainSchema,
  workersRouteSchema,
  zoneSchema,
  type Account,
  type CreateCustomHostnameInput,
  type CreateWorkersRouteInput,
  type CustomHostname,
  type CustomHostnameValidationRecord,
  type DcvMethod,
  type DnsRecord,
  type EchValue,
  type FallbackOrigin,
  type PutWorkersDomainInput,
  type TokenStatus,
  type WorkersDomain,
  type WorkersRoute,
  type Zone,
} from "./schemas.js";
import { z } from "zod";

const DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";

/** Token permission names as shown in the Cloudflare dashboard (E12). */
export const PERMISSIONS = {
  zoneRead: "Zone > Zone > Read",
  zoneSettingsRead: "Zone > Zone Settings > Read",
  zoneSettingsEdit: "Zone > Zone Settings > Edit",
  workersScriptsRead: "Account > Workers Scripts > Read",
  workersScriptsEdit: "Account > Workers Scripts > Edit",
  workersRoutesEdit: "Zone > Workers Routes > Edit",
  dnsEdit: "Zone > DNS > Edit",
  accountSettingsRead: "Account > Account Settings > Read",
  /** Needed for external domains (Mode B): custom hostnames and the fallback origin (API name: "SSL and Certificates Write"). */
  sslEdit: "Zone > SSL and Certificates > Edit",
} as const;

export interface CfClientOptions {
  apiToken: string;
  accountId: string;
  /** Override for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Override for tests. Defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** Total tries per call including the first (E13). Default 3. */
  maxAttempts?: number;
  /** Per-request timeout. Default 15 000 ms. */
  timeoutMs?: number;
  /** Returns a number in [0, 1); used for backoff jitter. */
  random?: () => number;
  baseUrl?: string;
}

interface RequestSpec {
  operation: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** Permissions the operation needs; reported when Cloudflare answers 403 (E12). */
  permissions?: string[];
}

interface Parsed {
  result: unknown;
  resultInfo: { page?: number | undefined; per_page?: number | undefined; total_pages?: number | undefined } | undefined;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Backoff base 250 ms, doubling, capped at 4 s; a `Retry-After` header (seconds, max 10) wins. */
function backoffMs(attempt: number, retryAfter: string | null, random: () => number): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 10) * 1000;
  const base = Math.min(4000, 250 * 2 ** (attempt - 1));
  return Math.round(base / 2 + random() * (base / 2));
}

function classify(status: number, errors: CfMessage[]): CfErrorCode {
  const text = errors.map((e) => e.message).join(" ");
  const codes = errors.map((e) => e.code);
  // Cloudflare for SaaS error codes (https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/reference/status-codes/custom-hostnames/).
  // The HTTP status is part of the match so an unrelated 404 that happens to carry code 1404 is not misread.
  if (status === 403 && codes.includes(1404)) return "custom_hostnames_not_enabled";
  if (status === 403 && codes.includes(1405)) return "custom_hostnames_quota";
  if (status === 400 && codes.some((c) => (c >= 1407 && c <= 1411) || c === 1469)) return "hostname_rejected";
  if (status === 409 && codes.includes(1406)) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "cloudflare_unavailable";
  if (status === 401) return "invalid_token";
  if (status === 403) return /invalid.*token|token.*(expired|revoked)/i.test(text) ? "invalid_token" : "missing_permission";
  if (status === 404) return "not_found";
  // The Workers Custom Domain API reports an existing record / attachment for the hostname this way.
  if (status === 409 || (status === 400 && /already (has|have|exists?|in use|attached)|externally managed|override_existing/i.test(text))) {
    return "conflict";
  }
  return "cloudflare_error";
}

/**
 * The single typed entry point to the Cloudflare API (N4). Retries 429, 5xx and network
 * failures with backoff (3 tries by default, E13), maps failures to `CfApiError`, and
 * reports which token permissions an operation needs when Cloudflare answers 403 (E12).
 */
export class CfClient {
  readonly #token: string;
  readonly #accountId: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #maxAttempts: number;
  readonly #timeoutMs: number;
  readonly #random: () => number;
  readonly #baseUrl: string;

  constructor(options: CfClientOptions) {
    this.#token = options.apiToken;
    this.#accountId = options.accountId;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#sleep = options.sleep ?? defaultSleep;
    this.#maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#random = options.random ?? Math.random;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  /** `GET /user/tokens/verify`. */
  async verifyToken(): Promise<TokenStatus> {
    const { result } = await this.#request({ operation: "verifyToken", method: "GET", path: "/user/tokens/verify" });
    return this.#parse("verifyToken", tokenVerifySchema, result);
  }

  /** `GET /zones`, following pagination. */
  async listZones(): Promise<Zone[]> {
    const zones: Zone[] = [];
    for (let page = 1; page <= 50; page++) {
      const { result, resultInfo } = await this.#request({
        operation: "listZones",
        method: "GET",
        path: "/zones",
        query: { per_page: "50", page: String(page) },
        permissions: [PERMISSIONS.zoneRead],
      });
      for (const z of this.#parse("listZones", zoneSchema.array(), result)) {
        zones.push({ id: z.id, name: z.name, status: z.status, accountId: z.account?.id ?? null });
      }
      if (page >= (resultInfo?.total_pages ?? 1)) break;
    }
    return zones;
  }

  /** `GET /zones/{zoneId}`. */
  async getZone(zoneId: string): Promise<Zone> {
    const { result } = await this.#request({
      operation: "getZone",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}`,
      permissions: [PERMISSIONS.zoneRead],
    });
    const z = this.#parse("getZone", zoneSchema, result);
    return { id: z.id, name: z.name, status: z.status, accountId: z.account?.id ?? null };
  }

  /** `GET /accounts/{accountId}`: succeeds when the token can read account settings. */
  async getAccount(): Promise<Account> {
    const { result } = await this.#request({
      operation: "getAccount",
      method: "GET",
      path: `/accounts/${encodeURIComponent(this.#accountId)}`,
      permissions: [PERMISSIONS.accountSettingsRead],
    });
    const a = this.#parse("getAccount", accountSchema, result);
    return { id: a.id, name: a.name ?? null };
  }

  /**
   * Read-only probe: `GET /zones/{zoneId}/dns_records?per_page=1`. Succeeds when the token can at
   * least read DNS, which is the closest side-effect-free check for "DNS > Edit" (E12).
   */
  async probeDnsAccess(zoneId: string): Promise<void> {
    await this.#request({
      operation: "probeDnsAccess",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      query: { per_page: "1" },
      permissions: [PERMISSIONS.dnsEdit],
    });
  }

  /** Read-only probe: `GET /zones/{zoneId}/workers/routes`, the side-effect-free check for "Workers Routes > Edit" (E12). */
  async probeWorkersRoutesAccess(zoneId: string): Promise<void> {
    await this.#request({
      operation: "probeWorkersRoutesAccess",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/workers/routes`,
      permissions: [PERMISSIONS.workersRoutesEdit],
    });
  }

  /** `GET /zones/{zoneId}/settings/ech`. */
  async getEch(zoneId: string): Promise<EchValue> {
    const { result } = await this.#request({
      operation: "getEch",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/settings/ech`,
      permissions: [PERMISSIONS.zoneSettingsRead],
    });
    return this.#parse("getEch", echSettingSchema, result).value;
  }

  /** `PATCH /zones/{zoneId}/settings/ech`. Returns the value Cloudflare reports afterwards. */
  async setEch(zoneId: string, value: EchValue): Promise<EchValue> {
    const { result } = await this.#request({
      operation: "setEch",
      method: "PATCH",
      path: `/zones/${encodeURIComponent(zoneId)}/settings/ech`,
      body: { value },
      permissions: [PERMISSIONS.zoneSettingsEdit],
    });
    return this.#parse("setEch", echSettingSchema, result).value;
  }

  /** `GET /accounts/{accountId}/workers/domains`. */
  async listWorkersDomains(): Promise<WorkersDomain[]> {
    const { result } = await this.#request({
      operation: "listWorkersDomains",
      method: "GET",
      path: `/accounts/${encodeURIComponent(this.#accountId)}/workers/domains`,
      permissions: [PERMISSIONS.workersScriptsRead],
    });
    return this.#parse("listWorkersDomains", workersDomainSchema.array(), result).map(toWorkersDomain);
  }

  /** `GET /accounts/{accountId}/workers/domains/{domainId}`. Throws `not_found` when the Custom Domain no longer exists. */
  async getWorkersDomain(domainId: string): Promise<WorkersDomain> {
    const { result } = await this.#request({
      operation: "getWorkersDomain",
      method: "GET",
      path: `/accounts/${encodeURIComponent(this.#accountId)}/workers/domains/${encodeURIComponent(domainId)}`,
      permissions: [PERMISSIONS.workersScriptsRead],
    });
    return toWorkersDomain(this.#parse("getWorkersDomain", workersDomainSchema, result));
  }

  /** Read-only: `GET /zones/{zoneId}/dns_records?name=...` (exact name match), for the "hostname already has a record" check (E3). */
  async listDnsRecords(input: { zoneId: string; name: string }): Promise<DnsRecord[]> {
    const { result } = await this.#request({
      operation: "listDnsRecords",
      method: "GET",
      path: `/zones/${encodeURIComponent(input.zoneId)}/dns_records`,
      query: { name: input.name, per_page: "10" },
      permissions: [PERMISSIONS.dnsEdit],
    });
    return this.#parse("listDnsRecords", dnsRecordSchema.array(), result).map((r) => ({
      id: r.id,
      type: r.type,
      name: r.name,
      content: r.content ?? null,
      proxied: r.proxied ?? null,
    }));
  }

  /** `PUT /accounts/{accountId}/workers/domains`: attach a hostname to a Worker as a Custom Domain. */
  async putWorkersDomain(input: PutWorkersDomainInput): Promise<WorkersDomain> {
    const { result } = await this.#request({
      operation: "putWorkersDomain",
      method: "PUT",
      path: `/accounts/${encodeURIComponent(this.#accountId)}/workers/domains`,
      body: { hostname: input.hostname, service: input.service, zone_id: input.zoneId, environment: "production" },
      permissions: [PERMISSIONS.workersScriptsEdit, PERMISSIONS.workersRoutesEdit, PERMISSIONS.dnsEdit],
    });
    return toWorkersDomain(this.#parse("putWorkersDomain", workersDomainSchema, result));
  }

  /**
   * `PUT /accounts/{accountId}/workers/scripts/{scriptName}/secrets {name, text, type: "secret_text"}`: sets one secret
   * binding of a Worker and leaves every other binding alone. Cloudflare creates and deploys a new Worker version for it.
   * The answer (which can echo the value) is checked for success only and never returned.
   */
  async putWorkerSecret(scriptName: string, input: { name: string; text: string }): Promise<void> {
    await this.#request({
      operation: "putWorkerSecret",
      method: "PUT",
      path: `/accounts/${encodeURIComponent(this.#accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/secrets`,
      body: { name: input.name, text: input.text, type: "secret_text" },
      permissions: [PERMISSIONS.workersScriptsEdit],
    });
  }

  /** `DELETE /accounts/{accountId}/workers/domains/{domainId}`. */
  async deleteWorkersDomain(domainId: string): Promise<void> {
    await this.#request({
      operation: "deleteWorkersDomain",
      method: "DELETE",
      path: `/accounts/${encodeURIComponent(this.#accountId)}/workers/domains/${encodeURIComponent(domainId)}`,
      permissions: [PERMISSIONS.workersScriptsEdit, PERMISSIONS.workersRoutesEdit, PERMISSIONS.dnsEdit],
    });
  }

  // -- Cloudflare for SaaS: custom hostnames and fallback origin (Mode B) --------------------------------------

  /**
   * `POST /zones/{zoneId}/custom_hostnames`. The response may not carry `validation_records` yet; read the
   * hostname again later (`getCustomHostname`). Hostnames over 64 characters need Cloudflare branding.
   */
  async createCustomHostname(input: CreateCustomHostnameInput): Promise<CustomHostname> {
    const { result } = await this.#request({
      operation: "createCustomHostname",
      method: "POST",
      path: `/zones/${encodeURIComponent(input.zoneId)}/custom_hostnames`,
      body: {
        hostname: input.hostname,
        ssl: { method: input.method, type: "dv", ...(input.hostname.length > 64 ? { cloudflare_branding: true } : {}) },
      },
      permissions: [PERMISSIONS.sslEdit],
    });
    return toCustomHostname(this.#parse("createCustomHostname", customHostnameSchema, result));
  }

  /** `GET /zones/{zoneId}/custom_hostnames/{id}`. Throws `not_found` when it no longer exists. */
  async getCustomHostname(zoneId: string, id: string): Promise<CustomHostname> {
    const { result } = await this.#request({
      operation: "getCustomHostname",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(id)}`,
      permissions: [PERMISSIONS.sslEdit],
    });
    return toCustomHostname(this.#parse("getCustomHostname", customHostnameSchema, result));
  }

  /** `GET /zones/{zoneId}/custom_hostnames` (one page). `hostname` filters server-side; callers still compare the answer. */
  async listCustomHostnames(zoneId: string, options: { hostname?: string; perPage?: number } = {}): Promise<CustomHostname[]> {
    const { result } = await this.#request({
      operation: "listCustomHostnames",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames`,
      query: { per_page: String(options.perPage ?? 20), ...(options.hostname === undefined ? {} : { hostname: options.hostname }) },
      permissions: [PERMISSIONS.sslEdit],
    });
    return this.#parse("listCustomHostnames", customHostnameSchema.array(), result).map(toCustomHostname);
  }

  /** The custom hostname with exactly this name, or `null`. The filter is not trusted: the name is compared here. */
  async findCustomHostname(zoneId: string, hostname: string): Promise<CustomHostname | null> {
    const wanted = hostname.toLowerCase();
    return (await this.listCustomHostnames(zoneId, { hostname })).find((h) => h.hostname.toLowerCase() === wanted) ?? null;
  }

  /**
   * `PATCH /zones/{zoneId}/custom_hostnames/{id}` with the same `ssl.method` / `ssl.type` as the create: restarts
   * validation (a Moved hostname goes back to Pending, the retry schedule starts over). Cloudflare answers 202.
   */
  async refreshCustomHostname(zoneId: string, id: string, method: DcvMethod): Promise<CustomHostname> {
    const { result } = await this.#request({
      operation: "refreshCustomHostname",
      method: "PATCH",
      path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(id)}`,
      body: { ssl: { method, type: "dv" } },
      permissions: [PERMISSIONS.sslEdit],
    });
    return toCustomHostname(this.#parse("refreshCustomHostname", customHostnameSchema, result));
  }

  /** `DELETE /zones/{zoneId}/custom_hostnames/{id}`: also removes the certificates. */
  async deleteCustomHostname(zoneId: string, id: string): Promise<void> {
    await this.#request({
      operation: "deleteCustomHostname",
      method: "DELETE",
      path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(id)}`,
      permissions: [PERMISSIONS.sslEdit],
    });
  }

  /**
   * Read-only probe for "SSL and Certificates" access and for "Custom Hostnames is enabled": a one-item list.
   * `custom_hostnames_not_enabled` (403 / 1404) is thrown as is, so callers can tell it from a missing permission.
   */
  async probeSslAccess(zoneId: string): Promise<void> {
    await this.listCustomHostnames(zoneId, { perPage: 5 });
  }

  /** `GET /zones/{zoneId}/custom_hostnames/fallback_origin`; `null` when none is set. */
  async getFallbackOrigin(zoneId: string): Promise<FallbackOrigin | null> {
    let result: unknown;
    try {
      ({ result } = await this.#request({
        operation: "getFallbackOrigin",
        method: "GET",
        path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`,
        permissions: [PERMISSIONS.sslEdit],
      }));
    } catch (error) {
      if (error instanceof CfApiError && error.code === "not_found") return null;
      throw error;
    }
    const parsed = this.#parse("getFallbackOrigin", fallbackOriginSchema, result);
    return parsed.origin ? { origin: parsed.origin, status: parsed.status ?? "unknown", errors: parsed.errors ?? [] } : null;
  }

  /**
   * `PUT /zones/{zoneId}/custom_hostnames/fallback_origin`. Part of the typed client but deliberately not wired to any
   * admin endpoint: the one-time host zone setup stays an owner action (see README, "External domains").
   */
  async setFallbackOrigin(zoneId: string, origin: string): Promise<FallbackOrigin> {
    const { result } = await this.#request({
      operation: "setFallbackOrigin",
      method: "PUT",
      path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`,
      body: { origin },
      permissions: [PERMISSIONS.sslEdit],
    });
    const parsed = this.#parse("setFallbackOrigin", fallbackOriginSchema, result);
    return { origin: parsed.origin ?? origin, status: parsed.status ?? "unknown", errors: parsed.errors ?? [] };
  }

  /** `DELETE /zones/{zoneId}/custom_hostnames/fallback_origin`. Not wired to the admin API either. */
  async deleteFallbackOrigin(zoneId: string): Promise<void> {
    await this.#request({
      operation: "deleteFallbackOrigin",
      method: "DELETE",
      path: `/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`,
      permissions: [PERMISSIONS.sslEdit],
    });
  }

  /** Read-only: `GET /zones/{zoneId}/workers/routes`. */
  async listWorkersRoutes(zoneId: string): Promise<WorkersRoute[]> {
    const { result } = await this.#request({
      operation: "listWorkersRoutes",
      method: "GET",
      path: `/zones/${encodeURIComponent(zoneId)}/workers/routes`,
      permissions: [PERMISSIONS.workersRoutesEdit],
    });
    return this.#parse("listWorkersRoutes", workersRouteSchema.array(), result).map((r) => ({ id: r.id, pattern: r.pattern, script: r.script ?? null }));
  }

  /**
   * `POST /zones/{zoneId}/workers/routes {pattern, script}`. A pattern Cloudflare refuses (outside the zone, invalid, already
   * taken) is a 4xx `cloudflare_error` / `conflict`; callers tell those apart from a missing permission.
   */
  async createWorkersRoute(input: CreateWorkersRouteInput): Promise<WorkersRoute> {
    const { result } = await this.#request({
      operation: "createWorkersRoute",
      method: "POST",
      path: `/zones/${encodeURIComponent(input.zoneId)}/workers/routes`,
      body: { pattern: input.pattern, script: input.script },
      permissions: [PERMISSIONS.workersRoutesEdit],
    });
    const r = this.#parse("createWorkersRoute", workersRouteSchema, result);
    return { id: r.id, pattern: r.pattern ?? input.pattern, script: r.script ?? input.script };
  }

  /** `DELETE /zones/{zoneId}/workers/routes/{routeId}`. Throws `not_found` when it is already gone. */
  async deleteWorkersRoute(zoneId: string, routeId: string): Promise<void> {
    await this.#request({
      operation: "deleteWorkersRoute",
      method: "DELETE",
      path: `/zones/${encodeURIComponent(zoneId)}/workers/routes/${encodeURIComponent(routeId)}`,
      permissions: [PERMISSIONS.workersRoutesEdit],
    });
  }

  #parse<T>(operation: string, schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new CfApiError({
        code: "unexpected_response",
        status: 200,
        operation,
        cfErrors: [{ code: 0, message: `Unexpected ${operation} response shape.` }],
      });
    }
    return parsed.data;
  }

  async #request(spec: RequestSpec): Promise<Parsed> {
    const url = new URL(this.#baseUrl + spec.path);
    for (const [k, v] of Object.entries(spec.query ?? {})) url.searchParams.set(k, v);

    let last: CfApiError | undefined;
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt++) {
      let retryAfter: string | null = null;
      try {
        const response = await this.#fetch(url.toString(), {
          method: spec.method,
          headers: {
            authorization: `Bearer ${this.#token}`,
            ...(spec.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        retryAfter = response.headers.get("retry-after");
        const outcome = await this.#readResponse(spec, response, attempt);
        if (outcome instanceof CfApiError) {
          last = outcome;
        } else {
          return outcome;
        }
      } catch (error) {
        if (error instanceof CfApiError) throw error;
        // fetch() itself failed (DNS, TLS, reset, timeout): worth retrying.
        last = new CfApiError({
          code: "cloudflare_unreachable",
          status: 0,
          operation: spec.operation,
          attempts: attempt,
          cfErrors: [{ code: 0, message: "Could not reach the Cloudflare API." }],
        });
      }
      const retryable = last.code === "rate_limited" || last.code === "cloudflare_unavailable" || last.code === "cloudflare_unreachable";
      if (!retryable || attempt === this.#maxAttempts) throw last;
      await this.#sleep(backoffMs(attempt, retryAfter, this.#random));
    }
    /* c8 ignore next */
    throw last ?? new Error("unreachable");
  }

  /** Returns the parsed envelope, or a `CfApiError` (returned, not thrown, so the caller can decide to retry). */
  async #readResponse(spec: RequestSpec, response: Response, attempt: number): Promise<Parsed | CfApiError> {
    let json: unknown = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    const envelope = envelopeSchema.safeParse(json);
    const cfErrors = envelope.success ? envelope.data.errors : [];

    if (!response.ok || (envelope.success && !envelope.data.success)) {
      const status = response.status;
      const code = classify(status, cfErrors);
      return new CfApiError({
        code,
        status,
        operation: spec.operation,
        cfErrors,
        attempts: attempt,
        ...(code === "missing_permission" ? { missingPermissions: spec.permissions ?? [] } : {}),
      });
    }
    if (!envelope.success) {
      return new CfApiError({
        code: "unexpected_response",
        status: response.status,
        operation: spec.operation,
        attempts: attempt,
        cfErrors: [{ code: 0, message: "Response was not a Cloudflare API envelope." }],
      });
    }
    return { result: envelope.data.result, resultInfo: envelope.data.result_info };
  }
}

const toValidationRecord = (r: z.infer<typeof validationRecordSchema>): CustomHostnameValidationRecord => ({
  status: r.status ?? null,
  txtName: r.txt_name ?? null,
  txtValue: r.txt_value ?? null,
  httpUrl: r.http_url ?? null,
  httpBody: r.http_body ?? null,
  cname: r.cname ?? null,
  cnameTarget: r.cname_target ?? null,
});

function toCustomHostname(h: z.infer<typeof customHostnameSchema>): CustomHostname {
  const ssl = h.ssl;
  const owner = h.ownership_verification;
  return {
    id: h.id,
    hostname: h.hostname,
    status: h.status ?? null,
    verificationErrors: h.verification_errors ?? [],
    createdAt: h.created_at ?? null,
    ownershipVerification: owner?.name && owner.value ? { name: owner.name, value: owner.value } : null,
    ssl: ssl
      ? {
          status: ssl.status ?? null,
          method: ssl.method ?? null,
          type: ssl.type ?? null,
          certificateAuthority: ssl.certificate_authority ?? null,
          validationErrors: (ssl.validation_errors ?? []).map((e) => e.message ?? "").filter((m) => m !== ""),
          validationRecords: (ssl.validation_records ?? []).map(toValidationRecord),
          dcvDelegationRecords: (ssl.dcv_delegation_records ?? []).map(toValidationRecord),
        }
      : null,
  };
}

function toWorkersDomain(d: z.infer<typeof workersDomainSchema>): WorkersDomain {
  return {
    id: d.id,
    hostname: d.hostname,
    service: d.service,
    zoneId: d.zone_id,
    zoneName: d.zone_name ?? null,
    environment: d.environment ?? null,
  };
}
