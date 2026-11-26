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
  dnsRecords?: Array<{ zoneId: string; name: string; type?: string }>;
}

interface Failure {
  status: number;
  message?: string | undefined;
  /** Only fail calls whose JSON body satisfies this. */
  when?: ((body: unknown) => boolean) | undefined;
  /** Fail this many matching calls, then behave normally. Default: always. */
  times?: number | undefined;
}

export interface FailOptions {
  when?: (body: unknown) => boolean;
  times?: number;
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
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  authorization: string | null;
}

const ok = (result: unknown): Response => Response.json({ success: true, errors: [], messages: [], result });
const fail = (status: number, message: string): Response =>
  Response.json({ success: false, errors: [{ code: 1000 + status, message }], messages: [], result: null }, { status });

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
  const dnsRecords: FakeDnsRecord[] = (config.dnsRecords ?? []).map((r, i) => ({ id: `dns-seed-${i}`, zoneId: r.zoneId, type: r.type ?? "A", name: r.name }));
  let sequence = 0;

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
      return fail(failure.status, failure.message ?? "Forced failure");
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
        return ok(dnsRecords.filter((r) => r.zoneId === zone.id && (name === null || r.name === name)).map(({ id, type, name: n }) => ({ id, type, name: n })));
      }
      if (method === "GET" && rest === "/workers/routes") return ok([]);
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
      const failure: Failure = { status, message, when: options.when, times: options.times };
      const key = `${method} ${path}`;
      failures.set(key, options.when || options.times !== undefined ? [...(failures.get(key) ?? []), failure] : [failure]);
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
    removeZone(id: string): void {
      zones = zones.filter((z) => z.id !== id);
    },
    setTokenStatus(status: string): void {
      tokenStatus = status;
    },
    echOf: (id: string) => ech.get(id) ?? "on",
    callsTo: (method: string, pathPrefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(pathPrefix)),
  };
}
