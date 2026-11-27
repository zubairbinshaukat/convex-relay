import { handle, parseRouteValue } from "@convex-relay/relay-core";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createCfClient } from "../src/cloudflare.js";
import type { Env } from "../src/index.js";
import { fakeCloudflare } from "./cf-fake.js";
import { clearKv, failingDb, failingKv, fetchFor, kvEntries } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { DOMAIN, Z1, convexUp, insertDomain, insertRoute, newFake } from "./seed.js";

const CLOUD = "quiz.proxy.rulebox.org";
const SITE = "quiz-site.proxy.rulebox.org";
const KV_CLOUD = '{"target":"https://gallant-civet-568.convex.cloud","v":1}';
const KV_SITE = '{"target":"https://gallant-civet-568.convex.site","v":1}';
const DOMAINS_PATH = "/accounts/acct-test/workers/domains";

let cookie: string;
beforeEach(async () => {
  await resetDb();
  await clearKv();
  cookie = await createSession();
  await insertDomain(DOMAIN, "rulebox.org", Z1);
});

type Fake = ReturnType<typeof fakeCloudflare>;
type CallOptions = NonNullable<Parameters<typeof call>[1]>;

const create = (cf: Fake, body: Record<string, unknown> = {}, extra: CallOptions & { fetch?: typeof fetch } = {}) => {
  const { fetch: fetchMock, ...rest } = extra;
  return call("/api/deployments", {
    body: { domainId: DOMAIN, name: "quiz", target: "gallant-civet-568", ...body },
    cookie,
    deps: { ...cf.deps(), fetch: fetchMock ?? convexUp("gallant-civet-568") },
    ...rest,
  });
};

interface ErrorBody {
  error: { code: string; message: string; hint: string; details?: Record<string, unknown> };
}
const errorOf = async (res: Response) => (await json<ErrorBody>(res)).error;

/** Nothing of a failed create may remain anywhere. */
async function expectNothingLeft(cf: Fake) {
  expect(await rows("SELECT id FROM routes")).toEqual([]);
  expect(await kvEntries()).toEqual({});
  expect(cf.workersDomains()).toEqual([]);
}

describe("POST /api/deployments: happy path", () => {
  it("creates a cloud + site pair: D1 rows, Custom Domains and KV entries", async () => {
    const cf = newFake();
    const res = await create(cf, { projectLabel: "  Quiz app  " });
    expect(res.status).toBe(201);
    const body = await json<{ group: string; routes: Array<Record<string, unknown>>; warnings: unknown[]; note: string }>(res);
    expect(body.group).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.warnings).toEqual([]);
    expect(body.note).toBe("Live everywhere within about 60 seconds.");
    expect(body.routes.map((r) => [r.kind, r.hostname, r.target, r.status])).toEqual([
      ["cloud", CLOUD, "https://gallant-civet-568.convex.cloud", "pending_cert"],
      ["site", SITE, "https://gallant-civet-568.convex.site", "pending_cert"],
    ]);
    expect(body.routes[0]).toMatchObject({ enabled: true, projectLabel: "Quiz app", domainId: DOMAIN, domainName: "rulebox.org", cfResourceType: "workers_domain", lastCheckedAt: null, statusDetail: null });

    const stored = await rows<Record<string, unknown>>(
      "SELECT hostname, kind, target_url, enabled, deployment_group, project_label, cf_resource_type, cf_resource_id, status, status_detail FROM routes ORDER BY kind",
    );
    expect(stored).toEqual([
      { hostname: CLOUD, kind: "cloud", target_url: "https://gallant-civet-568.convex.cloud", enabled: 1, deployment_group: body.group, project_label: "Quiz app", cf_resource_type: "workers_domain", cf_resource_id: "wd-1", status: "pending_cert", status_detail: null },
      { hostname: SITE, kind: "site", target_url: "https://gallant-civet-568.convex.site", enabled: 1, deployment_group: body.group, project_label: "Quiz app", cf_resource_type: "workers_domain", cf_resource_id: "wd-2", status: "pending_cert", status_detail: null },
    ]);
    expect(body.routes.map((r) => r.cfResourceId)).toEqual(["wd-1", "wd-2"]);

    // KV holds exactly what the relay reads (PRD 4.3): key = hostname, value = {"target":...,"v":1}.
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
    expect(cf.workersDomains().map((d) => [d.hostname, d.service, d.zone_id])).toEqual([[CLOUD, env.RELAY_WORKER_NAME, Z1], [SITE, env.RELAY_WORKER_NAME, Z1]]);

    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'deployment.create'")).toEqual([
      { actor: "owner", action: "deployment.create", subject: CLOUD, result: "ok" },
    ]);
  });

  it("calls Cloudflare in a small, fixed order: zone, DNS checks, then one attach per route", async () => {
    const cf = newFake();
    await create(cf);
    expect(cf.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /zones/${Z1}`,
      `GET /zones/${Z1}/dns_records`,
      `GET /zones/${Z1}/dns_records`,
      `PUT ${DOMAINS_PATH}`,
      `PUT ${DOMAINS_PATH}`,
    ]);
    expect(cf.calls[3]!.body).toEqual({ hostname: CLOUD, service: env.RELAY_WORKER_NAME, zone_id: Z1, environment: "production" });
  });

  it("creates only the cloud route with includeSite false, and probes only that origin", async () => {
    const cf = newFake();
    const fetchMock = convexUp("gallant-civet-568");
    const res = await create(cf, { includeSite: false }, { fetch: fetchMock });
    expect(res.status).toBe(201);
    expect((await json<{ routes: Array<{ kind: string }> }>(res)).routes.map((r) => r.kind)).toEqual(["cloud"]);
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD });
    expect(cf.workersDomains()).toHaveLength(1);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(["https://gallant-civet-568.convex.cloud/version"]);
  });

  it.each([
    ["a .convex.cloud URL", "https://gallant-civet-568.convex.cloud"],
    ["a .convex.site URL", "https://gallant-civet-568.convex.site/"],
    ["upper case and spaces", "  Gallant-Civet-568 "],
  ])("derives both targets from %s", async (_label, target) => {
    const cf = newFake();
    expect((await create(cf, { target })).status).toBe(201);
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
  });

  it("lower-cases the name and uses the bare zone when the proxy base is the zone", async () => {
    await env.DB.prepare("UPDATE domains SET proxy_base = 'rulebox.org'").run();
    const cf = newFake();
    const res = await create(cf, { name: "  QuIz " });
    expect((await json<{ routes: Array<{ hostname: string }> }>(res)).routes.map((r) => r.hostname)).toEqual(["quiz.rulebox.org", "quiz-site.rulebox.org"]);
  });

  it("stays small enough for the free plan (well under 50 subrequests)", async () => {
    const cf = newFake();
    const fetchMock = convexUp("gallant-civet-568");
    await create(cf, {}, { fetch: fetchMock });
    // 5 Cloudflare calls + 2 probes; D1 and KV calls add about 15 more (documented in the README).
    expect(cf.calls.length + fetchMock.mock.calls.length).toBeLessThanOrEqual(8);
  });
});

describe("POST /api/deployments: relay compatibility", () => {
  it("writes KV values the relay's own parser accepts, and the relay then reports the host as routed", async () => {
    const cf = newFake();
    await create(cf);
    for (const [host, origin] of [[CLOUD, "https://gallant-civet-568.convex.cloud"], [SITE, "https://gallant-civet-568.convex.site"]] as const) {
      const raw = await env.RELAY_ROUTES.get(host);
      expect(parseRouteValue(raw)).toEqual({ origin });
      const res = await handle(
        new Request(`https://${host}/_relay/health`),
        async (h) => parseRouteValue(await env.RELAY_ROUTES.get(h)),
        { fetch: async () => new Response("never forwarded") },
      );
      expect(await res.json()).toEqual({ ok: true, host, routed: true });
    }
  });
});

describe("POST /api/deployments: validation and edge cases", () => {
  it("E1: rejects an invalid subdomain label before touching Cloudflare", async () => {
    for (const name of ["Bad_Name", "-x", "x-", "a".repeat(64), "", "has.dot", "sp ace", "ü"]) {
      const cf = newFake();
      const res = await create(cf, { name });
      expect(res.status, name).toBe(400);
      expect((await errorOf(res)).code, name).toBe("invalid_name");
      expect(cf.calls, name).toHaveLength(0);
    }
    await expectNothingLeft(newFake());
  });

  it('E1: a name that is only too long once "-site" is added fails with the site route, passes without it', async () => {
    const name = "a".repeat(60);
    const withSite = await create(newFake(), { name });
    expect(withSite.status).toBe(400);
    const error = await errorOf(withSite);
    expect(error.code).toBe("invalid_name");
    expect(error.message).toContain("-site");
    expect((await create(newFake(), { name, includeSite: false })).status).toBe(201);
  });

  it("E4: rejects a full hostname longer than 253 characters", async () => {
    const base = ["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(55), "org"].join(".");
    await env.DB.prepare("UPDATE domains SET proxy_base = ?1").bind(base).run();
    for (const includeSite of [true, false]) {
      const cf = newFake();
      const res = await create(cf, { name: "n".repeat(20), includeSite });
      expect(res.status).toBe(400);
      expect((await errorOf(res)).code).toBe("hostname_too_long");
      expect(cf.calls).toHaveLength(0);
    }
  });

  it("E4: a hostname of exactly 253 characters is accepted by validation", async () => {
    // cloud = 253 chars; the site name would be longer, so use includeSite false.
    const base = ["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(48), "org"].join(".");
    const name = "n".repeat(253 - base.length - 1);
    await env.DB.prepare("UPDATE domains SET proxy_base = ?1").bind(base).run();
    const res = await create(newFake(), { name, includeSite: false });
    expect(res.status).toBe(201);
  });

  it.each([
    ["another host", "https://evil.example"],
    ["http", "http://gallant-civet-568.convex.cloud"],
    ["a port", "https://gallant-civet-568.convex.cloud:8443"],
    ["a path", "https://gallant-civet-568.convex.cloud/api"],
    ["credentials", "https://user:pw@gallant-civet-568.convex.cloud"],
    ["a nested host", "https://a.b.convex.cloud"],
    ["a lookalike", "https://gallant-civet-568.convex.cloud.evil.example"],
    ["garbage", "not a url"],
    ["empty", ""],
  ])("E5: rejects a target that is %s", async (_label, target) => {
    const cf = newFake();
    const fetchMock = fetchFor({});
    const res = await create(cf, { target }, { fetch: fetchMock });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("invalid_target");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cf.calls).toHaveLength(0);
    await expectNothingLeft(cf);
  });

  it("E2: answers 409 hostname_taken with the existing route id, and creates nothing", async () => {
    await insertRoute({ id: "existing-1", hostname: CLOUD });
    const cf = newFake();
    const res = await create(cf);
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error).toMatchObject({ code: "hostname_taken", hint: expect.stringContaining("existing-1"), details: { hostname: CLOUD, existingRouteId: "existing-1" } });
    expect(cf.callsTo("PUT", "/accounts")).toHaveLength(0);
    expect(await rows("SELECT id FROM routes")).toEqual([{ id: "existing-1" }]);
    expect(await kvEntries()).toEqual({});
  });

  it("audits a rejected create (error) with the actor and the reason", async () => {
    await insertRoute({ id: "existing-1", hostname: CLOUD });
    await create(newFake());
    await create(newFake(), { name: "Bad_Name" });
    expect(await rows("SELECT actor, action, subject, result, detail FROM audit_log ORDER BY id")).toEqual([
      { actor: "owner", action: "deployment.create", subject: `quiz on ${DOMAIN}`, result: "error", detail: "rejected: hostname_taken" },
      { actor: "owner", action: "deployment.create", subject: `bad_name on ${DOMAIN}`, result: "error", detail: "rejected: invalid_name" },
    ]);
  });

  it("E2: checks both hostnames before creating either (only the site name is taken)", async () => {
    await insertRoute({ id: "existing-2", hostname: SITE, kind: "site" });
    const cf = newFake();
    const res = await create(cf);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).details).toMatchObject({ hostname: SITE, existingRouteId: "existing-2" });
    expect(cf.calls).toHaveLength(0);
    expect(await rows("SELECT id FROM routes")).toEqual([{ id: "existing-2" }]);
    expect(await kvEntries()).toEqual({});
  });

  it("E2: the UNIQUE index guards a race, and the loser rolls back what it already created", async () => {
    const cf = newFake();
    // A concurrent request grabs the site hostname while this request attaches the first Custom Domain.
    let raced = false;
    const racing = {
      cfClient: (e: Env) =>
        createCfClient(e, {
          sleep: async () => {},
          fetch: async (input, init) => {
            const response = await cf.fetch(input, init);
            if (!raced && init?.method === "PUT") {
              raced = true;
              await insertRoute({ id: "winner", hostname: SITE, kind: "site", group: "other" });
            }
            return response;
          },
        }),
    };
    const res = await create(cf, {}, { deps: { ...racing, fetch: convexUp("gallant-civet-568") } });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "hostname_taken", details: { hostname: SITE, existingRouteId: "winner", stage: "insert", rolledBack: true } });
    expect(await rows("SELECT id FROM routes")).toEqual([{ id: "winner" }]);
    expect(await kvEntries()).toEqual({});
    expect(cf.workersDomains()).toEqual([]);
  });

  it("E3: refuses a hostname that already has a DNS record, naming the record type", async () => {
    const cf = newFake({ dnsRecords: [{ zoneId: Z1, name: CLOUD, type: "CNAME" }] });
    const res = await create(cf);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "dns_record_exists", message: expect.stringContaining("CNAME"), hint: expect.stringContaining("Delete that record"), details: { hostname: CLOUD } });
    expect(cf.callsTo("PUT", "/accounts")).toHaveLength(0);
    await expectNothingLeft(cf);
  });

  it("E3: checks the site hostname too, before anything is created", async () => {
    const cf = newFake({ dnsRecords: [{ zoneId: Z1, name: SITE }] });
    const res = await create(cf);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).details).toMatchObject({ hostname: SITE });
    await expectNothingLeft(cf);
  });

  it("E3: ignores records for other names", async () => {
    const cf = newFake({ dnsRecords: [{ zoneId: Z1, name: "other.proxy.rulebox.org" }] });
    expect((await create(cf)).status).toBe(201);
  });

  it("E3: maps the Custom Domain API's own conflict error to dns_record_exists and rolls back", async () => {
    const cf = newFake();
    cf.failOn("PUT", DOMAINS_PATH, 409, "Hostname 'x' already has externally managed DNS records", { when: (b) => (b as { hostname: string }).hostname === SITE });
    const res = await create(cf);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "dns_record_exists", details: { hostname: SITE, stage: "attach_domain", rolledBack: true } });
    await expectNothingLeft(cf);
  });

  it("E6: a failing probe answers 422 target_unreachable with probe details and creates nothing", async () => {
    const cf = newFake();
    const fetchMock = fetchFor({
      "https://gallant-civet-568.convex.cloud/version": new Response("gone", { status: 404 }),
      "https://gallant-civet-568.convex.site/version": new Response("ok", { status: 200 }),
    });
    const res = await create(cf, {}, { fetch: fetchMock });
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error).toMatchObject({ code: "target_unreachable", hint: expect.stringContaining("saveAnyway") });
    expect(error.details).toEqual({
      probes: [
        { kind: "cloud", url: "https://gallant-civet-568.convex.cloud/version", ok: false, status: 404, error: null },
        { kind: "site", url: "https://gallant-civet-568.convex.site/version", ok: true, status: 200, error: null },
      ],
    });
    expect(cf.callsTo("PUT", "/accounts")).toHaveLength(0);
    await expectNothingLeft(cf);
  });

  it("E6: saveAnyway creates the routes and returns a warning", async () => {
    const cf = newFake();
    const fetchMock = fetchFor({
      "https://gallant-civet-568.convex.cloud/version": new Error("connection refused"),
      "https://gallant-civet-568.convex.site/version": new DOMException("timed out", "TimeoutError"),
    });
    const res = await create(cf, { saveAnyway: true }, { fetch: fetchMock });
    expect(res.status).toBe(201);
    const body = await json<{ routes: unknown[]; warnings: Array<{ code: string; message: string }> }>(res);
    expect(body.routes).toHaveLength(2);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toMatchObject({ code: "target_unreachable", message: expect.stringContaining("network_error") });
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
  });

  it("E6: the DNS and duplicate checks run before the probe, so hard errors win", async () => {
    await insertRoute({ id: "existing-1", hostname: CLOUD });
    const fetchMock = fetchFor({});
    const res = await create(newFake(), {}, { fetch: fetchMock });
    expect((await errorOf(res)).code).toBe("hostname_taken");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a domain that does not exist, is external, is disabled, or has no zone", async () => {
    const cf = newFake();
    expect(await errorOf(await create(cf, { domainId: "nope" }))).toMatchObject({ code: "domain_not_found" });
    await insertDomain("ext", "ext.org", null, { mode: "external" });
    // External domains are supported now; one without a host zone is a misconfiguration (the Mode B flow is in external.test.ts).
    expect(await errorOf(await create(cf, { domainId: "ext" }))).toMatchObject({ code: "domain_misconfigured" });
    await env.DB.prepare("UPDATE domains SET enabled = 0 WHERE id = ?1").bind(DOMAIN).run();
    expect(await errorOf(await create(cf))).toMatchObject({ code: "domain_disabled" });
    await insertDomain("nozone", "nozone.org", null);
    expect(await errorOf(await create(cf, { domainId: "nozone" }))).toMatchObject({ code: "domain_misconfigured" });
    expect(cf.calls).toHaveLength(0);
  });

  it("E16: rejects a domain whose zone is gone from Cloudflare (domain_missing)", async () => {
    const cf = fakeCloudflare({ zones: [] });
    const res = await create(cf);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("domain_missing");
    expect(cf.callsTo("PUT", "/accounts")).toHaveLength(0);
  });

  it("validates the body strictly", async () => {
    const cf = newFake();
    for (const body of [{ extra: 1 }, { includeSite: "yes" }, { saveAnyway: 1 }, { projectLabel: "x".repeat(65) }, { projectLabel: "bad\nlabel" }, { domainId: "" }, { target: 5 }]) {
      const res = await create(cf, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await errorOf(res)).code).toBe("invalid_request");
    }
    expect((await call("/api/deployments", { rawBody: "{nope", cookie })).status).toBe(400);
    expect((await call("/api/deployments", { body: { name: "quiz", target: "x" }, cookie })).status).toBe(400);
    expect(cf.calls).toHaveLength(0);
  });

  it("answers 503 when the relay Worker name or the Cloudflare credentials are not configured", async () => {
    const cf = newFake();
    expect((await create(cf, {}, { env: { RELAY_WORKER_NAME: "REPLACE_ME" } })).status).toBe(503);
    const res = await call("/api/deployments", { body: { domainId: DOMAIN, name: "quiz", target: "gallant-civet-568" }, cookie, env: { CF_ACCOUNT_ID: "REPLACE_ME" } });
    expect(res.status).toBe(503);
  });
});

describe("POST /api/deployments: Cloudflare errors (E12, E13)", () => {
  it("reports the exact missing permission when the DNS read is refused", async () => {
    const cf = newFake();
    cf.failOn("GET", `/zones/${Z1}/dns_records`, 403, "Authentication error");
    const res = await create(cf);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toMatchObject({ code: "missing_permission", hint: expect.stringContaining('"Zone > DNS > Edit"') });
    await expectNothingLeft(cf);
  });

  it("surfaces a persistent 429 as rate_limited after the client's retries, and rolls back", async () => {
    const cf = newFake();
    cf.failOn("PUT", DOMAINS_PATH, 429, "Rate limited", { when: (b) => (b as { hostname: string }).hostname === SITE });
    const res = await create(cf);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toMatchObject({ code: "rate_limited", details: { rolledBack: true } });
    expect(cf.callsTo("PUT", DOMAINS_PATH).filter((c) => (c.body as { hostname: string }).hostname === SITE)).toHaveLength(3);
    await expectNothingLeft(cf);
  });
});

describe("POST /api/deployments: rollback (E7)", () => {
  it("attach fails for the first route: nothing is left", async () => {
    const cf = newFake();
    cf.failOn("PUT", DOMAINS_PATH, 400, "bad request");
    const res = await create(cf);
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toMatchObject({ code: "cloudflare_error", hint: expect.stringContaining("rolled back"), details: { stage: "attach_domain", rolledBack: true, leftovers: [] } });
    await expectNothingLeft(cf);
    expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'deployment.create'")).toEqual([
      { result: "error", detail: "failed at attach_domain: cloudflare_error; rollback complete" },
    ]);
  });

  it("attach fails for the SECOND route: the first route is fully removed (D1 row, Custom Domain, KV key)", async () => {
    const cf = newFake();
    cf.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => (b as { hostname: string }).hostname === SITE });
    const res = await create(cf);
    expect(res.status).toBe(502);
    // The first route really was created before the failure...
    expect(cf.callsTo("PUT", DOMAINS_PATH)).toHaveLength(2);
    // ...and is gone again.
    await expectNothingLeft(cf);
    expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(1);
  });

  it("KV put fails for the first route: the Custom Domain is detached and the row removed", async () => {
    const cf = newFake();
    const res = await create(cf, {}, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") } });
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toMatchObject({ code: "kv_write_failed", details: { stage: "kv_put", rolledBack: true } });
    await expectNothingLeft(cf);
  });

  it("KV put fails for the second route: both routes are removed", async () => {
    const cf = newFake();
    const res = await create(cf, {}, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip: 1 }) } });
    expect(res.status).toBe(502);
    expect((await errorOf(res)).code).toBe("kv_write_failed");
    await expectNothingLeft(cf);
    expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(2);
  });

  it("D1 status update fails (step d): the Custom Domain is detached and the KV key removed (PRD M2 acceptance)", async () => {
    const cf = newFake();
    const res = await create(cf, {}, { env: { DB: failingDb(env.DB, /SET status = 'pending_cert'/) } });
    expect(res.status).toBe(500);
    expect(await errorOf(res)).toMatchObject({ code: "database_error", details: { stage: "set_status", rolledBack: true } });
    // The domain had been attached and the key written before the D1 update failed...
    expect(cf.callsTo("PUT", DOMAINS_PATH)).toHaveLength(1);
    // ...and both are gone.
    await expectNothingLeft(cf);
  });

  it("D1 status update fails for the second route: the first route is removed as well", async () => {
    const cf = newFake();
    const res = await create(cf, {}, { env: { DB: failingDb(env.DB, /SET status = 'pending_cert'/, { skip: 1 }) } });
    expect(res.status).toBe(500);
    await expectNothingLeft(cf);
    expect(cf.callsTo("PUT", DOMAINS_PATH)).toHaveLength(2);
    expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(2);
  });

  it("storing the Custom Domain id fails: the domain is still detached (the id was kept in memory)", async () => {
    const cf = newFake();
    const res = await create(cf, {}, { env: { DB: failingDb(env.DB, /SET cf_resource_type = 'workers_domain'/) } });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).details).toMatchObject({ stage: "store_domain_id", rolledBack: true });
    await expectNothingLeft(cf);
  });

  it("the very first insert fails: nothing was created and nothing is left", async () => {
    const cf = newFake();
    const res = await create(cf, {}, { env: { DB: failingDb(env.DB, /INSERT INTO routes/) } });
    expect(res.status).toBe(500);
    await expectNothingLeft(cf);
    expect(cf.callsTo("PUT", DOMAINS_PATH)).toHaveLength(0);
  });

  describe("when an undo step itself fails", () => {
    it("detaching fails: the row is kept as error and names the Custom Domain that is left", async () => {
      const cf = newFake();
      cf.failOn("DELETE", `${DOMAINS_PATH}/wd-1`, 403, "Authentication error");
      const res = await create(cf, {}, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") } });
      expect(res.status).toBe(502);
      const error = await errorOf(res);
      expect(error).toMatchObject({ code: "kv_write_failed", hint: expect.stringContaining("Rollback incomplete") });
      expect(error.details).toMatchObject({ rolledBack: false, leftovers: [{ hostname: CLOUD, items: [expect.stringContaining("Workers Custom Domain wd-1")] }] });
      const [row] = await rows<{ id: string; status: string; status_detail: string; cf_resource_id: string }>("SELECT id, status, status_detail, cf_resource_id FROM routes");
      expect(row).toMatchObject({ status: "error", cf_resource_id: "wd-1" });
      expect(row!.status_detail).toContain("Workers Custom Domain wd-1 (missing_permission)");
      expect(row!.status_detail).toContain(`DELETE /api/routes/${row!.id}`);
      expect(cf.workersDomains()).toHaveLength(1);
      expect(await kvEntries()).toEqual({});
      expect(await rows("SELECT detail FROM audit_log WHERE action = 'deployment.create'")).toEqual([
        { detail: expect.stringContaining("rollback incomplete") },
      ]);
    });

    it("the KV delete fails: the row is kept as error and names the key; the domain is detached", async () => {
      const cf = newFake();
      const kv = failingKv(failingKv(env.RELAY_ROUTES, "put", { skip: 1 }), "delete");
      const res = await create(cf, {}, { env: { RELAY_ROUTES: kv } });
      expect(res.status).toBe(502);
      expect(cf.workersDomains()).toEqual([]);
      // Newest first: the second route is cleaned up (and its delete fails), then the first (its delete fails too).
      const stored = await rows<{ hostname: string; status: string; status_detail: string; cf_resource_id: string | null }>(
        "SELECT hostname, status, status_detail, cf_resource_id FROM routes ORDER BY kind",
      );
      expect(stored.map((r) => [r.hostname, r.status, r.cf_resource_id])).toEqual([[CLOUD, "error", null], [SITE, "error", null]]);
      expect(stored[0]!.status_detail).toContain(`KV key ${CLOUD}`);
      expect(stored[1]!.status_detail).toContain(`KV key ${SITE}`);
    });

    it("deleting the D1 row fails: the row is marked error and the database row is named", async () => {
      const cf = newFake();
      const db = failingDb(failingDb(env.DB, /SET status = 'pending_cert'/), /DELETE FROM routes/);
      const res = await create(cf, {}, { env: { DB: db } });
      expect(res.status).toBe(500);
      const [row] = await rows<{ status: string; status_detail: string }>("SELECT status, status_detail FROM routes");
      expect(row!.status).toBe("error");
      expect(row!.status_detail).toContain("database row");
      expect(cf.workersDomains()).toEqual([]);
      expect(await kvEntries()).toEqual({});
    });

    it("the first route is kept as error while the failing route is fully removed", async () => {
      const cf = newFake();
      // Second attach fails; the first route's detach fails too.
      cf.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => (b as { hostname: string }).hostname === SITE });
      cf.failOn("DELETE", `${DOMAINS_PATH}/wd-1`, 403, "Authentication error");
      const res = await create(cf);
      expect(res.status).toBe(502);
      expect((await errorOf(res)).details).toMatchObject({ rolledBack: false, leftovers: [{ hostname: CLOUD }] });
      const stored = await rows<{ hostname: string; status: string }>("SELECT hostname, status FROM routes");
      expect(stored).toEqual([{ hostname: CLOUD, status: "error" }]);
      // The KV key of the kept route was removed, so nothing is served.
      expect(await kvEntries()).toEqual({});
    });
  });
});
