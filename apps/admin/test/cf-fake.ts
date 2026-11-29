import { vi } from "vitest";
import { createCfClient, type Deps } from "../src/cloudflare.js";

export interface FakeZone {
  id: string;
  name: string;
  status?: string;
}

export interface FakeCfConfig {
  zones?: FakeZone[];
  /** ECH value per zone id; zones not listed default to "on". */
  ech?: Record<string, "on" | "off">;
  tokenStatus?: string;
  /** DNS records that exist before the test starts (E3). */
  dnsRecords?: Array<{ zoneId: string; name: string; type?: string; content?: string; proxied?: boolean }>;
  /** Workers routes that exist before the test starts (Mode B setup check). */
  routes?: Array<{ zoneId: string; pattern: string; script: string | null }>;
}

interface Failure {
  status: number;
  message?: string | undefined;
  /** Cloudflare API error code in the envelope; defaults to 1000 + status. */
  code?: number | undefined;
  /** Only fail calls whose JSON body satisfies this. */
  when?: ((body: unknown) => boolean) | undefined;
  /** Fail this many matching calls, then behave normally. Default: always. */
  times?: number | undefined;
}

export interface FailOptions {
  when?: (body: unknown) => boolean;
  times?: number;
  /** Cloudflare API error code, e.g. 1404 (Custom Hostnames not enabled). */
  code?: number;
}

export interface FakeWorkersDomain {
  id: string;
  hostname: string;
  service: string;
  zone_id: string;
  zone_name: string;
}

interface FakeDnsRecord {
  id: string;
  zoneId: string;
  type: string;
  name: string;
  content?: string | undefined;
  proxied?: boolean | undefined;
}

export interface FakeValidationRecord {
  status?: string;
  txt_name?: string;
  txt_value?: string;
  http_url?: string;
  http_body?: string;
  cname?: string;
  cname_target?: string;
}

/** A Cloudflare for SaaS custom hostname as the fake stores it (field names are the API's). */
export interface FakeCustomHostname {
  id: string;
  zoneId: string;
  hostname: string;
  status: string;
  verification_errors: string[];
  created_at: string;
  ownership_verification: { type: "txt"; name: string; value: string };
  ssl: {
    id: string;
    status: string;
    method: string;
    type: string;
    validation_errors: Array<{ message: string }>;
    validation_records: FakeValidationRecord[];
    dcv_delegation_records: FakeValidationRecord[];
  };
}

export interface FakeFallbackOrigin {
  origin: string;
  status: string;
  errors: string[];
}

export interface FakeRoute {
  id: string;
  zoneId: string;
  pattern: string;
  script: string | null;
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  authorization: string | null;
}

const ok = (result: unknown): Response => Response.json({ success: true, errors: [], messages: [], result });
const fail = (status: number, message: string, code = 1000 + status): Response =>
  Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });

export const FAKE_TOKEN = "test-cf-api-token-not-real";
export const FAKE_ACCOUNT = "acct-test";

/**
 * A fetch-level fake of the Cloudflare API. The real `CfClient` runs against it, so tests cover
 * request building, envelope parsing and error mapping. Nothing here touches the network.
 */
export function fakeCloudflare(config: FakeCfConfig = {}) {
  let zones = [...(config.zones ?? [])];
  const ech = new Map<string, "on" | "off">(Object.entries(config.ech ?? {}));
  const failures = new Map<string, Failure[]>();
  const calls: RecordedCall[] = [];
  let tokenStatus = config.tokenStatus ?? "active";
  const workersDomains = new Map<string, FakeWorkersDomain>();
  const dnsRecords: FakeDnsRecord[] = (config.dnsRecords ?? []).map((r, i) => ({
    id: `dns-seed-${i}`,
    zoneId: r.zoneId,
    type: r.type ?? "A",
    name: r.name,
    content: r.content,
    proxied: r.proxied,
  }));
  let sequence = 0;
  /** Worker scripts that exist (the relay by default) and the secrets set on them, keyed `<script>/<name>`. */
  const workerScripts = new Set<string>(["relay"]);
  const workerSecrets = new Map<string, string>();

  // Cloudflare for SaaS (Mode B). By default every zone is a fully set up host zone: Custom Hostnames enabled and a
  // fallback origin `saas.<zone>` that is active. Tests break one piece at a time with the setters below.
  const customHostnames = new Map<string, FakeCustomHostname>();
  const saasDisabled = new Set<string>();
  const fallbackOrigins = new Map<string, FakeFallbackOrigin | null>();
  const routes: FakeRoute[] = (config.routes ?? []).map((r, i) => ({ id: `route-seed-${i}`, ...r }));
  /** Refresh (PATCH) calls per custom hostname id, so tests can see the validation restart. */
  const refreshes = new Map<string, number>();
  /** Zones whose Workers route creation answers 400 "pattern must include your zone name" (PRD 3.3.1 fallback). */
  const rejectedPatterns = new Set<string>();
  /** Route ids have their own counter so they do not shift the ids of custom hostnames (`ch-1`, ...). */
  let routeSeq = 0;
  const fallbackOf = (zone: FakeZone): FakeFallbackOrigin | null =>
    fallbackOrigins.has(zone.id) ? (fallbackOrigins.get(zone.id) ?? null) : { origin: `saas.${zone.name}`, status: "active", errors: [] };

  /** What the API returns for a hostname. The create answer (`fresh`) has no validation records yet, like the real API. */
  const publicHostname = (h: FakeCustomHostname, fresh = false) => ({
    id: h.id,
    hostname: h.hostname,
    status: h.status,
    verification_errors: h.verification_errors,
    created_at: h.created_at,
    ownership_verification: h.ownership_verification,
    ownership_verification_http: { http_url: `http://${h.hostname}/.well-known/cf-custom-hostname-challenge/${h.id}`, http_body: h.ownership_verification.value },
    ssl: {
      id: h.ssl.id,
      status: h.ssl.status,
      method: h.ssl.method,
      type: h.ssl.type,
      certificate_authority: "google",
      validation_errors: h.ssl.validation_errors,
      validation_records: fresh ? [] : h.ssl.validation_records,
      dcv_delegation_records: fresh ? [] : h.ssl.dcv_delegation_records,
    },
  });

  /** Fill the records Cloudflare generates asynchronously: TXT tokens for `txt`, the HTTP token for `http`. */
  const fillValidation = (h: FakeCustomHostname): void => {
    if (h.ssl.validation_records.length > 0) return;
    h.ssl.validation_records =
      h.ssl.method === "txt"
        ? [{ status: "pending", txt_name: `_acme-challenge.${h.hostname}`, txt_value: `acme-token-${h.id}` }]
        : [{ status: "pending", http_url: `http://${h.hostname}/.well-known/pki-validation/${h.id}.txt`, http_body: `ca3-${h.id}` }];
    if (h.ssl.method === "txt") h.ssl.dcv_delegation_records = [{ cname: `_acme-challenge.${h.hostname}`, cname_target: `${h.id}.dcv.cloudflare.com` }];
  };

  const zoneBody = (z: FakeZone) => ({ id: z.id, name: z.name, status: z.status ?? "active", account: { id: FAKE_ACCOUNT } });

  const fetchFake = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/client\/v4/, "");
    const headers = new Headers(init?.headers);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, authorization: headers.get("authorization") });

    for (const failure of failures.get(`${method} ${path}`) ?? []) {
      if (failure.when && !failure.when(body)) continue;
      if (failure.times !== undefined) {
        if (failure.times <= 0) continue;
        failure.times -= 1;
      }
      return fail(failure.status, failure.message ?? "Forced failure", failure.code);
    }

    if (method === "GET" && path === "/user/tokens/verify") return ok({ id: "tok1", status: tokenStatus });
    if (method === "GET" && path === "/zones") return ok(zones.map(zoneBody));
    if (method === "GET" && path === `/accounts/${FAKE_ACCOUNT}`) return ok({ id: FAKE_ACCOUNT, name: "Test account" });

    // Workers Custom Domains. Attaching also creates the DNS record, as Cloudflare does.
    const domainsPath = `/accounts/${FAKE_ACCOUNT}/workers/domains`;
    if (method === "GET" && path === domainsPath) return ok([...workersDomains.values()]);
    if (method === "PUT" && path === domainsPath) {
      const input = body as { hostname: string; service: string; zone_id: string };
      const zone = zones.find((z) => z.id === input.zone_id);
      if (!zone) return fail(404, "Zone not found");
      const existing = [...workersDomains.values()].find((d) => d.hostname === input.hostname);
      const domain: FakeWorkersDomain = existing ?? {
        id: `wd-${++sequence}`,
        hostname: input.hostname,
        service: input.service,
        zone_id: zone.id,
        zone_name: zone.name,
      };
      domain.service = input.service;
      workersDomains.set(domain.id, domain);
      if (!existing) dnsRecords.push({ id: `dns-${domain.id}`, zoneId: zone.id, type: "AAAA", name: domain.hostname });
      return ok(domain);
    }
    const domainPath = new RegExp(`^${domainsPath}/([^/]+)$`).exec(path);
    if (domainPath) {
      const domain = workersDomains.get(decodeURIComponent(domainPath[1] as string));
      if (!domain) return fail(404, "Custom domain not found");
      if (method === "GET") return ok(domain);
      if (method === "DELETE") {
        workersDomains.delete(domain.id);
        const at = dnsRecords.findIndex((r) => r.id === `dns-${domain.id}`);
        if (at >= 0) dnsRecords.splice(at, 1);
        return ok({ id: domain.id });
      }
    }

    // Worker secrets. Like Cloudflare, the answer carries the name and type only.
    const secretPath = new RegExp(`^/accounts/${FAKE_ACCOUNT}/workers/scripts/([^/]+)/secrets$`).exec(path);
    if (secretPath && method === "PUT") {
      const input = body as { name?: string; text?: string; type?: string };
      if (typeof input.name !== "string" || typeof input.text !== "string" || input.type !== "secret_text") return fail(400, "Bad secret body", 10013);
      const script = decodeURIComponent(secretPath[1] as string);
      if (!workerScripts.has(script)) return fail(404, "This Worker does not exist on your account", 10007);
      workerSecrets.set(`${script}/${input.name}`, input.text);
      return ok({ name: input.name, type: "secret_text" });
    }

    const zonePath = /^\/zones\/([^/]+)(\/.*)?$/.exec(path);
    if (zonePath) {
      const zone = zones.find((z) => z.id === zonePath[1]);
      if (!zone) return fail(404, "Zone not found");
      const rest = zonePath[2] ?? "";
      if (method === "GET" && rest === "") return ok(zoneBody(zone));
      if (rest === "/settings/ech" && method === "GET") return ok({ id: "ech", value: ech.get(zone.id) ?? "on", editable: true });
      if (rest === "/settings/ech" && method === "PATCH") {
        const value = (JSON.parse(String(init?.body)) as { value: "on" | "off" }).value;
        ech.set(zone.id, value);
        return ok({ id: "ech", value, editable: true });
      }
      if (method === "GET" && rest === "/dns_records") {
        const name = url.searchParams.get("name");
        return ok(
          dnsRecords
            .filter((r) => r.zoneId === zone.id && (name === null || r.name === name))
            .map(({ id, type, name: n, content, proxied }) => ({ id, type, name: n, ...(content === undefined ? {} : { content }), ...(proxied === undefined ? {} : { proxied }) })),
        );
      }
      if (method === "GET" && rest === "/workers/routes") {
        return ok(routes.filter((r) => r.zoneId === zone.id).map((r) => ({ id: r.id, pattern: r.pattern, script: r.script })));
      }
      if (method === "POST" && rest === "/workers/routes") {
        const input = body as { pattern: string; script: string };
        if (rejectedPatterns.has(zone.id)) return fail(400, "Route pattern must include your zone name", 10022);
        if (routes.some((r) => r.zoneId === zone.id && r.pattern === input.pattern)) return fail(400, "Duplicate route: this pattern already exists", 10020);
        const created: FakeRoute = { id: `route-${++routeSeq}`, zoneId: zone.id, pattern: input.pattern, script: input.script };
        routes.push(created);
        return ok({ id: created.id, pattern: created.pattern, script: created.script });
      }
      const routeIdMatch = /^\/workers\/routes\/([^/]+)$/.exec(rest);
      if (routeIdMatch && method === "DELETE") {
        const at = routes.findIndex((r) => r.zoneId === zone.id && r.id === decodeURIComponent(routeIdMatch[1] as string));
        if (at < 0) return fail(404, "Route not found");
        routes.splice(at, 1);
        return ok({ id: routeIdMatch[1] });
      }

      // ---- Cloudflare for SaaS: fallback origin and custom hostnames (API codes: 1404 not enabled, 1406 duplicate, 1436 not found) ----
      if (rest === "/custom_hostnames/fallback_origin") {
        if (saasDisabled.has(zone.id)) return fail(403, "No quota has been allocated for this zone.", 1404);
        if (method === "GET") {
          const fb = fallbackOf(zone);
          return fb ? ok({ origin: fb.origin, status: fb.status, errors: fb.errors, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }) : fail(404, "No fallback origin is set.");
        }
        if (method === "PUT") {
          const origin = (body as { origin: string }).origin;
          fallbackOrigins.set(zone.id, { origin, status: "pending_deployment", errors: [] });
          return ok({ origin, status: "pending_deployment", errors: [] });
        }
        if (method === "DELETE") {
          fallbackOrigins.set(zone.id, null);
          return ok({ id: "fallback" });
        }
      }
      if (rest === "/custom_hostnames" || rest.startsWith("/custom_hostnames/")) {
        if (saasDisabled.has(zone.id)) return fail(403, "No quota has been allocated for this zone.", 1404);
        const idMatch = /^\/custom_hostnames\/([^/]+)$/.exec(rest);
        if (rest === "/custom_hostnames" && method === "GET") {
          const wanted = url.searchParams.get("hostname");
          return ok([...customHostnames.values()].filter((h) => h.zoneId === zone.id && (wanted === null || h.hostname === wanted)).map((h) => publicHostname(h)));
        }
        if (rest === "/custom_hostnames" && method === "POST") {
          const input = body as { hostname: string; ssl?: { method?: string; type?: string; cloudflare_branding?: boolean } };
          if (input.hostname === zone.name) return fail(403, "Custom hostname matches the zone name.", 1403);
          if ([...customHostnames.values()].some((h) => h.zoneId === zone.id && h.hostname === input.hostname)) return fail(409, "Duplicate custom hostname found.", 1406);
          const id = `ch-${++sequence}`;
          const method_ = input.ssl?.method ?? "http";
          const created: FakeCustomHostname = {
            id,
            zoneId: zone.id,
            hostname: input.hostname,
            status: "pending",
            verification_errors: ["custom hostname does not CNAME to this zone."],
            created_at: "2026-11-27T10:00:00.000000Z",
            ownership_verification: { type: "txt", name: `_cf-custom-hostname.${input.hostname}`, value: `own-${id}` },
            ssl: {
              id: `ssl-${id}`,
              status: "initializing",
              method: method_,
              type: input.ssl?.type ?? "dv",
              validation_errors: [],
              validation_records: [],
              dcv_delegation_records: [],
            },
          };
          customHostnames.set(id, created);
          // Like Cloudflare: the validation records are not in the POST answer, a later GET has them.
          return ok(publicHostname(created, true));
        }
        if (idMatch) {
          const found = customHostnames.get(decodeURIComponent(idMatch[1] as string));
          if (!found || found.zoneId !== zone.id) return fail(404, "The custom hostname was not found.", 1436);
          if (method === "GET") {
            if (found.ssl.status === "initializing" && found.ssl.validation_records.length === 0) {
              // The first read after creation: records are generated now.
              found.ssl.status = "pending_validation";
              fillValidation(found);
            }
            return ok(publicHostname(found));
          }
          if (method === "PATCH") {
            refreshes.set(found.id, (refreshes.get(found.id) ?? 0) + 1);
            if (found.status === "moved" || found.status === "deleted") found.status = "pending";
            return ok(publicHostname(found));
          }
          if (method === "DELETE") {
            customHostnames.delete(found.id);
            return ok({ id: found.id });
          }
        }
      }
    }
    return fail(404, `Unmocked Cloudflare call: ${method} ${path}`);
  });

  return {
    fetch: fetchFake,
    calls,
    /** Deps to pass to `call(..., { deps })`: the real client, backed by this fake. */
    deps(): Partial<Deps> {
      return { cfClient: (env) => createCfClient(env, { fetch: fetchFake, sleep: async () => {} }) };
    },
    /**
     * Make one exact call fail, e.g. `failOn("GET", "/zones/abc/settings/ech", 403)`. Without options the
     * rule is permanent and replaces an earlier one; with `when` (body predicate) and/or `times` rules stack.
     * Use non-retryable statuses (400, 403, 409) unless the retry itself is under test.
     */
    failOn(method: string, path: string, status: number, message?: string, options: FailOptions = {}): void {
      const failure: Failure = { status, message, when: options.when, times: options.times, code: options.code };
      const key = `${method} ${path}`;
      failures.set(key, options.when || options.times !== undefined ? [...(failures.get(key) ?? []), failure] : [failure]);
    },
    /** Remove the injected failure rule(s) of one call (so a later retry succeeds). */
    clearFail(method: string, path: string): void {
      failures.delete(`${method} ${path}`);
    },
    /** All Custom Domains currently attached. */
    workersDomains: (): FakeWorkersDomain[] => [...workersDomains.values()],
    /** Attach a Custom Domain directly (test setup); returns it. */
    addWorkersDomain(input: { id: string; hostname: string; zoneId: string; service?: string }): FakeWorkersDomain {
      const zone = zones.find((z) => z.id === input.zoneId);
      const domain: FakeWorkersDomain = { id: input.id, hostname: input.hostname, service: input.service ?? "relay", zone_id: input.zoneId, zone_name: zone?.name ?? "unknown" };
      workersDomains.set(domain.id, domain);
      dnsRecords.push({ id: `dns-${domain.id}`, zoneId: input.zoneId, type: "AAAA", name: input.hostname });
      return domain;
    },
    /** Remove a Custom Domain behind the admin's back (someone deleted it in the dashboard). */
    removeWorkersDomain(id: string): void {
      workersDomains.delete(id);
    },
    dnsRecordNames: (): string[] => dnsRecords.map((r) => r.name),
    // ---- Cloudflare for SaaS controls ----
    /** All custom hostnames, any zone. */
    customHostnames: (): FakeCustomHostname[] => [...customHostnames.values()],
    /** The custom hostname with this exact name (fails the test when there is none). */
    customHostname(hostname: string): FakeCustomHostname {
      const found = [...customHostnames.values()].find((h) => h.hostname === hostname);
      if (!found) throw new Error(`no custom hostname ${hostname} in the fake`);
      return found;
    },
    /** Change what Cloudflare reports for a hostname, e.g. `{ status: "moved" }` or `{ sslStatus: "validation_timed_out" }`. */
    setCustomHostname(
      hostname: string,
      state: { status?: string; sslStatus?: string; verificationErrors?: string[]; validationErrors?: string[]; validationRecords?: FakeValidationRecord[]; method?: string },
    ): FakeCustomHostname {
      const h = this.customHostname(hostname);
      if (state.status !== undefined) h.status = state.status;
      if (state.sslStatus !== undefined) h.ssl.status = state.sslStatus;
      if (state.verificationErrors !== undefined) h.verification_errors = state.verificationErrors;
      if (state.validationErrors !== undefined) h.ssl.validation_errors = state.validationErrors.map((message) => ({ message }));
      if (state.method !== undefined) h.ssl.method = state.method;
      if (state.validationRecords !== undefined) h.ssl.validation_records = state.validationRecords;
      return h;
    },
    /** The owner added the CNAME and Cloudflare validated everything. */
    activateCustomHostname(hostname: string): void {
      const h = this.customHostname(hostname);
      h.status = "active";
      h.verification_errors = [];
      h.ssl.status = "active";
      fillValidation(h);
      h.ssl.validation_records = h.ssl.validation_records.map((r) => ({ ...r, status: "active" }));
    },
    /** How often validation was restarted (PATCH) for this hostname. */
    refreshCount: (hostname: string): number => refreshes.get([...customHostnames.values()].find((h) => h.hostname === hostname)?.id ?? "") ?? 0,
    /** Custom Hostnames not enabled for the zone: every custom hostname call answers 403 / 1404. */
    disableCustomHostnames(zoneId: string): void {
      saasDisabled.add(zoneId);
    },
    /** `null` removes the fallback origin; the default is `saas.<zone>` / active. */
    setFallbackOrigin(zoneId: string, origin: string | null, status = "active", errors: string[] = []): void {
      fallbackOrigins.set(zoneId, origin === null ? null : { origin, status, errors });
    },
    fallbackOriginOf: (zoneId: string): FakeFallbackOrigin | null => {
      const zone = zones.find((z) => z.id === zoneId);
      return zone ? fallbackOf(zone) : null;
    },
    /** The route patterns the fake has for a zone, as [id, pattern, script]. */
    routesOf: (zoneId: string): Array<[string, string, string | null]> => routes.filter((r) => r.zoneId === zoneId).map((r) => [r.id, r.pattern, r.script]),
    /** Cloudflare refuses new Workers route patterns on this zone (400). */
    rejectRoutePatterns(zoneId: string, rejected = true): void {
      if (rejected) rejectedPatterns.add(zoneId);
      else rejectedPatterns.delete(zoneId);
    },
    /** Delete a route behind the admin's back. */
    removeRoute(id: string): void {
      const at = routes.findIndex((r) => r.id === id);
      if (at >= 0) routes.splice(at, 1);
    },
    addRoute(zoneId: string, pattern: string, script: string | null): void {
      routes.push({ id: `route-${++routeSeq}`, zoneId, pattern, script });
    },
    addDnsRecord(input: { zoneId: string; name: string; type: string; content?: string; proxied?: boolean }): void {
      dnsRecords.push({ id: `dns-${++sequence}`, ...input });
    },
    removeZone(id: string): void {
      zones = zones.filter((z) => z.id !== id);
    },
    setTokenStatus(status: string): void {
      tokenStatus = status;
    },
    echOf: (id: string) => ech.get(id) ?? "on",
    /** The value of a Worker secret as Cloudflare would hold it, or `undefined` when it was never set. */
    workerSecret: (script: string, name: string): string | undefined => workerSecrets.get(`${script}/${name}`),
    /** Which Worker scripts exist on the fake account. */
    setWorkerScripts(...names: string[]): void {
      workerScripts.clear();
      for (const n of names) workerScripts.add(n);
    },
    callsTo: (method: string, pathPrefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(pathPrefix)),
  };
}
