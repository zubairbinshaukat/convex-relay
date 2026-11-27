import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { clearKv, beforeRun, failingDb, failingKv, kvEntries } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { DOMAIN, Z1, createPair, insertDomain, insertRoute, newFake } from "./seed.js";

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

type Fake = ReturnType<typeof newFake>;
type CallOptions = NonNullable<Parameters<typeof call>[1]>;
interface ErrorBody {
  error: { code: string; message: string; hint: string; details?: Record<string, unknown> };
}
const errorOf = async (res: Response) => (await json<ErrorBody>(res)).error;

interface RouteJson {
  id: string;
  hostname: string;
  kind: string;
  target: string;
  enabled: boolean;
  status: string;
  statusDetail: string | null;
  projectLabel: string | null;
  deploymentGroup: string;
  domainName: string;
  updatedAt: string;
  lastCheckedAt: string | null;
}

const patch = (id: string, body: unknown, cf?: Fake, extra: CallOptions = {}) =>
  call(`/api/routes/${id}`, { method: "PATCH", body, cookie, ...(cf ? { deps: cf.deps() } : {}), ...extra });
const remove = (id: string, cf: Fake, extra: CallOptions = {}) => call(`/api/routes/${id}`, { method: "DELETE", cookie, deps: cf.deps(), ...extra });
const get = (path: string) => call(path, { cookie });
const dbRow = async (id: string) => (await rows<Record<string, unknown>>("SELECT * FROM routes WHERE id = ?1", id))[0];

describe("GET /api/routes", () => {
  it("lists routes with domain name, kind, target, status and cached fields, newest group first", async () => {
    const cf = newFake();
    const a = await createPair(cookie, cf, { name: "quiz", label: "Quiz" });
    const res = await get("/api/routes");
    expect(res.status).toBe(200);
    const { routes } = await json<{ routes: RouteJson[] }>(res);
    expect(routes.map((r) => [r.hostname, r.kind])).toEqual([[CLOUD, "cloud"], [SITE, "site"]]);
    expect(routes[0]).toEqual({
      id: a.cloud.id,
      hostname: CLOUD,
      kind: "cloud",
      target: "https://gallant-civet-568.convex.cloud",
      enabled: true,
      status: "pending_cert",
      statusDetail: null,
      lastCheckedAt: null,
      projectLabel: "Quiz",
      deploymentGroup: a.group,
      domainId: DOMAIN,
      domainName: "rulebox.org",
      cfResourceType: "workers_domain",
      cfResourceId: "wd-1",
      createdAt: expect.any(String),
      updatedAt: a.cloud.updatedAt,
    });
    // ECH is never computed here: no Cloudflare call at all.
    const before = cf.calls.length;
    await get("/api/routes");
    expect(cf.calls.length).toBe(before);
    expect(Object.keys(routes[0]!)).not.toContain("echOn");
  });

  it("filters by domainId, status and hostname search", async () => {
    await insertDomain("dom-2", "other.org", Z1, { proxyBase: "o.other.org" });
    await insertRoute({ id: "r1", hostname: "alpha.proxy.rulebox.org", status: "active", createdAt: "2026-01-01T00:00:00.000Z" });
    await insertRoute({ id: "r2", hostname: "beta.proxy.rulebox.org", status: "pending_cert", createdAt: "2026-01-02T00:00:00.000Z" });
    await insertRoute({ id: "r3", hostname: "alpha.o.other.org", domainId: "dom-2", status: "error", createdAt: "2026-01-03T00:00:00.000Z" });
    const ids = async (query: string) => (await json<{ routes: Array<{ id: string }> }>(await get(`/api/routes${query}`))).routes.map((r) => r.id);

    expect(await ids("")).toEqual(["r3", "r2", "r1"]);
    expect(await ids(`?domainId=${DOMAIN}`)).toEqual(["r2", "r1"]);
    expect(await ids("?domainId=dom-2")).toEqual(["r3"]);
    expect(await ids("?status=active")).toEqual(["r1"]);
    expect(await ids("?status=error&domainId=dom-2")).toEqual(["r3"]);
    expect(await ids("?status=disabled")).toEqual([]);
    expect(await ids("?q=alpha")).toEqual(["r3", "r1"]);
    expect(await ids("?q=ALPHA.proxy")).toEqual(["r1"]);
    expect(await ids("?q=other.org&status=error")).toEqual(["r3"]);
    // Search text is literal: no LIKE wildcards.
    expect(await ids("?q=%25")).toEqual([]);
    expect(await ids("?q=_")).toEqual([]);
    expect(await ids("?q=")).toEqual(["r3", "r2", "r1"]);
  });

  it("rejects unknown filters and statuses", async () => {
    expect((await get("/api/routes?status=weird")).status).toBe(400);
    expect((await get("/api/routes?kind=cloud")).status).toBe(400);
    expect(await errorOf(await get("/api/routes?status=weird"))).toMatchObject({ code: "invalid_request" });
  });

  it("returns an empty list when there are no routes", async () => {
    expect(await json(await get("/api/routes"))).toEqual({ routes: [] });
  });
});

describe("GET /api/routes/:id", () => {
  it("returns the route, its domain, the sibling route and env lines for Vite, Next.js and generic use", async () => {
    const cf = newFake();
    const pair = await createPair(cookie, cf);
    const res = await get(`/api/routes/${pair.cloud.id}`);
    expect(res.status).toBe(200);
    const body = await json<{ route: RouteJson; domain: unknown; siblings: RouteJson[]; url: string; env: Record<string, string> }>(res);
    expect(body.route).toMatchObject({ id: pair.cloud.id, hostname: CLOUD });
    expect(body.domain).toEqual({ id: DOMAIN, name: "rulebox.org", mode: "cloudflare", proxyBase: "proxy.rulebox.org", enabled: true });
    expect(body.siblings.map((r) => [r.id, r.kind])).toEqual([[pair.site.id, "site"]]);
    expect(body.url).toBe(`https://${CLOUD}`);
    expect(body.env).toEqual({
      vite: `VITE_CONVEX_URL=https://${CLOUD}\nCONVEX_SITE_URL=https://${SITE}`,
      next: `NEXT_PUBLIC_CONVEX_URL=https://${CLOUD}\nCONVEX_SITE_URL=https://${SITE}`,
      generic: `CONVEX_URL=https://${CLOUD}\nCONVEX_SITE_URL=https://${SITE}`,
    });
  });

  it("gives the same env lines from the site route and lists the cloud route as sibling", async () => {
    const pair = await createPair(cookie, newFake());
    const body = await json<{ route: RouteJson; siblings: RouteJson[]; url: string; env: { vite: string } }>(await get(`/api/routes/${pair.site.id}`));
    expect(body.route.kind).toBe("site");
    expect(body.siblings.map((r) => r.id)).toEqual([pair.cloud.id]);
    expect(body.url).toBe(`https://${SITE}`);
    expect(body.env.vite).toBe(`VITE_CONVEX_URL=https://${CLOUD}\nCONVEX_SITE_URL=https://${SITE}`);
  });

  it("omits the site line for a deployment without a site route", async () => {
    const cf = newFake();
    const res = await call("/api/deployments", { body: { domainId: DOMAIN, name: "solo", target: "gallant-civet-568", includeSite: false }, cookie, deps: { ...cf.deps(), fetch: async () => new Response("1") } });
    const { routes } = await json<{ routes: Array<{ id: string }> }>(res);
    const body = await json<{ siblings: unknown[]; env: Record<string, string> }>(await get(`/api/routes/${routes[0]!.id}`));
    expect(body.siblings).toEqual([]);
    expect(body.env).toEqual({
      vite: "VITE_CONVEX_URL=https://solo.proxy.rulebox.org",
      next: "NEXT_PUBLIC_CONVEX_URL=https://solo.proxy.rulebox.org",
      generic: "CONVEX_URL=https://solo.proxy.rulebox.org",
    });
  });

  it("answers 404 for an unknown id and 400 for a malformed one", async () => {
    expect(await errorOf(await get("/api/routes/missing"))).toMatchObject({ code: "route_not_found" });
    expect((await get("/api/routes/bad%20id")).status).toBe(400);
  });
});

describe("PATCH /api/routes/:id", () => {
  it("answers 409 conflict for a stale expectedUpdatedAt (E14) and changes nothing", async () => {
    const cf = newFake();
    const pair = await createPair(cookie, cf);
    const first = await patch(pair.cloud.id, { projectLabel: "One", expectedUpdatedAt: pair.cloud.updatedAt });
    expect(first.status).toBe(200);
    const stale = await patch(pair.cloud.id, { projectLabel: "Two", enabled: false, expectedUpdatedAt: pair.cloud.updatedAt });
    expect(stale.status).toBe(409);
    expect(await errorOf(stale)).toMatchObject({ code: "conflict", hint: expect.stringContaining("Reload") });
    expect(await dbRow(pair.cloud.id)).toMatchObject({ project_label: "One", enabled: 1 });
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
  });

  it("answers 409 when a concurrent edit lands between the read and the conditional write", async () => {
    const pair = await createPair(cookie, newFake());
    const db = beforeRun(env.DB, /SET target_url = \?3/, async () => {
      await env.DB.prepare("UPDATE routes SET updated_at = '2099-01-01T00:00:00.000Z' WHERE id = ?1").bind(pair.cloud.id).run();
    });
    const res = await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, undefined, { env: { DB: db } });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe("conflict");
    expect(await dbRow(pair.cloud.id)).toMatchObject({ enabled: 1, status: "pending_cert" });
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
  });

  it("requires expectedUpdatedAt and at least one change, and rejects unknown fields", async () => {
    const pair = await createPair(cookie, newFake());
    for (const body of [{ enabled: false }, { expectedUpdatedAt: pair.cloud.updatedAt }, { enabled: "no", expectedUpdatedAt: pair.cloud.updatedAt }, { hostname: "x.y.z", enabled: true, expectedUpdatedAt: pair.cloud.updatedAt }, { projectLabel: "x".repeat(65), expectedUpdatedAt: pair.cloud.updatedAt }]) {
      const res = await patch(pair.cloud.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await errorOf(res)).code).toBe("invalid_request");
    }
    expect((await patch("missing", { enabled: false, expectedUpdatedAt: "x" })).status).toBe(404);
  });

  it("edits the label without touching KV or Cloudflare, and bumps updatedAt", async () => {
    const cf = newFake();
    const pair = await createPair(cookie, cf);
    const callsBefore = cf.calls.length;
    const res = await patch(pair.cloud.id, { projectLabel: "  Quiz  ", expectedUpdatedAt: pair.cloud.updatedAt }, cf, { env: { RELAY_ROUTES: failingKv(failingKv(env.RELAY_ROUTES, "put"), "delete") } });
    expect(res.status).toBe(200);
    const body = await json<{ route: RouteJson; note: string }>(res);
    expect(body.route).toMatchObject({ projectLabel: "Quiz", status: "pending_cert", enabled: true });
    expect(body.route.updatedAt > pair.cloud.updatedAt).toBe(true);
    expect(body.note).toBe("Live everywhere within about 60 seconds.");
    expect(cf.calls.length).toBe(callsBefore);
    // Clearing the label.
    const cleared = await patch(pair.cloud.id, { projectLabel: null, expectedUpdatedAt: body.route.updatedAt });
    expect((await json<{ route: RouteJson }>(cleared)).route.projectLabel).toBeNull();
    const empty = await patch(pair.cloud.id, { projectLabel: "  ", expectedUpdatedAt: (await json<{ route: RouteJson }>(cleared)).route.updatedAt });
    expect((await json<{ route: RouteJson }>(empty)).route.projectLabel).toBeNull();
  });

  describe("target", () => {
    it.each([
      ["a deployment name", "happy-otter-123", "https://happy-otter-123.convex.cloud"],
      ["a .convex.cloud URL", "https://happy-otter-123.convex.cloud/", "https://happy-otter-123.convex.cloud"],
    ])("changes the target of a cloud route from %s and rewrites KV", async (_label, target, origin) => {
      const pair = await createPair(cookie, newFake());
      const res = await patch(pair.cloud.id, { target, expectedUpdatedAt: pair.cloud.updatedAt });
      expect(res.status).toBe(200);
      expect((await json<{ route: RouteJson }>(res)).route.target).toBe(origin);
      expect(await kvEntries()).toEqual({ [CLOUD]: JSON.stringify({ target: origin, v: 1 }), [SITE]: KV_SITE });
      expect(await dbRow(pair.cloud.id)).toMatchObject({ target_url: origin });
    });

    it("keeps the kind: a bare name on a site route becomes the .convex.site origin", async () => {
      const pair = await createPair(cookie, newFake());
      const res = await patch(pair.site.id, { target: "happy-otter-123", expectedUpdatedAt: pair.site.updatedAt });
      expect((await json<{ route: RouteJson }>(res)).route.target).toBe("https://happy-otter-123.convex.site");
      expect((await kvEntries())[SITE]).toBe('{"target":"https://happy-otter-123.convex.site","v":1}');
    });

    it("rejects a URL of the other kind (cloud <-> site)", async () => {
      const pair = await createPair(cookie, newFake());
      const wrongCloud = await patch(pair.cloud.id, { target: "https://happy-otter-123.convex.site", expectedUpdatedAt: pair.cloud.updatedAt });
      expect(wrongCloud.status).toBe(400);
      expect((await errorOf(wrongCloud)).code).toBe("target_kind_mismatch");
      const wrongSite = await patch(pair.site.id, { target: "https://happy-otter-123.convex.cloud", expectedUpdatedAt: pair.site.updatedAt });
      expect((await errorOf(wrongSite)).code).toBe("target_kind_mismatch");
      expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
      expect(await dbRow(pair.cloud.id)).toMatchObject({ target_url: "https://gallant-civet-568.convex.cloud" });
    });

    it.each(["https://evil.example", "http://x.convex.cloud", "https://x.convex.cloud:444", "https://x.convex.cloud/a", "nope nope", ""])(
      "re-validates against the allow-list: %j is rejected",
      async (target) => {
        const pair = await createPair(cookie, newFake());
        const res = await patch(pair.cloud.id, { target, expectedUpdatedAt: pair.cloud.updatedAt });
        expect(res.status).toBe(400);
        expect((await errorOf(res)).code).toBe("invalid_target");
        expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
      },
    );

    it("does not write KV for a disabled route", async () => {
      const pair = await createPair(cookie, newFake());
      const off = await json<{ route: RouteJson }>(await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }));
      const res = await patch(pair.cloud.id, { target: "happy-otter-123", expectedUpdatedAt: off.route.updatedAt });
      expect(res.status).toBe(200);
      expect(await kvEntries()).toEqual({ [SITE]: KV_SITE });
      expect(await dbRow(pair.cloud.id)).toMatchObject({ target_url: "https://happy-otter-123.convex.cloud", status: "disabled", enabled: 0 });
    });
  });

  describe("enable / disable (E18)", () => {
    it("disabling removes the KV key, keeps the hostname and the Custom Domain, and sets status disabled", async () => {
      const cf = newFake();
      const pair = await createPair(cookie, cf);
      const res = await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, cf);
      expect(res.status).toBe(200);
      expect((await json<{ route: RouteJson }>(res)).route).toMatchObject({ enabled: false, status: "disabled", statusDetail: "Disabled by the owner (was pending_cert).", hostname: CLOUD });
      expect(await kvEntries()).toEqual({ [SITE]: KV_SITE });
      expect(cf.workersDomains().map((d) => d.hostname)).toEqual([CLOUD, SITE]);
      expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(0);
      expect(await rows("SELECT subject, result, detail FROM audit_log WHERE action = 'route.update'")).toEqual([
        { subject: CLOUD, result: "ok", detail: "fields=enabled enabled=false" },
      ]);
    });

    it("re-enabling writes KV again and returns to pending_cert", async () => {
      const pair = await createPair(cookie, newFake());
      const off = await json<{ route: RouteJson }>(await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }));
      const on = await patch(pair.cloud.id, { enabled: true, expectedUpdatedAt: off.route.updatedAt });
      expect((await json<{ route: RouteJson }>(on)).route).toMatchObject({ enabled: true, status: "pending_cert", statusDetail: null });
      expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
    });

    it("re-enabling a route that was active goes back to active", async () => {
      const pair = await createPair(cookie, newFake());
      await env.DB.prepare("UPDATE routes SET status = 'active' WHERE id = ?1").bind(pair.cloud.id).run();
      const off = await json<{ route: RouteJson }>(await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }));
      expect(off.route.statusDetail).toBe("Disabled by the owner (was active).");
      const on = await json<{ route: RouteJson }>(await patch(pair.cloud.id, { enabled: true, expectedUpdatedAt: off.route.updatedAt }));
      expect(on.route.status).toBe("active");
    });

    it("disabling an already disabled route is a no-op for KV", async () => {
      const pair = await createPair(cookie, newFake());
      const off = await json<{ route: RouteJson }>(await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }));
      const again = await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: off.route.updatedAt }, undefined, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "delete") } });
      expect(again.status).toBe(200);
      expect((await json<{ route: RouteJson }>(again)).route).toMatchObject({ status: "disabled", statusDetail: "Disabled by the owner (was pending_cert)." });
    });

    it("refuses to edit a route that is still provisioning", async () => {
      await insertRoute({ id: "busy", hostname: CLOUD, status: "provisioning" });
      const res = await patch("busy", { enabled: false, expectedUpdatedAt: "2026-01-02T00:00:00.000Z" });
      expect(res.status).toBe(409);
      expect((await errorOf(res)).code).toBe("route_busy");
    });
  });

  describe("KV failure reverts D1", () => {
    const expectUntouched = async (pair: { cloud: { id: string; updatedAt: string } }) => {
      expect(await dbRow(pair.cloud.id)).toMatchObject({
        enabled: 1,
        status: "pending_cert",
        status_detail: null,
        target_url: "https://gallant-civet-568.convex.cloud",
        updated_at: pair.cloud.updatedAt,
      });
    };

    it("a failed KV delete while disabling leaves the route enabled and the key in place", async () => {
      const pair = await createPair(cookie, newFake());
      const res = await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, undefined, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "delete") } });
      expect(res.status).toBe(502);
      expect(await errorOf(res)).toMatchObject({ code: "kv_write_failed", hint: expect.stringContaining("reverted") });
      await expectUntouched(pair);
      expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
      expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'route.update'")).toEqual([
        { result: "error", detail: "kv delete failed; reverted; fields=enabled" },
      ]);
    });

    it("a failed KV put while enabling leaves the route disabled", async () => {
      const pair = await createPair(cookie, newFake());
      const off = await json<{ route: RouteJson }>(await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }));
      const res = await patch(pair.cloud.id, { enabled: true, expectedUpdatedAt: off.route.updatedAt }, undefined, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") } });
      expect(res.status).toBe(502);
      expect(await dbRow(pair.cloud.id)).toMatchObject({ enabled: 0, status: "disabled", status_detail: "Disabled by the owner (was pending_cert).", updated_at: off.route.updatedAt });
      expect(await kvEntries()).toEqual({ [SITE]: KV_SITE });
    });

    it("a failed KV put on a target change restores the old target", async () => {
      const pair = await createPair(cookie, newFake());
      const res = await patch(pair.cloud.id, { target: "happy-otter-123", projectLabel: "New", expectedUpdatedAt: pair.cloud.updatedAt }, undefined, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") } });
      expect(res.status).toBe(502);
      await expectUntouched(pair);
      expect((await dbRow(pair.cloud.id))!["project_label"]).toBeNull();
      expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
      // The caller's token is still valid because the version was restored.
      expect((await patch(pair.cloud.id, { projectLabel: "Retry", expectedUpdatedAt: pair.cloud.updatedAt })).status).toBe(200);
    });

    it("if the revert itself fails the route is marked error and the answer says so", async () => {
      const pair = await createPair(cookie, newFake());
      const env2 = { DB: failingDb(env.DB, /SET target_url = \?3/, { skip: 1 }), RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") };
      const res = await patch(pair.cloud.id, { target: "happy-otter-123", expectedUpdatedAt: pair.cloud.updatedAt }, undefined, { env: env2 });
      expect(res.status).toBe(502);
      expect((await errorOf(res)).hint).toContain("could not be reverted");
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "error", status_detail: expect.stringContaining("KV may be out of sync") });
      expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'route.update'")).toEqual([
        { result: "error", detail: expect.stringContaining("NOT reverted") },
      ]);
    });
  });

  it("answers 500 database_error and writes no KV when the D1 write fails", async () => {
    const pair = await createPair(cookie, newFake());
    const res = await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, undefined, { env: { DB: failingDb(env.DB, /SET target_url = \?3/) } });
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("database_error");
    expect(await kvEntries()).toEqual({ [CLOUD]: KV_CLOUD, [SITE]: KV_SITE });
  });
});

describe("DELETE /api/routes/:id", () => {
  it("removes the KV key, detaches the Custom Domain and deletes the row, leaving the sibling alone", async () => {
    const cf = newFake();
    const pair = await createPair(cookie, cf);
    const res = await remove(pair.cloud.id, cf);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ deleted: true, id: pair.cloud.id, hostname: CLOUD, reminder: [] });
    expect(await kvEntries()).toEqual({ [SITE]: KV_SITE });
    expect(cf.workersDomains().map((d) => d.hostname)).toEqual([SITE]);
    expect(await rows("SELECT id FROM routes")).toEqual([{ id: pair.site.id }]);
    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'route.delete'")).toEqual([
      { actor: "owner", action: "route.delete", subject: CLOUD, result: "ok" },
    ]);
    expect(cf.callsTo("DELETE", DOMAINS_PATH).map((c) => c.path)).toEqual([`${DOMAINS_PATH}/wd-1`]);
  });

  it("answers 404 for an unknown route and a second DELETE of a finished one", async () => {
    const cf = newFake();
    expect(await errorOf(await remove("missing", cf))).toMatchObject({ code: "route_not_found" });
    const pair = await createPair(cookie, cf);
    expect((await remove(pair.cloud.id, cf)).status).toBe(200);
    expect((await remove(pair.cloud.id, cf)).status).toBe(404);
    expect(cf.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("removes a disabled route (no KV key to delete)", async () => {
    const cf = newFake();
    const pair = await createPair(cookie, cf);
    await patch(pair.cloud.id, { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, cf);
    expect((await remove(pair.cloud.id, cf)).status).toBe(200);
    expect(cf.workersDomains().map((d) => d.hostname)).toEqual([SITE]);
  });

  describe("resumes after a partial failure", () => {
    it("Cloudflare detach fails: KV is already gone, the row is kept as error, and a retry finishes", async () => {
      const cf = newFake();
      const pair = await createPair(cookie, cf);
      cf.failOn("DELETE", `${DOMAINS_PATH}/wd-1`, 403, "Authentication error", { times: 1 });
      const first = await remove(pair.cloud.id, cf);
      expect(first.status).toBe(403);
      expect(await errorOf(first)).toMatchObject({ code: "missing_permission", hint: expect.stringContaining("send DELETE again"), details: { stage: "custom_domain" } });
      expect(await kvEntries()).toEqual({ [SITE]: KV_SITE });
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "error", status_detail: expect.stringContaining("Delete incomplete at custom_domain: missing_permission") });
      expect(cf.workersDomains()).toHaveLength(2);
      expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'route.delete'")).toEqual([
        { result: "error", detail: expect.stringContaining("Delete incomplete at custom_domain") },
      ]);

      const second = await remove(pair.cloud.id, cf);
      expect(second.status).toBe(200);
      expect(cf.workersDomains().map((d) => d.hostname)).toEqual([SITE]);
      expect(await rows("SELECT id FROM routes")).toEqual([{ id: pair.site.id }]);
    });

    it("KV delete fails first: the Custom Domain is not touched yet; the retry completes", async () => {
      const cf = newFake();
      const pair = await createPair(cookie, cf);
      const first = await remove(pair.cloud.id, cf, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "delete", { times: 1 }) } });
      expect(first.status).toBe(502);
      expect((await errorOf(first)).code).toBe("kv_write_failed");
      expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(0);
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "error", status_detail: expect.stringContaining("Delete incomplete at kv") });
      expect((await remove(pair.cloud.id, cf)).status).toBe(200);
      expect(await kvEntries()).toEqual({ [SITE]: KV_SITE });
      expect(cf.workersDomains().map((d) => d.hostname)).toEqual([SITE]);
    });

    it("the D1 delete fails after KV and Cloudflare are clean: the retry treats the 404s as success", async () => {
      const cf = newFake();
      const pair = await createPair(cookie, cf);
      const first = await remove(pair.cloud.id, cf, { env: { DB: failingDb(env.DB, /DELETE FROM routes/, { times: 1 }) } });
      expect(first.status).toBe(500);
      expect((await errorOf(first)).details).toMatchObject({ stage: "database" });
      expect(cf.workersDomains().map((d) => d.hostname)).toEqual([SITE]);
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "error", status_detail: expect.stringContaining("Delete incomplete at database") });

      const second = await remove(pair.cloud.id, cf);
      expect(second.status).toBe(200);
      expect(await rows("SELECT id FROM routes")).toEqual([{ id: pair.site.id }]);
    });

    it("a Custom Domain that is already gone in Cloudflare counts as success", async () => {
      const cf = newFake();
      const pair = await createPair(cookie, cf);
      cf.removeWorkersDomain("wd-1");
      expect((await remove(pair.cloud.id, cf)).status).toBe(200);
      expect(await rows("SELECT id FROM routes")).toEqual([{ id: pair.site.id }]);
    });

    it("a stuck provisioning row without a stored Custom Domain id is found by hostname and cleaned up", async () => {
      const cf = newFake();
      cf.addWorkersDomain({ id: "wd-orphan", hostname: CLOUD, zoneId: Z1, service: env.RELAY_WORKER_NAME });
      cf.addWorkersDomain({ id: "wd-other", hostname: "other.proxy.rulebox.org", zoneId: Z1, service: env.RELAY_WORKER_NAME });
      await insertRoute({ id: "stuck", hostname: CLOUD, status: "provisioning", cfResourceId: null });
      expect((await remove("stuck", cf)).status).toBe(200);
      expect(cf.workersDomains().map((d) => d.id)).toEqual(["wd-other"]);
      expect(await rows("SELECT id FROM routes")).toEqual([]);
    });

    it("does not detach a same-named Custom Domain that belongs to another Worker", async () => {
      const cf = newFake();
      cf.addWorkersDomain({ id: "wd-foreign", hostname: CLOUD, zoneId: Z1, service: "someone-elses-worker" });
      await insertRoute({ id: "stuck", hostname: CLOUD, status: "provisioning", cfResourceId: null });
      expect((await remove("stuck", cf)).status).toBe(200);
      expect(cf.workersDomains().map((d) => d.id)).toEqual(["wd-foreign"]);
    });
  });

  it("finishes the cleanup of a route a failed create left behind as error (E7)", async () => {
    const cf = newFake();
    cf.failOn("DELETE", `${DOMAINS_PATH}/wd-1`, 403, "Authentication error", { times: 1 });
    const created = await call("/api/deployments", {
      body: { domainId: DOMAIN, name: "quiz", target: "gallant-civet-568", includeSite: false },
      cookie,
      deps: { ...cf.deps(), fetch: async () => new Response("1") },
      env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") },
    });
    expect(created.status).toBe(502);
    const [left] = await rows<{ id: string; status: string }>("SELECT id, status FROM routes");
    expect(left!.status).toBe("error");
    expect((await remove(left!.id, cf)).status).toBe(200);
    expect(cf.workersDomains()).toEqual([]);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
  });

  it("maps rate limiting and permission errors through the standard error body", async () => {
    const cf = newFake();
    const pair = await createPair(cookie, cf);
    cf.failOn("DELETE", `${DOMAINS_PATH}/wd-1`, 429, "slow down");
    const res = await remove(pair.cloud.id, cf);
    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe("rate_limited");
    expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(3);
  });
});
