import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { DeploymentDeleteResponse, ExternalDomainDto, HostZoneSetupResponse, RouteCheckResponse, RouteDetailResponse } from "@convex-relay/shared";
import { hostZoneSetupResponseSchema, parseExact, routeCheckResponseSchema, routeDetailResponseSchema } from "@convex-relay/shared";
import { fakeCloudflare } from "./cf-fake.js";
import { clearKv, failingDb, failingKv, fetchFor, kvEntries, meter } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { DOMAIN, Z1, Z2, convexUp, insertDomain, insertRoute } from "./seed.js";

/*
 * Mode B (external domains, Cloudflare for SaaS): domains, host zone setup status, create/rollback, delete (E15),
 * check status mapping (E8, E9), the records card, and aliases / primary / group target / import on external routes.
 * Everything runs the real Worker against the fake Cloudflare; nothing touches the network.
 */

const HOST_ZONE = "rulebox.org";
const EXT = "customer-example.dev";
const BASE = `proxy.${EXT}`;
const CLOUD = `quiz.${BASE}`;
const SITE = `quiz-site.${BASE}`;
const KV_CLOUD = '{"target":"https://gallant-civet-568.convex.cloud","v":1}';
const KV_SITE = '{"target":"https://gallant-civet-568.convex.site","v":1}';
const CH = `/zones/${Z1}/custom_hostnames`;
const DAY = 24 * 60 * 60 * 1000;

let cookie: string;
/** The fake Cloudflare that `addExternal` / `ensureExternal` use: the one the test made last with `newFake()`. */
let helperFake: ReturnType<typeof fakeCloudflare> | null = null;
beforeEach(async () => {
  helperFake = null;
  await resetDb();
  await clearKv();
  cookie = await createSession();
  await insertDomain(DOMAIN, HOST_ZONE, Z1);
});

type Fake = ReturnType<typeof fakeCloudflare>;
type CallOptions = NonNullable<Parameters<typeof call>[1]>;
interface ErrorBody {
  error: { code: string; message: string; hint: string; details?: Record<string, unknown> };
}
const errorOf = async (res: Response) => (await json<ErrorBody>(res)).error;

/** Host zone rulebox.org with ECH off, fully set up by default (Custom Hostnames on, fallback origin saas.rulebox.org active). */
const newFake = (extra: Parameters<typeof fakeCloudflare>[0] = {}) =>
  (helperFake = fakeCloudflare({ zones: [{ id: Z1, name: HOST_ZONE }, { id: Z2, name: "other.dev" }], ech: { [Z1]: "off", [Z2]: "on" }, ...extra }));

/** Add the external domain through the API (host zone = rulebox.org). */
async function addExternal(body: Record<string, unknown> = {}): Promise<ExternalDomainDto> {
  const res = await call("/api/external-domains", { body: { name: EXT, hostZoneId: Z1, ...body }, cookie, deps: (helperFake ?? newFake()).deps() });
  if (res.status !== 201) throw new Error(`add external domain failed: ${res.status} ${await res.text()}`);
  return (await json<{ domain: ExternalDomainDto }>(res)).domain;
}

/** The first external domain of the panel: the one already added, or a new one. */
async function ensureExternal(): Promise<ExternalDomainDto> {
  const listed = (await json<{ domains: ExternalDomainDto[] }>(await call("/api/external-domains", { cookie, deps: (helperFake ?? newFake()).deps() }))).domains;
  return listed[0] ?? (await addExternal());
}

const createRoutes = (cf: Fake, domainId: string, body: Record<string, unknown> = {}, extra: CallOptions & { fetch?: typeof fetch } = {}) => {
  const { fetch: fetchMock, ...rest } = extra;
  return call("/api/deployments", {
    body: { domainId, name: "quiz", target: "gallant-civet-568", ...body },
    cookie,
    deps: { ...cf.deps(), fetch: fetchMock ?? convexUp("gallant-civet-568") },
    ...rest,
  });
};

interface Created {
  group: string;
  cloud: { id: string; hostname: string; updatedAt: string };
  site: { id: string; hostname: string; updatedAt: string };
  domain: ExternalDomainDto;
}

async function createOk(cf: Fake, body: Record<string, unknown> = {}): Promise<Created> {
  const domain = await ensureExternal();
  const res = await createRoutes(cf, domain.id, body);
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${await res.text()}`);
  const out = await json<{ group: string; routes: Array<{ id: string; hostname: string; kind: string; updatedAt: string }> }>(res);
  const pick = (kind: string) => {
    const r = out.routes.find((x) => x.kind === kind)!;
    return { id: r.id, hostname: r.hostname, updatedAt: r.updatedAt };
  };
  return { group: out.group, cloud: pick("cloud"), site: pick("site"), domain };
}

const relayOk = (...hosts: string[]) =>
  fetchFor(Object.fromEntries(hosts.map((h) => [`https://${h}/_relay/health`, Response.json({ ok: true, host: h, routed: true })])));

const check = (cf: Fake, id: string, extra: CallOptions & { fetch?: typeof fetch; query?: string } = {}) => {
  const { fetch: fetchMock, query, ...rest } = extra;
  return call(`/api/routes/${id}/check${query ?? ""}`, {
    method: "POST",
    body: {},
    cookie,
    deps: { ...cf.deps(), fetch: fetchMock ?? (async () => Promise.reject(new Error("no relay fetch expected"))) },
    ...rest,
  });
};

const checkOk = async (cf: Fake, id: string, extra: Parameters<typeof check>[2] = {}) => {
  const res = await check(cf, id, extra);
  expect(res.status).toBe(200);
  return parseExact(routeCheckResponseSchema, await res.clone().json()) as RouteCheckResponse;
};

const routeRow = async (id: string) => (await rows<{ status: string; status_detail: string | null; cf_resource_type: string; cf_resource_id: string | null }>("SELECT status, status_detail, cf_resource_type, cf_resource_id FROM routes WHERE id = ?1", id))[0]!;

// ---------------------------------------------------------------------------------------------------------------------
describe("external domains: add, list, remove", () => {
  it("adds a domain with the default proxy base and lists it with its host zone, without calling Cloudflare", async () => {
    const cf = newFake();
    const res = await call("/api/external-domains", { body: { name: " Customer-Example.dev ", hostZoneId: Z1 }, cookie, deps: cf.deps() });
    expect(res.status).toBe(201);
    const { domain } = await json<{ domain: ExternalDomainDto }>(res);
    expect(domain).toMatchObject({ name: EXT, proxyBase: BASE, hostZoneId: Z1, hostZoneName: HOST_ZONE, routeCount: 0 });
    expect(await rows("SELECT name, mode, zone_id, host_zone_id, proxy_base, enabled FROM domains WHERE mode = 'external'")).toEqual([
      { name: EXT, mode: "external", zone_id: null, host_zone_id: Z1, proxy_base: BASE, enabled: 1 },
    ]);
    const list = await call("/api/external-domains", { cookie, deps: cf.deps() });
    expect((await json<{ domains: ExternalDomainDto[] }>(list)).domains).toEqual([domain]);
    // Adding the domain creates its relay route; the list reads the host zone's routes once.
    expect(cf.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /zones/${Z1}/workers/routes`, `GET /zones/${Z1}/workers/routes`]);
    const audit = await rows<{ action: string; result: string; subject: string }>("SELECT action, result, subject FROM audit_log WHERE action = 'external_domain.create'");
    expect(audit).toEqual([{ action: "external_domain.create", result: "ok", subject: EXT }]);
  });

  it("accepts an explicit proxy base inside the domain, and uses a name that starts with proxy. as it is", async () => {
    expect((await addExternal({ proxyBase: `apps.${EXT}` })).proxyBase).toBe(`apps.${EXT}`);
    const second = await addExternal({ name: "proxy.other-example.dev" });
    expect(second.proxyBase).toBe("proxy.other-example.dev");
  });

  it("rejects what cannot work, each with its own code and an explanation (apex / invalid names)", async () => {
    await insertDomain("dom-x", "taken-example.dev", "3".repeat(32));
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ name: "com" }, 400, "invalid_domain"], // one label: no domain, and a CNAME cannot sit at the apex anyway
      [{ name: "203.0.113.7" }, 400, "invalid_domain"],
      [{ name: "not a domain" }, 400, "invalid_domain"],
      [{ name: `-bad.${EXT}` }, 400, "invalid_domain"],
      [{ proxyBase: "proxy.elsewhere.dev" }, 400, "invalid_proxy_base"],
      [{ proxyBase: "bad_name.customer-example.dev" }, 400, "invalid_proxy_base"],
      [{ name: "www.rulebox.org" }, 400, "domain_in_host_zone"],
      [{ name: "rulebox.org" }, 400, "domain_in_host_zone"],
      [{ name: "taken-example.dev" }, 409, "domain_name_taken"],
      [{ hostZoneId: "not-a-zone" }, 400, "invalid_request"],
      [{ hostZoneId: Z2 }, 404, "host_zone_not_found"], // exists at Cloudflare, but not enabled in this panel
      [{ unknown: true }, 400, "invalid_request"],
    ];
    for (const [body, status, code] of cases) {
      const res = await call("/api/external-domains", { body: { name: EXT, hostZoneId: Z1, ...body }, cookie });
      const error = await errorOf(res);
      expect([res.status, error.code], JSON.stringify(body)).toEqual([status, code]);
      expect(error.message.length).toBeGreaterThan(0);
      expect(error.hint.length).toBeGreaterThan(0);
    }
    expect(await rows("SELECT id FROM domains WHERE mode = 'external'")).toEqual([]);
    const apexHint = (await errorOf(await call("/api/external-domains", { body: { name: "com", hostZoneId: Z1 }, cookie }))).hint;
    expect(apexHint).toMatch(/subdomain/i);
    expect(apexHint).toMatch(/CNAME/);
  });

  it("refuses a disabled host zone and a duplicate name; rejections are audited", async () => {
    await env.DB.prepare("UPDATE domains SET enabled = 0 WHERE id = ?1").bind(DOMAIN).run();
    expect(await errorOf(await call("/api/external-domains", { body: { name: EXT, hostZoneId: Z1 }, cookie }))).toMatchObject({ code: "host_zone_disabled" });
    await env.DB.prepare("UPDATE domains SET enabled = 1 WHERE id = ?1").bind(DOMAIN).run();
    await addExternal();
    const again = await call("/api/external-domains", { body: { name: EXT, hostZoneId: Z1 }, cookie });
    expect([again.status, (await errorOf(again)).code]).toEqual([409, "domain_name_taken"]);
    const failed = await rows<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'external_domain.create' AND result = 'error' ORDER BY id");
    expect(failed.map((f) => f.detail)).toEqual(["rejected: host_zone_disabled", "rejected: domain_name_taken"]);
  });

  it("removes a domain only while it has no routes", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const blocked = await call(`/api/external-domains/${created.domain.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(blocked.status).toBe(409);
    expect(await errorOf(blocked)).toMatchObject({ code: "domain_has_routes", details: { routeCount: 2 } });
    expect((await json<{ domains: ExternalDomainDto[] }>(await call("/api/external-domains", { cookie }))).domains[0]!.routeCount).toBe(2);

    expect((await call(`/api/deployments/${created.group}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);
    const ok = await call(`/api/external-domains/${created.domain.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(await json(ok)).toEqual({ deleted: true, id: created.domain.id, name: EXT, routeDeleted: true });
    expect(await rows("SELECT id FROM domains WHERE mode = 'external'")).toEqual([]);
    expect((await call(`/api/external-domains/${created.domain.id}`, { method: "DELETE", cookie })).status).toBe(404);
  });

  it("never removes a Cloudflare zone through the external endpoint", async () => {
    expect((await call(`/api/external-domains/${DOMAIN}`, { method: "DELETE", cookie })).status).toBe(404);
    expect(await rows("SELECT id FROM domains WHERE id = ?1", DOMAIN)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("host zone setup status (PRD F4): read-only, one fix per missing prerequisite", () => {
  /** A fully set up host zone: placeholder record, route for the base, ECH off. */
  const complete = () =>
    newFake({
      dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", content: "100::", proxied: true }],
      routes: [{ zoneId: Z1, pattern: `*.${BASE}/*`, script: "relay" }],
    });

  const setup = async (cf: Fake, path?: string, extra: CallOptions = {}) => {
    // The managed relay route would cover the checks below; these tests set the routes of the host zone themselves.
    if (path === undefined) cf.rejectRoutePatterns(Z1);
    const domain = path === undefined ? await ensureExternal() : null;
    cf.calls.length = 0;
    const res = await call(path ?? `/api/external-domains/${domain!.id}/setup`, { cookie, deps: cf.deps(), env: { RELAY_WORKER_NAME: "relay" }, ...extra });
    return { res, domain, body: res.status === 200 ? (parseExact(hostZoneSetupResponseSchema, await res.clone().json()) as HostZoneSetupResponse) : null };
  };
  const state = (body: HostZoneSetupResponse | null, id: string) => body!.checks.find((c) => c.id === id)!;

  it("is ready when every prerequisite is in place, and only reads", async () => {
    const cf = complete();
    const { body } = await setup(cf);
    expect(body).toMatchObject({ ready: true, hostZoneName: HOST_ZONE, proxyBase: BASE, relayPattern: `*.${BASE}/*`, fallbackOrigin: `saas.${HOST_ZONE}` });
    expect(body!.checks.map((c) => [c.id, c.state])).toEqual([
      ["token_permission", "pass"],
      ["custom_hostnames_enabled", "pass"],
      ["fallback_origin", "pass"],
      ["fallback_record", "pass"],
      ["relay_route", "pass"],
      ["host_zone_ech", "pass"],
    ]);
    expect(cf.calls.every((c) => c.method === "GET")).toBe(true);
    expect(cf.calls.map((c) => c.path).sort()).toEqual(
      [`/zones/${Z1}/custom_hostnames`, `/zones/${Z1}/custom_hostnames/fallback_origin`, `/zones/${Z1}/workers/routes`, `/zones/${Z1}/settings/ech`, `/zones/${Z1}/dns_records`].sort(),
    );
  });

  it("gives the exact steps with the values to type, for this host zone", async () => {
    const { body } = await setup(complete());
    const step = (id: string) => body!.steps.find((s) => s.id === id)!;
    expect(body!.steps.map((s) => s.id)).toEqual(["enable", "dns", "fallback", "route", "ech", "token"]);
    expect(step("dns").values).toEqual([
      { label: "Type", value: "AAAA" },
      { label: "Name", value: "saas" },
      { label: "IPv6 address", value: "100::" },
      { label: "Proxy status", value: "Proxied (orange cloud)" },
    ]);
    expect(step("fallback").values).toEqual([{ label: "Fallback origin", value: `saas.${HOST_ZONE}` }]);
    expect(step("route").values).toEqual([
      { label: "Route", value: `*.${BASE}/*` },
      { label: "Worker", value: "relay" },
      { label: "Zone", value: HOST_ZONE },
    ]);
    expect(step("token").values).toEqual([{ label: "Permission", value: "Zone > SSL and Certificates > Edit" }]);
    expect(step("enable").detail).toMatch(/payment/i);
  });

  it("works before the domain exists (Add form) and checks the base typed there", async () => {
    const cf = complete();
    const { body } = await setup(cf, `/api/external-domains/setup?hostZoneId=${Z1}&proxyBase=${BASE}`);
    expect(body!.ready).toBe(true);
    const other = await setup(complete(), `/api/external-domains/setup?hostZoneId=${Z1}&proxyBase=proxy.elsewhere-example.dev`);
    expect(state(other.body, "relay_route")).toMatchObject({ state: "fail" });
    expect((await call(`/api/external-domains/setup?hostZoneId=${Z1}`, { cookie, deps: cf.deps() })).status).toBe(400);
    expect((await call(`/api/external-domains/setup?hostZoneId=${Z2}&proxyBase=${BASE}`, { cookie, deps: cf.deps() })).status).toBe(404);
  });

  it("Custom Hostnames not enabled: fails with the plain-language fix (and the token itself is fine)", async () => {
    const cf = complete();
    cf.disableCustomHostnames(Z1);
    const { body } = await setup(cf);
    expect(body!.ready).toBe(false);
    expect(state(body, "custom_hostnames_enabled")).toMatchObject({ state: "fail", readme: "external-domains-step-1" });
    expect(state(body, "custom_hostnames_enabled").fix).toMatch(/SSL\/TLS > Custom Hostnames and press Enable/);
    expect(state(body, "token_permission").state).toBe("pass");
    expect(state(body, "fallback_origin").state).toBe("unknown");
  });

  it("token without the SSL permission: names the exact permission", async () => {
    const cf = complete();
    cf.failOn("GET", CH, 403, "Authentication error");
    cf.failOn("GET", `${CH}/fallback_origin`, 403, "Authentication error");
    const { body } = await setup(cf);
    expect(state(body, "token_permission")).toMatchObject({ state: "fail" });
    expect(state(body, "token_permission").detail).toContain("Zone > SSL and Certificates > Edit");
    expect(state(body, "token_permission").fix).toContain("Zone > SSL and Certificates > Edit");
    expect(state(body, "custom_hostnames_enabled").state).toBe("unknown");
    expect(body!.ready).toBe(false);
  });

  it("fallback origin: missing fails, pending warns, deployment timed out fails", async () => {
    const missing = complete();
    missing.setFallbackOrigin(Z1, null);
    const a = (await setup(missing)).body;
    expect(state(a, "fallback_origin")).toMatchObject({ state: "fail", detail: "No fallback origin is set on the host zone." });
    expect(state(a, "fallback_origin").fix).toContain(`saas.${HOST_ZONE}`);
    expect(state(a, "fallback_record").state).toBe("unknown");

    const pending = complete();
    pending.setFallbackOrigin(Z1, `saas.${HOST_ZONE}`, "pending_deployment", ["DNS records are not setup correctly. Origin should be a proxied A/AAAA/CNAME dns record"]);
    const b = (await setup(pending)).body;
    expect(state(b, "fallback_origin")).toMatchObject({ state: "warn" });
    expect(state(b, "fallback_origin").detail).toContain("proxied A/AAAA/CNAME");
    expect(b!.ready).toBe(false);

    const timedOut = complete();
    timedOut.setFallbackOrigin(Z1, `saas.${HOST_ZONE}`, "deployment_timed_out");
    expect(state((await setup(timedOut)).body, "fallback_origin").state).toBe("fail");
  });

  it("placeholder record: missing and not-proxied fail, outside the zone only warns", async () => {
    const none = newFake({ routes: [{ zoneId: Z1, pattern: `*.${BASE}/*`, script: "relay" }] });
    const a = (await setup(none)).body;
    expect(state(a, "fallback_record")).toMatchObject({ state: "fail" });
    expect(state(a, "fallback_record").fix).toMatch(/AAAA.*saas.*100::.*Proxied/);

    const grey = newFake({ dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", content: "100::", proxied: false }], routes: [{ zoneId: Z1, pattern: `*.${BASE}/*`, script: "relay" }] });
    expect(state((await setup(grey)).body, "fallback_record")).toMatchObject({ state: "fail", detail: `saas.${HOST_ZONE} exists but is not proxied.` });

    const elsewhere = complete();
    elsewhere.setFallbackOrigin(Z1, "origin.elsewhere-example.dev");
    expect(state((await setup(elsewhere)).body, "fallback_record").state).toBe("warn");
  });

  it("relay route: missing, bypass route, other Worker, and the accepted patterns", async () => {
    const none = newFake({ dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", proxied: true }] });
    const a = (await setup(none)).body;
    expect(state(a, "relay_route")).toMatchObject({ state: "fail" });
    expect(state(a, "relay_route").fix).toContain(`*.${BASE}/*`);

    const bypass = newFake({
      dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", proxied: true }],
      routes: [{ zoneId: Z1, pattern: "*/*", script: "relay" }, { zoneId: Z1, pattern: `*.${BASE}/*`, script: null }],
    });
    expect(state((await setup(bypass)).body, "relay_route").detail).toContain("no Worker");

    const other = newFake({ dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", proxied: true }], routes: [{ zoneId: Z1, pattern: "*/*", script: "something-else" }] });
    expect(state((await setup(other)).body, "relay_route").detail).toContain('"something-else"');

    for (const pattern of ["*/*", `*.${BASE}/*`, `*${EXT}/*`, `https://*.${BASE}/*`]) {
      const ok = newFake({ dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", proxied: true }], routes: [{ zoneId: Z1, pattern, script: "relay" }] });
      expect(state((await setup(ok)).body, "relay_route").state, pattern).toBe("pass");
    }
  });

  it("per-hostname routes count only when they cover every existing route of the domain", async () => {
    const cf = newFake({ dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", proxied: true }], routes: [{ zoneId: Z1, pattern: `${CLOUD}/*`, script: "relay" }] });
    cf.rejectRoutePatterns(Z1); // no managed wildcard route: only the per-hostname routes below
    const created = await createOk(cf);
    const partial = await call(`/api/external-domains/${created.domain.id}/setup`, { cookie, deps: cf.deps() });
    const body = await json<HostZoneSetupResponse>(partial);
    expect(body.checks.find((c) => c.id === "relay_route")).toMatchObject({ state: "fail" });
    expect(body.checks.find((c) => c.id === "relay_route")!.detail).toContain(SITE);
    cf.addRoute(Z1, `${SITE}/*`, "relay");
    const full = await json<HostZoneSetupResponse>(await call(`/api/external-domains/${created.domain.id}/setup`, { cookie, deps: cf.deps() }));
    expect(full.checks.find((c) => c.id === "relay_route")!.state).toBe("pass");
  });

  it("ECH on for the host zone is a warning with the fix, not a blocker (E10, E24)", async () => {
    const on = newFake({
      ech: { [Z1]: "on" },
      dnsRecords: [{ zoneId: Z1, name: `saas.${HOST_ZONE}`, type: "AAAA", proxied: true }],
      routes: [{ zoneId: Z1, pattern: `*.${BASE}/*`, script: "relay" }],
    });
    const { body } = await setup(on);
    expect(state(body, "host_zone_ech")).toMatchObject({ state: "warn", required: false });
    expect(state(body, "host_zone_ech").detail).toMatch(/CNAME leads to saas\.rulebox\.org/);
    expect(state(body, "host_zone_ech").fix).toContain("Turn off ECH");
    expect(body!.ready).toBe(true);
  });

  it("a Cloudflare failure on one read leaves that check unknown, the others still report", async () => {
    const cf = complete();
    cf.failOn("GET", `/zones/${Z1}/workers/routes`, 500, "boom");
    const { body } = await setup(cf);
    expect(state(body, "relay_route").state).toBe("unknown");
    expect(state(body, "fallback_origin").state).toBe("pass");
    expect(body!.ready).toBe(false);
  });

  it("503 server_misconfigured without a token; 404 for an unknown domain id", async () => {
    const domain = await addExternal();
    const res = await call(`/api/external-domains/${domain.id}/setup`, { cookie, env: { CF_API_TOKEN: "REPLACE_ME" } });
    expect([res.status, (await errorOf(res)).code]).toEqual([503, "server_misconfigured"]);
    expect((await call(`/api/external-domains/nope/setup`, { cookie, deps: complete().deps() })).status).toBe(404);
  });

  it("uses six Cloudflare reads at most (well under the 50-subrequest budget)", async () => {
    const cf = complete();
    const domain = await addExternal();
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const res = await call(`/api/external-domains/${domain.id}/setup`, { cookie, deps: cf.deps(), env: { DB: m.db, RELAY_ROUTES: m.kv, RELAY_WORKER_NAME: "relay" } });
    expect(res.status).toBe(200);
    expect(cf.calls.length).toBe(5);
    expect(m.total() + cf.calls.length).toBeLessThanOrEqual(10);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/deployments on an external domain", () => {
  it("creates custom hostnames, KV keys and rows, status pending_dns, with the HTTP certificate method", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const res = await createRoutes(cf, domain.id, { projectLabel: "Quiz" });
    expect(res.status).toBe(201);
    const body = await json<{ group: string; routes: Array<Record<string, unknown>>; warnings: unknown[]; note: string }>(res);
    expect(body.warnings).toEqual([]);
    expect(body.note).toBe("Live everywhere within about 60 seconds.");
    expect(body.routes.map((r) => [r.kind, r.hostname, r.target, r.status, r.cfResourceType, r.domainName])).toEqual([
      ["cloud", CLOUD, "https://gallant-civet-568.convex.cloud", "pending_dns", "custom_hostname", EXT],
      ["site", SITE, "https://gallant-civet-568.convex.site", "pending_dns", "custom_hostname", EXT],
    ]);
    expect(body.routes.map((r) => r.cfResourceId)).toEqual(["ch-1", "ch-2"]);
    expect(cf.customHostnames().map((h) => [h.hostname, h.zoneId, h.ssl.method, h.ssl.type])).toEqual([
      [CLOUD, Z1, "http", "dv"],
      [SITE, Z1, "http", "dv"],
    ]);
    const posts = cf.callsTo("POST", CH);
    expect(posts.map((p) => p.body)).toEqual([
      { hostname: CLOUD, ssl: { method: "http", type: "dv" } },
      { hostname: SITE, ssl: { method: "http", type: "dv" } },
    ]);
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
    expect(await rows("SELECT hostname, kind, cf_resource_type, cf_resource_id, status, is_primary, domain_id FROM routes ORDER BY kind")).toEqual([
      { hostname: CLOUD, kind: "cloud", cf_resource_type: "custom_hostname", cf_resource_id: "ch-1", status: "pending_dns", is_primary: 1, domain_id: domain.id },
      { hostname: SITE, kind: "site", cf_resource_type: "custom_hostname", cf_resource_id: "ch-2", status: "pending_dns", is_primary: 0, domain_id: domain.id },
    ]);
    // No Workers Custom Domain and no DNS record are created in the host zone for an external hostname.
    expect(cf.workersDomains()).toEqual([]);
    expect(cf.callsTo("PUT", "/accounts")).toEqual([]);
    expect(await rows("SELECT detail FROM audit_log WHERE action = 'deployment.create'")).toEqual([{ detail: expect.stringContaining(`hostnames=${CLOUD},${SITE}`) }]);
  });

  it("creates a single cloud route when the .site route is turned off", async () => {
    const cf = newFake();
    const domain = await addExternal();
    expect((await createRoutes(cf, domain.id, { includeSite: false })).status).toBe(201);
    expect(cf.customHostnames().map((h) => h.hostname)).toEqual([CLOUD]);
  });

  it("uses a branded certificate for hostnames longer than 64 characters", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const name = "a".repeat(44);
    expect((await createRoutes(cf, domain.id, { name, includeSite: false })).status).toBe(201);
    expect(`${name}.${BASE}`.length).toBeGreaterThan(64);
    expect((cf.callsTo("POST", CH)[0]!.body as { ssl: Record<string, unknown> }).ssl).toMatchObject({ cloudflare_branding: true });
  });

  it("validates like Mode A (E1, E2, E4, E5) and creates nothing", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ name: "Bad_Name" }, 400, "invalid_name"],
      [{ name: "-x" }, 400, "invalid_name"],
      [{ target: "https://evil.example.com" }, 400, "invalid_target"],
      [{ name: "a".repeat(60) }, 400, "invalid_name"],
    ];
    for (const [body, status, code] of cases) {
      const res = await createRoutes(cf, domain.id, body);
      expect([res.status, (await errorOf(res)).code], JSON.stringify(body)).toEqual([status, code]);
    }
    expect(cf.customHostnames()).toEqual([]);
    expect(await kvEntries()).toEqual({});
  });

  it("E2: a hostname that is already a route is refused before Cloudflare is touched", async () => {
    const cf = newFake();
    await createOk(cf);
    cf.calls.length = 0;
    const res = await createRoutes(cf, (await addExternalListed()).id);
    expect([res.status, (await errorOf(res)).code]).toEqual([409, "hostname_taken"]);
    expect(cf.callsTo("POST", CH)).toEqual([]);
  });

  it("a host zone without Custom Hostnames answers custom_hostnames_not_enabled and rolls back", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.disableCustomHostnames(Z1);
    const res = await createRoutes(cf, domain.id);
    // The fallback-origin read of the preflight already hits the 403 / 1404.
    expect([res.status, (await errorOf(res)).code]).toEqual([409, "custom_hostnames_not_enabled"]);
    expect((await errorOf(res)).hint).toMatch(/Custom Hostnames > Enable/);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
    expect(await kvEntries()).toEqual({});
  });

  it("no fallback origin: 409 host_zone_not_ready, nothing created", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.setFallbackOrigin(Z1, null);
    const res = await createRoutes(cf, domain.id);
    expect([res.status, (await errorOf(res)).code]).toEqual([409, "host_zone_not_ready"]);
    expect(cf.callsTo("POST", CH)).toEqual([]);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
  });

  it("a fallback origin that is not active yet is a warning, not an error", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.setFallbackOrigin(Z1, `saas.${HOST_ZONE}`, "pending_deployment", ["DNS records are not setup correctly."]);
    const res = await createRoutes(cf, domain.id);
    expect(res.status).toBe(201);
    const { warnings } = await json<{ warnings: Array<{ code: string; message: string }> }>(res);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: "fallback_origin_not_active" });
    expect(warnings[0]!.message).toContain("pending_deployment");
  });

  it("E6: an unreachable Convex deployment is refused, or created with a warning and saveAnyway", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const down = fetchFor({ "https://gallant-civet-568.convex.cloud/version": new Response("no", { status: 502 }), "https://gallant-civet-568.convex.site/version": new Response("no", { status: 502 }) });
    const refused = await createRoutes(cf, domain.id, {}, { fetch: down });
    expect([refused.status, (await errorOf(refused)).code]).toEqual([422, "target_unreachable"]);
    expect(cf.customHostnames()).toEqual([]);
    const saved = await createRoutes(cf, domain.id, { saveAnyway: true }, { fetch: down });
    expect(saved.status).toBe(201);
    expect((await json<{ warnings: Array<{ code: string }> }>(saved)).warnings.map((w) => w.code)).toEqual(["target_unreachable"]);
  });

  it("Cloudflare refuses the hostname itself (reserved or example domains): readable 400, rolled back", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 400, "Custom hostnames ending in example.com, example.net, or example.org are prohibited.", { code: 1411 });
    const res = await createRoutes(cf, domain.id);
    expect([res.status, (await errorOf(res)).code]).toEqual([400, "hostname_rejected"]);
    expect((await errorOf(res)).hint).toMatch(/example\.com/);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
  });

  it("an existing custom hostname is never taken over: 409, and it is still there afterwards", async () => {
    const cf = newFake();
    const domain = await addExternal();
    expect((await createRoutes(cf, domain.id, { name: "other", includeSite: false })).status).toBe(201);
    // Somebody (the dashboard, another tool) already owns the "quiz" hostname.
    const existing = await fetchCfCreate(cf, CLOUD);
    const res = await createRoutes(cf, domain.id);
    expect([res.status, (await errorOf(res)).code]).toEqual([409, "custom_hostname_exists"]);
    expect(cf.customHostnames().map((h) => h.hostname).sort()).toEqual([CLOUD, `other.${BASE}`].sort());
    expect(cf.customHostname(CLOUD).id).toBe(existing);
    expect(cf.callsTo("DELETE", CH)).toEqual([]);
    expect(await rows("SELECT hostname FROM routes")).toEqual([{ hostname: `other.${BASE}` }]);
  });

  it("E13: a rate limit is retried, then surfaced as 429 with everything rolled back", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 429, "Rate limited", { times: 2 });
    expect((await createRoutes(cf, domain.id)).status).toBe(201);
    const second = newFake();
    const domain2 = await addExternal({ name: "second-example.dev" });
    second.failOn("POST", CH, 429, "Rate limited");
    const res = await createRoutes(second, domain2.id, { name: "x" });
    expect([res.status, (await errorOf(res)).code]).toEqual([429, "rate_limited"]);
  });

  it("token without the SSL permission: 403 missing_permission naming Zone > SSL and Certificates > Edit; rolled back", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 403, "Authentication error");
    const res = await createRoutes(cf, domain.id);
    const error = await errorOf(res);
    expect([res.status, error.code]).toEqual([403, "missing_permission"]);
    expect(error.hint).toContain("Zone > SSL and Certificates > Edit");
    expect(await rows("SELECT id FROM routes")).toEqual([]);
  });

  it("uses 18 subrequests for a pair and 19 when everything is rolled back (free plan: 50)", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const probe = convexUp("gallant-civet-568");
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const ok = await call("/api/deployments", { cookie, body: { domainId: domain.id, name: "quiz", target: "gallant-civet-568" }, env: { DB: m.db, RELAY_ROUTES: m.kv }, deps: { ...cf.deps(), fetch: probe } });
    expect(ok.status).toBe(201);
    const used = m.total() + cf.calls.length + probe.mock.calls.length;
    expect(used).toBeLessThanOrEqual(18);
    console.info(`external create (pair): ${used} subrequests (d1 ${m.counts.d1}, kv ${m.counts.kv}, cloudflare ${cf.calls.length}, probes ${probe.mock.calls.length})`);

    // Worst case: the second hostname fails and both routes are rolled back.
    const cf2 = newFake();
    const m2 = meter(env.DB, env.RELAY_ROUTES);
    cf2.failOn("POST", CH, 400, "bad", { when: (b) => (b as { hostname: string }).hostname === `b-site.${BASE}`, code: 1411 });
    cf2.calls.length = 0;
    const bad = await call("/api/deployments", { cookie, body: { domainId: domain.id, name: "b", target: "gallant-civet-568" }, env: { DB: m2.db, RELAY_ROUTES: m2.kv }, deps: { ...cf2.deps(), fetch: convexUp("gallant-civet-568") } });
    expect(bad.status).toBe(400);
    const worst = m2.total() + cf2.calls.length + 2;
    expect(worst).toBeLessThanOrEqual(21); // measured: 19
    console.info(`external create (pair, fully rolled back): ${worst} subrequests`);
  });
});

/** Create a hostname directly in the fake (not through the admin): "somebody else's". Returns its id. */
async function fetchCfCreate(cf: Fake, hostname: string): Promise<string> {
  const res = await cf.fetch(`https://api.cloudflare.com/client/v4${CH}`, { method: "POST", headers: { authorization: "Bearer x" }, body: JSON.stringify({ hostname, ssl: { method: "http", type: "dv" } }) });
  return ((await res.json()) as { result: { id: string } }).result.id;
}

async function addExternalListed(): Promise<ExternalDomainDto> {
  return (await json<{ domains: ExternalDomainDto[] }>(await call("/api/external-domains", { cookie }))).domains[0]!;
}

// ---------------------------------------------------------------------------------------------------------------------
describe("create rollback (E7) for external routes", () => {
  const nothingLeft = async (cf: Fake) => {
    expect(await rows("SELECT id FROM routes")).toEqual([]);
    expect(await kvEntries()).toEqual({});
    expect(cf.customHostnames()).toEqual([]);
  };

  it("the second custom hostname fails: the first one is deleted again, its KV key and row are gone", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 400, "Invalid hostname", { when: (b) => (b as { hostname: string }).hostname === SITE, code: 1407 });
    const res = await createRoutes(cf, domain.id);
    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.details).toMatchObject({ stage: "create_custom_hostname", rolledBack: true, leftovers: [] });
    expect(cf.callsTo("DELETE", CH).map((c) => c.path)).toEqual([`${CH}/ch-1`]);
    await nothingLeft(cf);
    expect(await rows<{ result: string; detail: string }>("SELECT result, detail FROM audit_log WHERE action = 'deployment.create'")).toEqual([
      { result: "error", detail: expect.stringContaining("failed at create_custom_hostname") },
    ]);
  });

  it("the KV put fails: both Cloudflare resources and the rows are removed", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const res = await createRoutes(cf, domain.id, {}, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip: 1 }) } });
    expect([res.status, (await errorOf(res)).code]).toEqual([502, "kv_write_failed"]);
    expect((await errorOf(res)).details).toMatchObject({ stage: "kv_put", rolledBack: true });
    await nothingLeft(cf);
  });

  it("the D1 status update fails (step d): the custom hostname is deleted and the KV key removed", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const res = await createRoutes(cf, domain.id, {}, { env: { DB: failingDb(env.DB, /UPDATE routes SET status = 'pending_dns'/, { skip: 1 }) } });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).details).toMatchObject({ stage: "set_status", rolledBack: true });
    await nothingLeft(cf);
  });

  it("storing the custom hostname id fails: it is still deleted (the id was kept in memory)", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const res = await createRoutes(cf, domain.id, {}, { env: { DB: failingDb(env.DB, /cf_resource_type = 'custom_hostname'/) } });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).details).toMatchObject({ stage: "store_domain_id", rolledBack: true });
    await nothingLeft(cf);
  });

  it("the first insert fails: nothing was created at Cloudflare at all", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const res = await createRoutes(cf, domain.id, {}, { env: { DB: failingDb(env.DB, /INSERT INTO routes/) } });
    expect(res.status).toBe(500);
    expect(cf.callsTo("POST", CH)).toEqual([]);
    await nothingLeft(cf);
  });

  it("undo fails: the row is kept as error with the custom hostname id and a detail that says what is left", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 400, "Invalid hostname", { when: (b) => (b as { hostname: string }).hostname === SITE, code: 1407 });
    cf.failOn("DELETE", `${CH}/ch-1`, 403, "Authentication error");
    const res = await createRoutes(cf, domain.id);
    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.details).toMatchObject({ stage: "create_custom_hostname", rolledBack: false });
    expect(error.hint).toMatch(/Rollback incomplete/);
    const left = await rows<{ hostname: string; status: string; status_detail: string; cf_resource_id: string }>("SELECT hostname, status, status_detail, cf_resource_id FROM routes");
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ hostname: CLOUD, status: "error", cf_resource_id: "ch-1" });
    expect(left[0]!.status_detail).toContain("Rollback incomplete");
    expect(left[0]!.status_detail).toContain("Cloudflare custom hostname ch-1");
    expect(left[0]!.status_detail).toContain("DELETE /api/routes/");
    // The KV key of the left-over route is gone already: the route does not serve while it is in this state.
    expect(await kvEntries()).toEqual({});
    // Finishing the cleanup works (the cleanup that failed now succeeds).
    cf.clearFail("DELETE", `${CH}/ch-1`);
    const id = (await rows<{ id: string }>("SELECT id FROM routes"))[0]!.id;
    const cleanup = await call(`/api/routes/${id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(cleanup.status).toBe(200);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
    expect(cf.customHostnames()).toEqual([]);
  });

  it("a deleting-the-row failure in the undo keeps the row as error, naming the database row", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 400, "Invalid hostname", { when: (b) => (b as { hostname: string }).hostname === SITE, code: 1407 });
    const res = await createRoutes(cf, domain.id, {}, { env: { DB: failingDb(env.DB, /DELETE FROM routes WHERE id/) } });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).details).toMatchObject({ rolledBack: false });
    // Both routes (the one that was created and the one that failed) keep an error row: only the row delete failed.
    const left = await rows<{ status: string; status_detail: string; cf_resource_id: string | null }>("SELECT status, status_detail, cf_resource_id FROM routes");
    expect(left).toHaveLength(2);
    for (const row of left) {
      expect(row.status).toBe("error");
      expect(row.status_detail).toContain("database row");
      expect(row.cf_resource_id).toBeNull(); // the custom hostname itself WAS deleted
    }
    expect(cf.customHostnames()).toEqual([]);
    expect(await kvEntries()).toEqual({});
  });

  it("an answer that never arrived (5xx after retries): the hostname is looked up by name and deleted if it exists", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("POST", CH, 500, "Internal error"); // retried, then cloudflare_unavailable: the outcome is unknown
    const res = await createRoutes(cf, domain.id);
    expect(res.status).toBe(502);
    expect(cf.callsTo("GET", CH).some((c) => c.path === CH)).toBe(true); // findCustomHostname by name
    await nothingLeft(cf);
  });

  it("a definite refusal never triggers the by-name lookup, so a hostname that is not ours is never deleted", async () => {
    const cf = newFake();
    const domain = await addExternal();
    await fetchCfCreate(cf, CLOUD);
    const res = await createRoutes(cf, domain.id);
    expect(res.status).toBe(409);
    expect(cf.callsTo("GET", CH).filter((c) => c.path === CH)).toEqual([]);
    expect(cf.callsTo("DELETE", CH)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("check: statuses of the custom hostname (E8, E9)", () => {
  /** [Cloudflare hostname status, expected route status, expected hostname_dns check state] for every status of the API enum. */
  const HOSTNAME_STATUSES: Array<[string, string, "pass" | "fail"]> = [
    ["pending", "pending_dns", "fail"],
    ["pending_provisioned", "pending_dns", "fail"],
    ["provisioned", "pending_dns", "fail"],
    ["pending_migration", "pending_dns", "fail"],
    ["test_pending", "pending_dns", "fail"],
    ["test_active", "pending_dns", "fail"],
    ["test_active_apex", "pending_dns", "fail"],
    ["moved", "pending_dns", "fail"],
    ["blocked", "error", "fail"],
    ["pending_blocked", "error", "fail"],
    ["test_blocked", "error", "fail"],
    ["test_failed", "error", "fail"],
    ["deleted", "error", "fail"],
    ["pending_deletion", "error", "fail"],
  ];

  it.each(HOSTNAME_STATUSES)("hostname status %s -> route %s", async (status, expected, dns) => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.setCustomHostname(CLOUD, { status });
    const result = await checkOk(cf, created.cloud.id);
    expect(result.status).toBe(expected);
    expect(result.checks.find((c) => c.id === "hostname_dns")!.state).toBe(dns);
    expect(result.external).toMatchObject({ hostnameStatus: status === "moved" ? "pending" : status });
    expect((await routeRow(created.cloud.id)).status).toBe(expected);
    // Neither relay nor certificate are tested while the hostname is not active.
    expect(result.checks.find((c) => c.id === "relay")!.detail).toMatch(/Not tested yet/);
  });

  it.each(["active", "active_redeploying"])("hostname status %s with an active certificate and a relay that answers -> active", async (status) => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    cf.setCustomHostname(CLOUD, { status });
    const result = await checkOk(cf, created.cloud.id, { fetch: relayOk(CLOUD) });
    expect(result.status).toBe("active");
    expect(result.statusDetail).toBeNull();
    expect(result.checks.map((c) => [c.id, c.state])).toEqual([
      ["registered", "pass"],
      ["custom_hostname", "pass"],
      ["hostname_dns", "pass"],
      ["certificate", "pass"],
      ["relay", "pass"],
      ["ech", "pass"],
    ]);
    expect(result.reminderDue).toBe(false);
    expect((await routeRow(created.cloud.id)).status).toBe("active");
  });

  /** [certificate status, expected route status when the hostname is active]. */
  const SSL_STATUSES: Array<[string, string]> = [
    ["initializing", "pending_cert"],
    ["pending_validation", "pending_cert"],
    ["pending_issuance", "pending_cert"],
    ["pending_deployment", "pending_cert"],
    ["staging_deployment", "pending_cert"],
    ["staging_active", "pending_cert"],
    ["holding_deployment", "pending_cert"],
    ["pending_cleanup", "pending_cert"],
    ["backup_issued", "pending_cert"],
    ["initializing_timed_out", "error"],
    ["validation_timed_out", "error"],
    ["issuance_timed_out", "error"],
    ["deployment_timed_out", "error"],
    ["deletion_timed_out", "error"],
    ["expired", "error"],
    ["deleted", "error"],
    ["pending_deletion", "error"],
    ["deactivating", "error"],
    ["inactive", "error"],
  ];

  it.each(SSL_STATUSES)("hostname active, certificate %s -> route %s", async (sslStatus, expected) => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    cf.setCustomHostname(CLOUD, { sslStatus });
    const result = await checkOk(cf, created.cloud.id);
    expect(result.status).toBe(expected);
    expect(result.checks.find((c) => c.id === "certificate")!.state).toBe("fail");
    expect(result.checks.find((c) => c.id === "hostname_dns")!.state).toBe("pass");
    expect(result.external).toMatchObject({ hostnameStatus: "active", sslStatus });
  });

  it("pending_expiration still counts as an active certificate (it is being renewed)", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    cf.setCustomHostname(CLOUD, { sslStatus: "pending_expiration" });
    expect((await checkOk(cf, created.cloud.id, { fetch: relayOk(CLOUD) })).status).toBe("active");
  });

  it("an unknown future status is read as 'still waiting', never as a failure", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.setCustomHostname(CLOUD, { status: "brand_new_status" });
    expect((await checkOk(cf, created.cloud.id)).status).toBe("pending_dns");
  });

  it("shows Cloudflare's own reasons: verification errors, CA errors, blocked", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const a = await checkOk(cf, created.cloud.id);
    expect(a.statusDetail).toBe("custom hostname does not CNAME to this zone.");
    expect(a.external!.verificationErrors).toEqual(["custom hostname does not CNAME to this zone."]);

    cf.activateCustomHostname(CLOUD);
    cf.setCustomHostname(CLOUD, { sslStatus: "validation_timed_out", validationErrors: ["CAA record blocks issuance"] });
    const b = await checkOk(cf, created.cloud.id);
    expect(b.statusDetail).toContain("CAA record blocks issuance");
    expect(b.external!.sslErrors).toEqual(["CAA record blocks issuance"]);

    cf.setCustomHostname(CLOUD, { status: "blocked", sslStatus: "active" });
    expect((await checkOk(cf, created.cloud.id)).statusDetail).toContain("abusereply@cloudflare.com");
  });

  it("the custom hostname deleted behind our back is an error that says what to do", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await cf.fetch(`https://api.cloudflare.com/client/v4${CH}/ch-1`, { method: "DELETE", headers: { authorization: "x" } });
    const result = await checkOk(cf, created.cloud.id);
    expect(result.status).toBe("error");
    expect(result.statusDetail).toContain("no longer has this custom hostname");
    expect(result.checks.find((c) => c.id === "custom_hostname")!.state).toBe("fail");
    expect(result.external).toMatchObject({ hostnameStatus: null, sslStatus: null });
  });

  it("relay checks once hostname and certificate are active: unreachable = pending_cert, wrong answer = error, not routed = error", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    const unreachable = await checkOk(cf, created.cloud.id, { fetch: fetchFor({ [`https://${CLOUD}/_relay/health`]: new Error("tls") }) });
    expect(unreachable.status).toBe("pending_cert");
    expect(unreachable.statusDetail).toMatch(/certificate is probably still being issued/);
    const bad = await checkOk(cf, created.cloud.id, { fetch: fetchFor({ [`https://${CLOUD}/_relay/health`]: new Response("<html>", { status: 522 }) }) });
    expect(bad.status).toBe("error");
    const unrouted = await checkOk(cf, created.cloud.id, { fetch: fetchFor({ [`https://${CLOUD}/_relay/health`]: Response.json({ ok: true, host: CLOUD, routed: false }) }) });
    expect(unrouted.status).toBe("error");
    expect(unrouted.statusDetail).toMatch(/no route for this hostname yet/);
  });

  it("only fetches the hostname of a stored route, from the stored host, never a user-supplied URL", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    const relay = relayOk(CLOUD);
    await checkOk(cf, created.cloud.id, { fetch: relay });
    expect(relay.mock.calls.map((c) => String(c[0]))).toEqual([`https://${CLOUD}/_relay/health`]);
    // A hostname outside the external domain (corrupted row) is not requested.
    await env.DB.prepare("UPDATE routes SET hostname = 'evil.elsewhere.dev' WHERE id = ?1").bind(created.cloud.id).run();
    const spy = fetchFor({});
    const result = await checkOk(cf, created.cloud.id, { fetch: spy });
    expect(spy).not.toHaveBeenCalled();
    expect(result.checks.find((c) => c.id === "relay")!.detail).toMatch(/not inside its zone/);
  });

  it("a disabled route is never promoted and its relay test is skipped (E18)", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    const patch = await call(`/api/routes/${created.cloud.id}`, { method: "PATCH", body: { enabled: false, expectedUpdatedAt: created.cloud.updatedAt }, cookie });
    expect(patch.status).toBe(200);
    const result = await checkOk(cf, created.cloud.id);
    expect(result.status).toBe("disabled");
    expect(result.checks.find((c) => c.id === "relay")!.state).toBe("skipped");
  });

  it("E9: pending_dns never times out, and the reminder appears after 24 hours", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    expect((await checkOk(cf, created.cloud.id)).reminderDue).toBe(false);
    await env.DB.prepare("UPDATE routes SET created_at = ?2 WHERE id = ?1").bind(created.cloud.id, new Date(Date.now() - (DAY - 60_000)).toISOString()).run();
    expect((await checkOk(cf, created.cloud.id)).reminderDue).toBe(false);
    await env.DB.prepare("UPDATE routes SET created_at = ?2 WHERE id = ?1").bind(created.cloud.id, new Date(Date.now() - DAY - 60_000).toISOString()).run();
    const late = await checkOk(cf, created.cloud.id);
    expect(late.reminderDue).toBe(true);
    expect(late.status).toBe("pending_dns"); // still waiting, no timeout
    await env.DB.prepare("UPDATE routes SET created_at = ?2 WHERE id = ?1").bind(created.cloud.id, new Date(Date.now() - 30 * DAY).toISOString()).run();
    const months = await checkOk(cf, created.cloud.id);
    expect([months.status, months.reminderDue]).toEqual(["pending_dns", true]);
    // Once it is active the reminder is gone.
    cf.activateCustomHostname(CLOUD);
    expect((await checkOk(cf, created.cloud.id, { fetch: relayOk(CLOUD) })).reminderDue).toBe(false);
  });

  it("restarts Cloudflare's validation (PATCH) for a moved hostname, and for a pending one only when asked", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await checkOk(cf, created.cloud.id); // pending, automatic poll: no PATCH
    expect(cf.refreshCount(CLOUD)).toBe(0);
    const asked = await checkOk(cf, created.cloud.id, { query: "?refresh=1" });
    expect(cf.refreshCount(CLOUD)).toBe(1);
    expect(asked.external!.refreshed).toBe(true);
    expect(cf.callsTo("PATCH", `${CH}/ch-1`)[0]!.body).toEqual({ ssl: { method: "http", type: "dv" } });

    cf.setCustomHostname(CLOUD, { status: "moved" });
    const moved = await checkOk(cf, created.cloud.id);
    expect(cf.refreshCount(CLOUD)).toBe(2);
    expect(moved.external).toMatchObject({ refreshed: true, hostnameStatus: "pending" }); // the fake puts it back to pending
    expect(moved.status).toBe("pending_dns");
  });

  it("a moved hostname explains what happened when the restart is refused", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.setCustomHostname(CLOUD, { status: "moved" });
    cf.failOn("PATCH", `${CH}/ch-1`, 400, "nope");
    const result = await checkOk(cf, created.cloud.id);
    expect(result.status).toBe("pending_dns");
    expect(result.external!.refreshed).toBe(false);
    expect(result.statusDetail).toContain("stopped waiting for the CNAME");
    expect(result.statusDetail).toContain("did not accept the validation restart");
  });

  it("never restarts validation for an active hostname or a disabled route", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    await checkOk(cf, created.cloud.id, { query: "?refresh=1", fetch: relayOk(CLOUD) });
    expect(cf.refreshCount(CLOUD)).toBe(0);
  });

  it("reports the HOST zone's ECH state, with the fix (E10, E24)", async () => {
    const cf = newFake({ ech: { [Z1]: "on" } });
    const created = await createOk(cf);
    const result = await checkOk(cf, created.cloud.id);
    expect(result.echOn).toBe(true);
    const ech = result.checks.find((c) => c.id === "ech")!;
    expect(ech.state).toBe("warn");
    expect(ech.detail).toContain(`host zone ${HOST_ZONE}`);
    expect(ech.detail).toContain(`/api/zones/${Z1}/ech-off`);
  });

  it("reads Cloudflare twice and uses about eight subrequests per check (measured)", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    const relay = relayOk(CLOUD);
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const res = await call(`/api/routes/${created.cloud.id}/check`, { method: "POST", body: {}, cookie, env: { DB: m.db, RELAY_ROUTES: m.kv }, deps: { ...cf.deps(), fetch: relay } });
    expect(res.status).toBe(200);
    expect(cf.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([`GET ${CH}/ch-1`, `GET /zones/${Z1}/settings/ech`].sort());
    const used = m.total() + cf.calls.length + relay.mock.calls.length;
    expect(used).toBeLessThanOrEqual(8);
    console.info(`external check: ${used} subrequests (d1 ${m.counts.d1}, cloudflare ${cf.calls.length}, relay ${relay.mock.calls.length})`);
    const waiting = newFake();
    const w = await createOk(waiting, { name: "w" });
    const m2 = meter(env.DB, env.RELAY_ROUTES);
    waiting.calls.length = 0;
    await call(`/api/routes/${w.cloud.id}/check?refresh=1`, { method: "POST", body: {}, cookie, env: { DB: m2.db, RELAY_ROUTES: m2.kv }, deps: waiting.deps() });
    expect(m2.total() + waiting.calls.length).toBeLessThanOrEqual(8);
  });

  it("a Cloudflare failure while reading the hostname aborts the check without writing anything", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.failOn("GET", `${CH}/ch-1`, 403, "Authentication error");
    const res = await check(cf, created.cloud.id);
    expect([res.status, (await errorOf(res)).code]).toEqual([403, "missing_permission"]);
    expect((await routeRow(created.cloud.id)).status).toBe("pending_dns");
    const row = (await rows<{ last_checked_at: string | null }>("SELECT last_checked_at FROM routes WHERE id = ?1", created.cloud.id))[0]!;
    expect(row.last_checked_at).toBeNull();
  });

  it("finds a row whose hostname id was never stored by its name", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await env.DB.prepare("UPDATE routes SET cf_resource_id = NULL WHERE id = ?1").bind(created.cloud.id).run();
    const result = await checkOk(cf, created.cloud.id);
    expect(result.external!.hostnameStatus).toBe("pending");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/routes/:id: the records card (PRD 3.2)", () => {
  const detail = async (cf: Fake, id: string) => {
    const res = await call(`/api/routes/${id}`, { cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    return parseExact(routeDetailResponseSchema, await res.clone().json()) as RouteDetailResponse;
  };

  it("pending: the CNAME to the fallback origin is not seen yet, the ownership TXT is optional", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const { dnsRecords: card } = await detail(cf, created.cloud.id);
    expect(card).toMatchObject({ hostname: CLOUD, domain: EXT, hostZoneName: HOST_ZONE, fallbackOrigin: `saas.${HOST_ZONE}`, certificateMethod: "http", hostnameStatus: "pending", sslStatus: "pending_validation" });
    expect(card!.records).toEqual([
      { id: "cname", purpose: "traffic", type: "CNAME", name: CLOUD, value: `saas.${HOST_ZONE}`, status: "pending", required: true, detail: "custom hostname does not CNAME to this zone." },
      { id: "ownership", purpose: "ownership", type: "TXT", name: `_cf-custom-hostname.${CLOUD}`, value: "own-ch-1", status: "pending", required: false, detail: expect.stringContaining("Optional") },
    ]);
    expect(card!.errors).toEqual(["custom hostname does not CNAME to this zone."]);
  });

  it("uses the real fallback origin Cloudflare reports, not a guess", async () => {
    const cf = newFake();
    cf.setFallbackOrigin(Z1, `fallback.${HOST_ZONE}`);
    const created = await createOk(cf);
    expect((await detail(cf, created.cloud.id)).dnsRecords!.records[0]!.value).toBe(`fallback.${HOST_ZONE}`);
  });

  it("active: every record is verified", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.activateCustomHostname(CLOUD);
    const { dnsRecords: card } = await detail(cf, created.cloud.id);
    expect(card!.records.map((r) => [r.id, r.status])).toEqual([["cname", "verified"], ["ownership", "verified"]]);
    expect(card!.errors).toEqual([]);
  });

  it("TXT method: certificate TXT records and the optional delegation CNAME appear, with their own live state", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.setCustomHostname(CLOUD, { method: "txt" });
    await call(`/api/routes/${created.cloud.id}`, { cookie, deps: cf.deps() }); // first read generates the records
    const records = (await detail(cf, created.cloud.id)).dnsRecords!.records;
    expect(records.map((r) => [r.id, r.type, r.purpose, r.required])).toEqual([
      ["cname", "CNAME", "traffic", true],
      ["cert-txt-0", "TXT", "cert", true],
      ["cert-delegation-0", "CNAME", "cert", false],
      ["ownership", "TXT", "ownership", false],
    ]);
    expect(records[1]).toMatchObject({ name: `_acme-challenge.${CLOUD}`, value: "acme-token-ch-1", status: "pending" });
    cf.setCustomHostname(CLOUD, { validationRecords: [{ status: "pending", txt_name: `_acme-challenge.${CLOUD}`, txt_value: "t1" }, { status: "validation_failed", txt_name: `_acme-challenge.${CLOUD}`, txt_value: "t2" }] });
    const states = (await detail(cf, created.cloud.id)).dnsRecords!.records.filter((r) => r.id.startsWith("cert-txt")).map((r) => r.status);
    expect(states).toEqual(["pending", "error"]);
    cf.setCustomHostname(CLOUD, { validationRecords: [{ status: "active", txt_name: `_acme-challenge.${CLOUD}`, txt_value: "t1" }] });
    expect((await detail(cf, created.cloud.id)).dnsRecords!.records.find((r) => r.id === "cert-txt-0")!.status).toBe("verified");
  });

  it("moved: the CNAME is marked as an error with the way back; blocked says it is Cloudflare's decision", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.setCustomHostname(CLOUD, { status: "moved" });
    const moved = (await detail(cf, created.cloud.id)).dnsRecords!.records[0]!;
    expect(moved).toMatchObject({ status: "error" });
    expect(moved.detail).toContain("Re-check");
    cf.setCustomHostname(CLOUD, { status: "blocked" });
    expect((await detail(cf, created.cloud.id)).dnsRecords!.records[0]!.detail).toContain("abusereply@cloudflare.com");
  });

  it("a Cloudflare failure does not fail the route detail: the card carries the error", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.failOn("GET", `${CH}/ch-1`, 500, "boom");
    const { dnsRecords: card, route } = await detail(cf, created.cloud.id);
    expect(route.id).toBe(created.cloud.id);
    expect(card!.records).toHaveLength(1);
    expect(card!.records[0]).toMatchObject({ id: "cname", status: "pending" });
    expect(card!.errors[0]).toContain("could not be read right now");
  });

  it("is null for a Mode A route", async () => {
    await insertRoute({ id: "r-a", hostname: "a.proxy.rulebox.org" });
    const res = await call("/api/routes/r-a", { cookie, deps: newFake().deps() });
    expect((await json<{ dnsRecords: unknown }>(res)).dnsRecords).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("delete (E15) and removing hostnames", () => {
  it("DELETE /api/routes/:id removes KV key, custom hostname and row, and reminds the owner of the records", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const res = await call(`/api/routes/${created.cloud.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    const body = await json<{ deleted: boolean; reminder: Array<{ type: string; name: string; note: string }> }>(res);
    expect(body.reminder.map((r) => [r.type, r.name])).toEqual([
      ["CNAME", CLOUD],
      ["TXT", `_acme-challenge.${CLOUD}`],
      ["TXT", `_cf-custom-hostname.${CLOUD}`],
    ]);
    expect(body.reminder.every((r) => r.note.length > 0)).toBe(true);
    expect(cf.customHostnames().map((h) => h.hostname)).toEqual([SITE]);
    expect(Object.keys(await kvEntries())).toEqual([SITE]);
    expect(await rows("SELECT hostname FROM routes")).toEqual([{ hostname: SITE }]);
    expect(cf.callsTo("DELETE", "/accounts")).toEqual([]); // no Workers Custom Domain call
  });

  it("an already-deleted custom hostname (404) is success; a failing delete keeps the row as error and resumes", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await cf.fetch(`https://api.cloudflare.com/client/v4${CH}/ch-1`, { method: "DELETE", headers: { authorization: "x" } });
    expect((await call(`/api/routes/${created.cloud.id}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);

    cf.failOn("DELETE", `${CH}/ch-2`, 403, "Authentication error");
    const failed = await call(`/api/routes/${created.site.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect([failed.status, (await errorOf(failed)).code]).toEqual([403, "missing_permission"]);
    expect((await errorOf(failed)).details).toMatchObject({ stage: "custom_hostname" });
    const kept = await routeRow(created.site.id);
    expect(kept.status).toBe("error");
    expect(kept.status_detail).toContain("custom_hostname");
    expect(Object.keys(await kvEntries())).toEqual([]); // stopped serving first
    cf.clearFail("DELETE", `${CH}/ch-2`);
    expect((await call(`/api/routes/${created.site.id}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
  });

  it("deletes a row whose custom hostname id was never stored by finding it by name", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await env.DB.prepare("UPDATE routes SET cf_resource_id = NULL WHERE id = ?1").bind(created.cloud.id).run();
    expect((await call(`/api/routes/${created.cloud.id}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);
    expect(cf.customHostnames().map((h) => h.hostname)).toEqual([SITE]);
  });

  it("DELETE /api/deployments/:id lists the records of every external route once", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const res = await call(`/api/deployments/${created.group}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    const body = (await json<DeploymentDeleteResponse>(res)).reminder;
    expect(body.map((r) => r.name)).toEqual([CLOUD, `_acme-challenge.${CLOUD}`, `_cf-custom-hostname.${CLOUD}`, SITE, `_acme-challenge.${SITE}`, `_cf-custom-hostname.${SITE}`]);
    expect(cf.customHostnames()).toEqual([]);
    expect(await kvEntries()).toEqual({});
  });

  it("deleting a deployment: measured at 3 calls per route plus the fixed ones", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const res = await call(`/api/deployments/${created.group}`, { method: "DELETE", cookie, env: { DB: m.db, RELAY_ROUTES: m.kv }, deps: cf.deps() });
    expect(res.status).toBe(200);
    const used = m.total() + cf.calls.length;
    expect(used).toBeLessThanOrEqual(14);
    console.info(`external delete (pair): ${used} subrequests (d1 ${m.counts.d1}, kv ${m.counts.kv}, cloudflare ${cf.calls.length})`);
  });

  it("a Mode A delete has no reminder", async () => {
    await insertRoute({ id: "r-a", hostname: "a.proxy.rulebox.org", cfResourceId: "wd-9" });
    const cf = newFake();
    cf.addWorkersDomain({ id: "wd-9", hostname: "a.proxy.rulebox.org", zoneId: Z1 });
    const res = await call("/api/routes/r-a", { method: "DELETE", cookie, deps: cf.deps() });
    expect((await json<{ reminder: unknown[] }>(res)).reminder).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("aliases, primary, group target, enable/disable and import on external routes", () => {
  it("adds an alias on the same external domain (same pipeline), warns about ECH of the HOST zone, and keeps one primary", async () => {
    const cf = newFake({ ech: { [Z1]: "on" } });
    const created = await createOk(cf);
    const res = await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: created.domain.id, name: "beta" }, cookie, deps: cf.deps() });
    expect(res.status).toBe(201);
    const body = await json<{ hostname: { hostname: string; status: string; echOn: boolean | null }; routes: Array<{ cfResourceType: string; status: string }>; warnings: Array<{ code: string; message: string }> }>(res);
    expect(body.routes.map((r) => [r.cfResourceType, r.status])).toEqual([["custom_hostname", "pending_dns"], ["custom_hostname", "pending_dns"]]);
    expect(body.hostname).toMatchObject({ hostname: `beta.${BASE}`, echOn: true });
    expect(body.warnings.map((w) => w.code)).toEqual(["ech_on"]);
    expect(body.warnings[0]!.message).toContain(`the host zone ${HOST_ZONE}`);
    expect(cf.customHostnames().map((h) => h.hostname)).toEqual([CLOUD, SITE, `beta.${BASE}`, `beta-site.${BASE}`]);
    expect((await rows("SELECT hostname FROM routes WHERE deployment_group = ?1 AND is_primary = 1", created.group)).map((r) => (r as { hostname: string }).hostname)).toEqual([CLOUD]);
  });

  it("an alias may live on a Cloudflare zone while the primary is external (mixed modes)", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const res = await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: DOMAIN, name: "mixed" }, cookie, deps: cf.deps() });
    expect(res.status).toBe(201);
    expect((await json<{ routes: Array<{ cfResourceType: string }> }>(res)).routes.map((r) => r.cfResourceType)).toEqual(["workers_domain", "workers_domain"]);
  });

  it("removes an external alias (custom hostnames deleted) and moves the primary; the response carries the E15 reminder", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: created.domain.id, name: "beta" }, cookie, deps: cf.deps() });
    const res = await call(`/api/deployments/${created.group}/hostnames/${encodeURIComponent(CLOUD)}`, { method: "DELETE", body: { newPrimary: `beta.${BASE}` }, cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    const body = await json<{ primary: string; reminder: Array<{ name: string }> }>(res);
    expect(body.primary).toBe(`beta.${BASE}`);
    expect(body.reminder.map((r) => r.name)).toContain(CLOUD);
    expect(body.reminder.map((r) => r.name)).toContain(SITE);
    expect(cf.customHostnames().map((h) => h.hostname).sort()).toEqual([`beta-site.${BASE}`, `beta.${BASE}`].sort());
  });

  it("sets the primary of an external deployment", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: created.domain.id, name: "beta" }, cookie, deps: cf.deps() });
    const detail = await json<{ deployment: { updatedAt: string } }>(await call(`/api/deployments/${created.group}?ech=0`, { cookie }));
    const res = await call(`/api/deployments/${created.group}/primary`, { method: "PATCH", body: { hostname: `beta.${BASE}`, expectedUpdatedAt: detail.deployment.updatedAt }, cookie });
    expect(res.status).toBe(200);
    expect((await json<{ primary: string; changed: boolean }>(res))).toMatchObject({ primary: `beta.${BASE}`, changed: true });
  });

  it("changes the Convex target of the whole group: KV and D1 only, no custom hostname call", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.calls.length = 0;
    const detail = await json<{ deployment: { updatedAt: string } }>(await call(`/api/deployments/${created.group}?ech=0`, { cookie }));
    const res = await call(`/api/deployments/${created.group}`, { method: "PATCH", body: { target: "brave-otter-2", expectedUpdatedAt: detail.deployment.updatedAt }, cookie, deps: { ...cf.deps(), fetch: convexUp("brave-otter-2") } });
    expect(res.status).toBe(200);
    expect(await kvEntries()).toEqual({ [CLOUD]: '{"target":"https://brave-otter-2.convex.cloud","v":1}', [SITE]: '{"target":"https://brave-otter-2.convex.site","v":1}' });
    expect(cf.calls).toEqual([]);
  });

  it("disables a route (KV key removed, custom hostname kept) and enables it again", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    cf.calls.length = 0;
    const off = await call(`/api/routes/${created.cloud.id}`, { method: "PATCH", body: { enabled: false, expectedUpdatedAt: created.cloud.updatedAt }, cookie, deps: cf.deps() });
    expect(off.status).toBe(200);
    expect(Object.keys(await kvEntries())).toEqual([SITE]);
    expect(cf.customHostnames().map((h) => h.hostname)).toEqual([CLOUD, SITE]);
    expect(cf.calls).toEqual([]);
    const row = await rows<{ updated_at: string }>("SELECT updated_at FROM routes WHERE id = ?1", created.cloud.id);
    const on = await call(`/api/routes/${created.cloud.id}`, { method: "PATCH", body: { enabled: true, expectedUpdatedAt: row[0]!.updated_at }, cookie });
    expect(on.status).toBe(200);
    expect(Object.keys(await kvEntries()).sort()).toEqual([CLOUD, SITE].sort());
  });

  it("export lists the external domain and its hostnames; import (dry run and apply) recreates the routes", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    const exported = await json<{ domains: Array<{ name: string; mode: string; proxyBase: string }>; deployments: Array<{ hostnames: Array<{ hostname: string; domain: string }> }> }>(await call("/api/export", { cookie }));
    expect(exported.domains).toContainEqual({ name: EXT, mode: "external", proxyBase: BASE, enabled: true });
    expect(exported.deployments[0]!.hostnames.map((h) => [h.hostname, h.domain])).toEqual([[CLOUD, EXT], [SITE, EXT]]);

    // Remove everything, then import the exported document.
    await call(`/api/deployments/${created.group}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(cf.customHostnames()).toEqual([]);
    const dry = await call("/api/import?dryRun=1", { body: exported, cookie, deps: cf.deps() });
    expect(dry.status).toBe(200);
    const plan = (await json<{ plan: { creates: Array<{ hostname: string; dnsChecked: boolean }>; conflicts: unknown[] } }>(dry)).plan;
    expect(plan.creates.map((c) => c.hostname)).toEqual([CLOUD, SITE]);
    expect(plan.conflicts).toEqual([]);
    const apply = await call("/api/import", { body: exported, cookie, deps: cf.deps() });
    expect(apply.status).toBe(200);
    expect((await json<{ counts: Record<string, number> }>(apply)).counts).toMatchObject({ created: 2, failed: 0 });
    expect(cf.customHostnames().map((h) => h.hostname)).toEqual([CLOUD, SITE]);
    expect(await rows("SELECT status, cf_resource_type FROM routes ORDER BY kind")).toEqual([
      { status: "pending_dns", cf_resource_type: "custom_hostname" },
      { status: "pending_dns", cf_resource_type: "custom_hostname" },
    ]);
  });

  it("the cap of five hostnames per deployment applies to external routes too", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    for (const name of ["b", "c", "d", "e"]) {
      expect((await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: created.domain.id, name }, cookie, deps: cf.deps() })).status).toBe(201);
    }
    const sixth = await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: created.domain.id, name: "f" }, cookie, deps: cf.deps() });
    expect([sixth.status, (await errorOf(sixth)).code]).toEqual([409, "too_many_hostnames"]);
  });

  it("deleting a full deployment of five external hostnames (ten custom hostnames) stays under 50 subrequests", async () => {
    const cf = newFake();
    const created = await createOk(cf);
    for (const name of ["b", "c", "d", "e"]) await call(`/api/deployments/${created.group}/hostnames`, { body: { domainId: created.domain.id, name }, cookie, deps: cf.deps() });
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const res = await call(`/api/deployments/${created.group}`, { method: "DELETE", cookie, env: { DB: m.db, RELAY_ROUTES: m.kv }, deps: cf.deps() });
    expect(res.status).toBe(200);
    const used = m.total() + cf.calls.length;
    expect(used).toBeLessThanOrEqual(36); // measured: 33
    console.info(`external delete (5 hostnames, 10 custom hostnames): ${used} subrequests`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/health: the SSL permission for Mode B", () => {
  const health = async (cf: Fake) => json<{ checks: { permissions: { ok: boolean; items: Array<{ name: string; required: boolean; status: string; detail: string | null }>; missing: string[] } } }>(await call("/api/health", { cookie, deps: cf.deps() }));
  const ssl = (body: Awaited<ReturnType<typeof health>>) => body.checks.permissions.items.find((p) => p.name === "Zone > SSL and Certificates > Edit")!;

  it("is optional and untested while no external domain exists", async () => {
    const body = await health(newFake());
    expect(ssl(body)).toMatchObject({ required: false, status: "unverified" });
    expect(ssl(body).detail).toMatch(/external domains/);
  });

  it("is required and probed on the host zone once an external domain exists", async () => {
    await addExternal();
    const cf = newFake();
    const body = await health(cf);
    expect(ssl(body)).toMatchObject({ required: true, status: "unverified", detail: expect.stringContaining("Read access works") });
    expect(cf.callsTo("GET", CH).length).toBeGreaterThan(0);
  });

  it("names the permission when Cloudflare refuses it", async () => {
    await addExternal();
    const cf = newFake();
    cf.failOn("GET", CH, 403, "Authentication error");
    const body = await health(cf);
    expect(ssl(body).status).toBe("missing");
    expect(body.checks.permissions.missing).toEqual(["Zone > SSL and Certificates > Edit"]);
    expect(body.checks.permissions.ok).toBe(false);
  });

  it("says Custom Hostnames is not turned on (the token itself is accepted)", async () => {
    await addExternal();
    const cf = newFake();
    cf.disableCustomHostnames(Z1);
    const body = await health(cf);
    expect(ssl(body).status).toBe("unverified");
    expect(ssl(body).detail).toMatch(/not turned on/);
    expect(body.checks.permissions.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("Mode A is untouched", () => {
  it("a Cloudflare zone route still gets pending_cert, a Workers Custom Domain and no custom hostname", async () => {
    const cf = newFake();
    const res = await call("/api/deployments", { body: { domainId: DOMAIN, name: "quiz", target: "gallant-civet-568" }, cookie, deps: { ...cf.deps(), fetch: convexUp("gallant-civet-568") } });
    expect(res.status).toBe(201);
    expect((await json<{ routes: Array<{ status: string; cfResourceType: string }> }>(res)).routes.map((r) => [r.status, r.cfResourceType])).toEqual([["pending_cert", "workers_domain"], ["pending_cert", "workers_domain"]]);
    expect(cf.customHostnames()).toEqual([]);
    const body = await json<DeploymentDeleteResponse>(await call(`/api/deployments/${(await json<{ deployments: Array<{ group: string }> }>(await call("/api/deployments?ech=0", { cookie }))).deployments[0]!.group}`, { method: "DELETE", cookie, deps: cf.deps() }));
    expect(body.reminder).toEqual([]);
  });
});


// ---------------------------------------------------------------------------------------------------------------------
describe("the relay route of an external domain (PRD 3.3.1): created on add, deleted on remove", () => {
  const ROUTES = `/zones/${Z1}/workers/routes`;
  const PATTERN = `*.${BASE}/*`;
  const add = (cf: Fake, body: Record<string, unknown> = {}, extra: CallOptions = {}) =>
    call("/api/external-domains", { body: { name: EXT, hostZoneId: Z1, ...body }, cookie, deps: cf.deps(), ...extra });
  const list = async (cf: Fake) => (await json<{ domains: ExternalDomainDto[] }>(await call("/api/external-domains", { cookie, deps: cf.deps() }))).domains;
  const storedRouteId = async () => (await rows<{ route_id: string | null }>("SELECT route_id FROM domains WHERE mode = 'external'"))[0]!.route_id;
  const recreate = (cf: Fake, id: string) => call(`/api/external-domains/${id}/route`, { method: "POST", body: {}, cookie, deps: cf.deps() });

  it("adding a domain creates the route *.<base>/* -> relay on the host zone and stores its id", async () => {
    const cf = newFake();
    const res = await add(cf);
    expect(res.status).toBe(201);
    const body = await json<{ domain: ExternalDomainDto; warnings: unknown[] }>(res);
    expect(body.warnings).toEqual([]);
    expect(cf.routesOf(Z1)).toEqual([["route-1", PATTERN, "relay"]]);
    expect(cf.callsTo("POST", ROUTES)[0]!.body).toEqual({ pattern: PATTERN, script: "relay" });
    expect(body.domain.route).toEqual({ state: "present", pattern: PATTERN, id: "route-1", detail: null });
    expect(await storedRouteId()).toBe("route-1");
    expect((await list(cf))[0]!.route).toMatchObject({ state: "present", id: "route-1" });
    expect(await rows("SELECT detail FROM audit_log WHERE action = 'external_domain.create'")).toEqual([{ detail: expect.stringContaining("route=created route-1") }]);
  });

  it("the list reads each host zone once and reports present, missing, manual and unknown", async () => {
    const cf = newFake();
    await addExternal();
    cf.calls.length = 0;
    await list(cf);
    expect(cf.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${ROUTES}`]);

    cf.removeRoute("route-1"); // deleted in the dashboard
    const gone = (await list(cf))[0]!.route;
    expect(gone).toMatchObject({ state: "missing", id: "route-1" });
    expect(gone.detail).toContain("no longer on the host zone");

    cf.addRoute(Z1, "*/*", "relay"); // the documented fallback, made by hand
    const manual = (await list(cf))[0]!.route;
    expect(manual.state).toBe("manual");
    expect(manual.detail).toContain("*/*");

    cf.failOn("GET", ROUTES, 500, "boom");
    expect((await list(cf))[0]!.route.state).toBe("unknown");
  });

  it("a stored route id that is gone while another Worker owns the pattern reads as missing", async () => {
    const cf = newFake();
    await addExternal();
    cf.removeRoute("route-1");
    cf.addRoute(Z1, PATTERN, "other-worker");
    expect((await list(cf))[0]!.route.state).toBe("missing");
  });

  it("Cloudflare refuses the pattern: the domain is still added, with a clear warning that offers the */* fallback", async () => {
    const cf = newFake();
    cf.rejectRoutePatterns(Z1);
    const res = await add(cf);
    expect(res.status).toBe(201);
    const body = await json<{ domain: ExternalDomainDto; warnings: Array<{ code: string; message: string }> }>(res);
    expect(body.warnings.map((w) => w.code)).toEqual(["route_pattern_rejected"]);
    expect(body.warnings[0]!.message).toContain("must include your zone name");
    expect(body.warnings[0]!.message).toContain("*/*");
    expect(body.warnings[0]!.message).toContain("PASSTHROUGH_ZONE");
    expect(body.warnings[0]!.message).toContain("Recreate route");
    expect(body.domain.route).toMatchObject({ state: "missing", id: null });
    expect(await storedRouteId()).toBeNull();
    expect(cf.routesOf(Z1)).toEqual([]);
  });

  it("an identical route that already points at the relay is adopted; one that belongs to another Worker is reported", async () => {
    const cf = newFake({ routes: [{ zoneId: Z1, pattern: PATTERN, script: "relay" }] });
    const res = await add(cf);
    expect(res.status).toBe(201);
    expect((await json<{ warnings: unknown[] }>(res)).warnings).toEqual([]);
    expect(await storedRouteId()).toBe("route-seed-0");
    expect(await rows("SELECT detail FROM audit_log WHERE action = 'external_domain.create'")).toEqual([{ detail: expect.stringContaining("route=adopted") }]);

    await resetDb();
    cookie = await createSession();
    await insertDomain(DOMAIN, HOST_ZONE, Z1);
    const other = newFake({ routes: [{ zoneId: Z1, pattern: PATTERN, script: "something-else" }] });
    const w = (await json<{ warnings: Array<{ message: string }> }>(await add(other))).warnings;
    expect(w[0]!.message).toContain('sends traffic to "something-else"');
    expect(await storedRouteId()).toBeNull();
  });

  it("a missing token permission or a rate limit blocks the add: nothing is created or stored", async () => {
    const cf = newFake();
    cf.failOn("POST", ROUTES, 403, "Authentication error");
    const denied = await add(cf);
    expect([denied.status, (await errorOf(denied)).code]).toEqual([403, "missing_permission"]);
    expect((await errorOf(denied)).hint).toContain("Zone > Workers Routes > Edit");
    expect(await rows("SELECT id FROM domains WHERE mode = 'external'")).toEqual([]);

    cf.failOn("POST", ROUTES, 429, "slow down");
    const limited = await add(cf);
    expect([limited.status, (await errorOf(limited)).code]).toEqual([429, "rate_limited"]);
    expect(await rows("SELECT id FROM domains WHERE mode = 'external'")).toEqual([]);
  });

  it("when the database write fails the route is deleted again; if that fails too the owner is told which route is left", async () => {
    const cf = newFake();
    const res = await add(cf, {}, { env: { DB: failingDb(env.DB, /INSERT INTO domains/) } });
    expect(res.status).toBe(500);
    expect(cf.routesOf(Z1)).toEqual([]);
    expect(cf.callsTo("DELETE", ROUTES)).toHaveLength(1);

    const cf2 = newFake();
    cf2.failOn("DELETE", `${ROUTES}/route-1`, 403, "Authentication error");
    const res2 = await add(cf2, {}, { env: { DB: failingDb(env.DB, /INSERT INTO domains/) } });
    expect((await errorOf(res2)).hint).toContain("could not be deleted again");
    expect((await errorOf(res2)).hint).toContain("route-1");
  });

  it("an adopted route is not deleted when the database write fails (it was there before)", async () => {
    const cf = newFake({ routes: [{ zoneId: Z1, pattern: PATTERN, script: "relay" }] });
    const res = await add(cf, {}, { env: { DB: failingDb(env.DB, /INSERT INTO domains/) } });
    expect(res.status).toBe(500);
    expect(cf.routesOf(Z1)).toHaveLength(1);
    expect(cf.callsTo("DELETE", ROUTES)).toEqual([]);
  });

  it("two domains cannot share an address base (one route per base)", async () => {
    const cf = newFake();
    await addExternal();
    const res = await add(cf, { name: `proxy.${EXT}` }); // its default base is the same proxy.<EXT>
    expect([res.status, (await errorOf(res)).code]).toEqual([409, "proxy_base_taken"]);
    expect(cf.routesOf(Z1)).toHaveLength(1);
  });

  it("Recreate route: creates the missing route, stores its id, audits; does nothing when it exists", async () => {
    const cf = newFake();
    cf.rejectRoutePatterns(Z1);
    const domain = (await json<{ domain: ExternalDomainDto }>(await add(cf))).domain;
    cf.rejectRoutePatterns(Z1, false);

    const again = await recreate(cf, domain.id);
    expect(again.status).toBe(200);
    const body = await json<{ domain: ExternalDomainDto; changed: boolean; warnings: unknown[] }>(again);
    expect(body).toMatchObject({ changed: true, warnings: [] });
    expect(body.domain.route.state).toBe("present");
    expect(await storedRouteId()).toBe(body.domain.route.id);
    expect(cf.routesOf(Z1)).toEqual([[body.domain.route.id, PATTERN, "relay"]]);
    expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'external_domain.route'")).toEqual([{ result: "ok", detail: expect.stringContaining("created") }]);

    cf.calls.length = 0;
    expect((await json<{ changed: boolean }>(await recreate(cf, domain.id))).changed).toBe(false);
    expect(cf.callsTo("POST", ROUTES)).toEqual([]);

    cf.removeRoute(body.domain.route.id!); // deleted in the dashboard
    const third = await json<{ changed: boolean; domain: ExternalDomainDto }>(await recreate(cf, domain.id));
    expect(third.changed).toBe(true);
    expect(third.domain.route.id).not.toBe(body.domain.route.id);
  });

  it("Recreate route when Cloudflare still refuses: the same warning, no change; permission errors are real errors; unknown domain 404", async () => {
    const cf = newFake();
    cf.rejectRoutePatterns(Z1);
    const domain = (await json<{ domain: ExternalDomainDto }>(await add(cf))).domain;
    const refused = await json<{ changed: boolean; warnings: Array<{ code: string }> }>(await recreate(cf, domain.id));
    expect(refused).toMatchObject({ changed: false, warnings: [{ code: "route_pattern_rejected" }] });
    cf.rejectRoutePatterns(Z1, false);
    cf.failOn("POST", ROUTES, 403, "Authentication error");
    const denied = await recreate(cf, domain.id);
    expect([denied.status, (await errorOf(denied)).code]).toEqual([403, "missing_permission"]);
    expect((await recreate(cf, "nope")).status).toBe(404);
  });

  it("removing the domain deletes its route; a route that is already gone is fine", async () => {
    const cf = newFake();
    const domain = await addExternal();
    const res = await call(`/api/external-domains/${domain.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(await json(res)).toMatchObject({ deleted: true, routeDeleted: true });
    expect(cf.routesOf(Z1)).toEqual([]);
    expect(await rows("SELECT detail FROM audit_log WHERE action = 'external_domain.delete' AND result = 'ok'")).toEqual([{ detail: expect.stringContaining("route_deleted=true") }]);

    const cf2 = newFake();
    const d2 = await addExternal();
    cf2.removeRoute("route-1");
    expect(await json(await call(`/api/external-domains/${d2.id}`, { method: "DELETE", cookie, deps: cf2.deps() }))).toMatchObject({ deleted: true, routeDeleted: false });
  });

  it("if the route cannot be deleted the domain is kept, and sending the delete again finishes it", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.failOn("DELETE", `${ROUTES}/route-1`, 403, "Authentication error");
    const failed = await call(`/api/external-domains/${domain.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect([failed.status, (await errorOf(failed)).code]).toEqual([403, "missing_permission"]);
    expect((await errorOf(failed)).details).toMatchObject({ stage: "route" });
    expect((await errorOf(failed)).hint).toContain("send the delete again");
    expect(await rows("SELECT id FROM domains WHERE mode = 'external'")).toHaveLength(1);
    cf.clearFail("DELETE", `${ROUTES}/route-1`);
    expect((await call(`/api/external-domains/${domain.id}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);
    expect(await rows("SELECT id FROM domains WHERE mode = 'external'")).toEqual([]);
  });

  it("a domain without a managed route (pattern was refused) is removed without touching a route made by hand", async () => {
    const cf = newFake();
    cf.rejectRoutePatterns(Z1);
    const domain = (await json<{ domain: ExternalDomainDto }>(await add(cf))).domain;
    cf.addRoute(Z1, "*/*", "relay");
    const res = await call(`/api/external-domains/${domain.id}`, { method: "DELETE", cookie, deps: cf.deps() });
    expect(await json(res)).toMatchObject({ deleted: true, routeDeleted: false });
    expect(cf.routesOf(Z1)).toEqual([["route-1", "*/*", "relay"]]);
    expect(cf.callsTo("DELETE", ROUTES)).toEqual([]);
  });

  it("is cheap: adding a domain and listing it stay far below 50 subrequests", async () => {
    const cf = newFake();
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const res = await add(cf, {}, { env: { DB: m.db, RELAY_ROUTES: m.kv } });
    expect(res.status).toBe(201);
    expect(m.total() + cf.calls.length).toBeLessThanOrEqual(12);
    const m2 = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    await call("/api/external-domains", { cookie, env: { DB: m2.db, RELAY_ROUTES: m2.kv }, deps: cf.deps() });
    expect(cf.calls).toHaveLength(1);
    expect(m2.total() + cf.calls.length).toBeLessThanOrEqual(5);
  });

  it("the host zone setup stays read-only: it never creates or deletes a route", async () => {
    const cf = newFake();
    const domain = await addExternal();
    cf.calls.length = 0;
    await call(`/api/external-domains/${domain.id}/setup`, { cookie, deps: cf.deps(), env: { RELAY_WORKER_NAME: "relay" } });
    expect(cf.calls.every((c) => c.method === "GET")).toBe(true);
  });
});

