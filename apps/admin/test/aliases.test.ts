import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { beforeBatch, clearKv, failingBatch, failingDb, failingKv, kvEntries } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { DOMAIN, Z1, Z2, createPair, insertDomain, insertRoute } from "./seed.js";
import {
  DOMAINS_PATH,
  OTHER,
  addAlias,
  addAliasOk,
  errorOf,
  expectPairIntact,
  expectPrimaryInvariant,
  newFakeTwoZones,
  primariesOf,
  routeCount,
  seedDomains,
  type Fake,
} from "./group-helpers.js";

const TARGET = "https://gallant-civet-568.convex";
let cookie: string;

beforeEach(async () => {
  await resetDb();
  await clearKv();
  cookie = await createSession();
  await seedDomains();
});

const removeAlias = (group: string, name: string, extra: Parameters<typeof call>[1] = {}, query = "") =>
  call(`/api/deployments/${group}/hostnames/${name}${query}`, { method: "DELETE", cookie, ...extra });

describe("the primary hostname (migration 0004 + create)", () => {
  it("POST /api/deployments makes the cloud route the primary and leaves the site route unflagged", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    expect(await rows("SELECT hostname, kind, is_primary FROM routes WHERE deployment_group = ?1 ORDER BY kind", pair.group)).toEqual([
      { hostname: pair.cloud.hostname, kind: "cloud", is_primary: 1 },
      { hostname: pair.site.hostname, kind: "site", is_primary: 0 },
    ]);
  });

  it("the database refuses a second primary in a group and a primary site route", async () => {
    await insertRoute({ id: "a", hostname: "a.proxy.rulebox.org", group: "g" });
    await insertRoute({ id: "b", hostname: "b.proxy.rulebox.org", group: "g", primary: false });
    await insertRoute({ id: "s", hostname: "a-site.proxy.rulebox.org", group: "g", kind: "site" });
    await expect(env.DB.prepare("UPDATE routes SET is_primary = 1 WHERE id = 'b'").run()).rejects.toThrow(/UNIQUE/i);
    await expect(env.DB.prepare("UPDATE routes SET is_primary = 1 WHERE id = 's'").run()).rejects.toThrow(/CHECK|constraint/i);
    await expect(env.DB.prepare("UPDATE routes SET is_primary = 2 WHERE id = 'b'").run()).rejects.toThrow(/CHECK|constraint/i);
    // Another group may have its own primary.
    await insertRoute({ id: "c", hostname: "c.proxy.rulebox.org", group: "g2" });
    expect(await primariesOf("g2")).toEqual(["c.proxy.rulebox.org"]);
  });

  it("deleting the primary row promotes the oldest remaining cloud route (never zero while one remains)", async () => {
    await insertRoute({ id: "a", hostname: "a.proxy.rulebox.org", group: "g", createdAt: "2026-01-01T00:00:00.000Z" });
    await insertRoute({ id: "c", hostname: "c.proxy.rulebox.org", group: "g", primary: false, createdAt: "2026-01-03T00:00:00.000Z" });
    await insertRoute({ id: "b", hostname: "b.proxy.rulebox.org", group: "g", primary: false, createdAt: "2026-01-02T00:00:00.000Z" });
    await env.DB.prepare("DELETE FROM routes WHERE id = 'a'").run();
    expect(await primariesOf("g")).toEqual(["b.proxy.rulebox.org"]);
    // Deleting a non-primary leaves it alone; deleting the last cloud route leaves zero.
    await env.DB.prepare("DELETE FROM routes WHERE id = 'c'").run();
    expect(await primariesOf("g")).toEqual(["b.proxy.rulebox.org"]);
    await env.DB.prepare("DELETE FROM routes WHERE id = 'b'").run();
    expect(await primariesOf("g")).toEqual([]);
  });

  it("DELETE /api/routes/:id on the primary of a group with aliases keeps a primary (trigger)", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const alias = await addAliasOk(cookie, cf, pair.group, { name: "second" });
    expect((await call(`/api/routes/${pair.cloud.id}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);
    expect(await expectPrimaryInvariant(pair.group)).toBe(alias.cloud);
  });
});

describe("POST /api/deployments/:groupId/hostnames", () => {
  it("adds a cloud + site alias on another domain with the group's targets, a label copy and ECH warning (E24)", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf, { label: "Quiz" });
    const res = await addAlias(cookie, cf, pair.group, { domainId: OTHER, name: "mirror" });
    expect(res.status).toBe(201);
    const body = await json<{
      group: string;
      hostname: { hostname: string; primary: boolean; domainName: string; echOn: boolean | null; status: string; env: { vite: string }; cloud: { target: string; projectLabel: string }; site: { hostname: string } | null };
      routes: Array<{ kind: string; hostname: string; target: string; status: string; deploymentGroup: string }>;
      warnings: Array<{ code: string; message: string }>;
      note: string;
    }>(res);
    expect(body.group).toBe(pair.group);
    expect(body.routes.map((r) => [r.kind, r.hostname, r.target, r.status, r.deploymentGroup])).toEqual([
      ["cloud", "mirror.proxy.other.dev", `${TARGET}.cloud`, "pending_cert", pair.group],
      ["site", "mirror-site.proxy.other.dev", `${TARGET}.site`, "pending_cert", pair.group],
    ]);
    expect(body.hostname).toMatchObject({ hostname: "mirror.proxy.other.dev", primary: false, domainName: "other.dev", echOn: true, status: "pending_cert" });
    expect(body.hostname.env.vite).toContain("VITE_CONVEX_URL=https://mirror.proxy.other.dev");
    expect(body.hostname.cloud.projectLabel).toBe("Quiz");
    // E24: allowed, with a warning that names the shortcut.
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toMatchObject({ code: "ech_on", message: expect.stringContaining(`/api/zones/${Z2}/ech-off`) });
    expect(body.note).toBe("Live everywhere within about 60 seconds.");

    expect(await rows("SELECT hostname, kind, is_primary, domain_id FROM routes WHERE deployment_group = ?1 AND hostname LIKE 'mirror%' ORDER BY kind", pair.group)).toEqual([
      { hostname: "mirror.proxy.other.dev", kind: "cloud", is_primary: 0, domain_id: OTHER },
      { hostname: "mirror-site.proxy.other.dev", kind: "site", is_primary: 0, domain_id: OTHER },
    ]);
    expect(await primariesOf(pair.group)).toEqual([pair.cloud.hostname]);
    expect(Object.keys(await kvEntries())).toHaveLength(4);
    expect(JSON.parse((await env.RELAY_ROUTES.get("mirror.proxy.other.dev"))!)).toEqual({ target: `${TARGET}.cloud`, v: 1 });
    expect(cf.workersDomains()).toHaveLength(4);
    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'deployment.hostname_add'")).toEqual([
      { actor: "owner", action: "deployment.hostname_add", subject: "mirror.proxy.other.dev", result: "ok" },
    ]);
  });

  it("E24: no warning when ECH is off, and the zone is read once", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const res = await addAlias(cookie, cf, pair.group, { name: "again" });
    expect(res.status).toBe(201);
    expect((await json<{ warnings: unknown[] }>(res)).warnings).toEqual([]);
    expect(cf.callsTo("GET", `/zones/${Z1}/settings/ech`)).toHaveLength(1);
  });

  it("E24: a failing ECH read is not an error and gives no warning", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    cf.failOn("GET", `/zones/${Z2}/settings/ech`, 403);
    const res = await addAlias(cookie, cf, pair.group, { domainId: OTHER, name: "again" });
    expect(res.status).toBe(201);
    expect((await json<{ warnings: unknown[] }>(res)).warnings).toEqual([]);
  });

  it("defaults includeSite to what the group has, and can be overridden both ways", async () => {
    const cf = newFakeTwoZones();
    const withSite = await createPair(cookie, cf);
    expect((await addAliasOk(cookie, cf, withSite.group, { name: "a1" })).site).toBe("a1-site.proxy.rulebox.org");
    expect((await addAliasOk(cookie, cf, withSite.group, { name: "a2", includeSite: false })).site).toBeNull();

    const bare = await call("/api/deployments", {
      body: { domainId: DOMAIN, name: "solo", target: "gallant-civet-568", includeSite: false },
      cookie,
      deps: { ...cf.deps(), fetch: async () => new Response("ok") },
    });
    const { group } = await json<{ group: string }>(bare);
    expect((await addAliasOk(cookie, cf, group, { name: "b1" })).site).toBeNull();
    expect((await addAliasOk(cookie, cf, group, { name: "b2", includeSite: true })).site).toBe("b2-site.proxy.rulebox.org");
  });

  it("reuses the group's target, even after it was changed (no probe, no target in the request)", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    await env.DB.prepare("UPDATE routes SET target_url = replace(target_url, 'gallant-civet-568', 'brave-otter-1') WHERE deployment_group = ?1").bind(pair.group).run();
    const alias = await addAliasOk(cookie, cf, pair.group, { name: "later" });
    expect(JSON.parse((await env.RELAY_ROUTES.get(alias.cloud))!).target).toBe("https://brave-otter-1.convex.cloud");
  });

  it("E2: hostname_taken (even for the site name) and nothing is created", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const res = await addAlias(cookie, cf, pair.group, { name: "quiz" });
    expect(res.status).toBe(409);
    const taken = await errorOf(res);
    expect(taken.code).toBe("hostname_taken");
    // Either of the two names may be reported first; both belong to the existing pair.
    expect([pair.cloud, pair.site].map((r) => [r.hostname, r.id])).toContainEqual([taken.details!["hostname"], taken.details!["existingRouteId"]]);
    await insertRoute({ id: "x", hostname: "other-site.proxy.rulebox.org", kind: "site", group: "elsewhere" });
    expect((await errorOf(await addAlias(cookie, cf, pair.group, { name: "other" }))).details).toMatchObject({ hostname: "other-site.proxy.rulebox.org" });
    await expectPairIntact(cf, pair);
  });

  it("E3: refuses a hostname that already has a DNS record", async () => {
    const cf = newFakeTwoZones({ dnsRecords: [{ zoneId: Z2, name: "mirror-site.proxy.other.dev", type: "CNAME" }] });
    const pair = await createPair(cookie, cf);
    const res = await addAlias(cookie, cf, pair.group, { domainId: OTHER, name: "mirror" });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "dns_record_exists", message: expect.stringContaining("CNAME") });
    await expectPairIntact(cf, pair);
  });

  it("E1 / E4 / domain checks answer like the create endpoint and create nothing", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    await insertDomain("ext", "ext.org", null, { mode: "external" });
    await insertDomain("off", "off.org", "3".repeat(32), { enabled: 0 });
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ name: "Bad_Name" }, 400, "invalid_name"],
      [{ name: "a".repeat(60) }, 400, "invalid_name"],
      [{ name: "ok", domainId: "nope" }, 404, "domain_not_found"],
      [{ name: "ok", domainId: "ext" }, 409, "domain_misconfigured"], // external, but without a host zone
      [{ name: "ok", domainId: "off" }, 409, "domain_disabled"],
    ];
    for (const [body, status, code] of cases) {
      const res = await addAlias(cookie, cf, pair.group, body);
      expect([res.status, (await errorOf(res)).code], JSON.stringify(body)).toEqual([status, code]);
    }
    await env.DB.prepare("UPDATE domains SET proxy_base = ?1 WHERE id = ?2").bind(["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(55), "rulebox.org"].join("."), DOMAIN).run();
    expect((await errorOf(await addAlias(cookie, cf, pair.group, { name: "n".repeat(20), includeSite: false }))).code).toBe("hostname_too_long");
    expect(cf.callsTo("PUT", DOMAINS_PATH)).toHaveLength(2); // only the original pair
    expect(await routeCount(pair.group)).toBe(2);
    // Every rejection was audited with its reason.
    expect(await rows<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'deployment.hostname_add' AND result = 'error' ORDER BY id")).toHaveLength(6);
  });

  it("validates the body strictly and answers 404 for an unknown deployment", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    for (const body of [{ extra: 1 }, { includeSite: "yes" }, { domainId: "" }, { name: 5 }, { target: "x" }]) {
      expect((await addAlias(cookie, cf, pair.group, body)).status, JSON.stringify(body)).toBe(400);
    }
    const missing = await addAlias(cookie, cf, "no-such-group", { name: "x" });
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe("deployment_not_found");
  });

  it("refuses a sixth hostname (the group-wide requests must stay under 50 subrequests)", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    for (const name of ["b", "c", "d", "e"]) await addAliasOk(cookie, cf, pair.group, { name, includeSite: false });
    const res = await addAlias(cookie, cf, pair.group, { name: "f" });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: "too_many_hostnames", details: { max: 5 } });
  });

  it("refuses while a route of the deployment is still provisioning", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    await env.DB.prepare("UPDATE routes SET status = 'provisioning' WHERE id = ?1").bind(pair.site.id).run();
    expect((await errorOf(await addAlias(cookie, cf, pair.group, { name: "x" }))).code).toBe("route_busy");
  });

  describe("rollback matrix: a failed alias leaves the original deployment untouched and nothing of itself", () => {
    let cf: Fake;
    let pair: Awaited<ReturnType<typeof createPair>>;
    beforeEach(async () => {
      cf = newFakeTwoZones();
      pair = await createPair(cookie, cf);
    });
    const nothingOfTheAlias = async () => {
      await expectPairIntact(cf, pair);
      expect(await rows("SELECT id FROM routes")).toHaveLength(2);
    };

    it("attach fails for the first route", async () => {
      cf.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => (b as { hostname: string }).hostname === "alias.proxy.rulebox.org" });
      const res = await addAlias(cookie, cf, pair.group);
      expect(res.status).toBe(502);
      expect((await errorOf(res)).details).toMatchObject({ stage: "attach_domain", rolledBack: true, leftovers: [] });
      await nothingOfTheAlias();
    });

    it("attach fails for the second (site) route: the first alias route is removed too", async () => {
      cf.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => (b as { hostname: string }).hostname === "alias-site.proxy.rulebox.org" });
      const res = await addAlias(cookie, cf, pair.group);
      expect(res.status).toBe(502);
      expect((await errorOf(res)).details).toMatchObject({ stage: "attach_domain", rolledBack: true });
      await nothingOfTheAlias();
    });

    it("Cloudflare reports the hostname as taken at attach time: dns_record_exists, rolled back", async () => {
      cf.failOn("PUT", DOMAINS_PATH, 409, "externally managed DNS", { when: (b) => (b as { hostname: string }).hostname === "alias-site.proxy.rulebox.org" });
      const res = await addAlias(cookie, cf, pair.group);
      expect(res.status).toBe(409);
      expect((await errorOf(res)).code).toBe("dns_record_exists");
      await nothingOfTheAlias();
    });

    it("the KV put fails for the first route, and for the second", async () => {
      for (const skip of [0, 1]) {
        const res = await addAlias(cookie, cf, pair.group, {}, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip }) } });
        expect(res.status, `skip ${skip}`).toBe(502);
        expect((await errorOf(res)).details).toMatchObject({ stage: "kv_put", rolledBack: true });
        await nothingOfTheAlias();
      }
    });

    it("a D1 update fails (status, stored Custom Domain id, first insert)", async () => {
      for (const [match, stage] of [
        [/SET status = 'pending_cert'/, "set_status"],
        [/SET cf_resource_type = 'workers_domain'/, "store_domain_id"],
        [/INSERT INTO routes/, "insert"],
      ] as const) {
        const res = await addAlias(cookie, cf, pair.group, {}, { env: { DB: failingDb(env.DB, match) } });
        expect(res.status, stage).toBe(500);
        expect((await errorOf(res)).details).toMatchObject({ stage, rolledBack: true });
        await nothingOfTheAlias();
      }
    });

    it("the undo itself fails: the alias route is kept as an error row naming what is left; the original is untouched", async () => {
      // The alias cloud route gets wd-3; the KV put fails, then detaching wd-3 is refused.
      cf.failOn("DELETE", `${DOMAINS_PATH}/wd-3`, 403, "Authentication error");
      const res = await addAlias(cookie, cf, pair.group, {}, { env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put") } });
      expect(res.status).toBe(502);
      const error = await errorOf(res);
      expect(error.details).toMatchObject({ rolledBack: false, leftovers: [{ hostname: "alias.proxy.rulebox.org" }] });
      expect(error.hint).toContain("Rollback incomplete");
      const kept = await rows<{ id: string; hostname: string; status: string; status_detail: string; cf_resource_id: string; is_primary: number }>(
        "SELECT id, hostname, status, status_detail, cf_resource_id, is_primary FROM routes WHERE hostname LIKE 'alias%'",
      );
      expect(kept).toEqual([expect.objectContaining({ hostname: "alias.proxy.rulebox.org", status: "error", cf_resource_id: "wd-3", is_primary: 0 })]);
      expect(kept[0]!.status_detail).toContain("Workers Custom Domain wd-3");
      expect(await primariesOf(pair.group)).toEqual([pair.cloud.hostname]);
      expect(Object.keys(await kvEntries()).sort()).toEqual([pair.cloud.hostname, pair.site.hostname].sort());
      expect(await rows("SELECT detail FROM audit_log WHERE action = 'deployment.hostname_add' AND result = 'error'")).toEqual([{ detail: expect.stringContaining("rollback incomplete") }]);
      // The owner finishes the cleanup with the per-route delete.
      cf.failOn("DELETE", `${DOMAINS_PATH}/wd-3`, 404, "gone");
      expect((await call(`/api/routes/${kept[0]!.id}`, { method: "DELETE", cookie, deps: cf.deps() })).status).toBe(200);
      expect(await rows("SELECT id FROM routes")).toHaveLength(2);
    });
  });
});

describe("DELETE /api/deployments/:groupId/hostnames/:name", () => {
  const setup = async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const b = await addAliasOk(cookie, cf, pair.group, { name: "beta" });
    const c = await addAliasOk(cookie, cf, pair.group, { name: "gamma", includeSite: false });
    return { cf, pair, b, c };
  };

  it("removes a non-primary alias: both routes, KV keys and Custom Domains; the primary stays", async () => {
    const { cf, pair, b } = await setup();
    const res = await removeAlias(pair.group, b.cloud, { deps: cf.deps() });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      removed: true,
      group: pair.group,
      hostname: b.cloud,
      routes: [
        { id: b.ids[1], hostname: b.site, kind: "site" },
        { id: b.ids[0], hostname: b.cloud, kind: "cloud" },
      ],
      primary: pair.cloud.hostname,
      reminder: [],
    });
    expect((await rows<{ hostname: string }>("SELECT hostname FROM routes WHERE deployment_group = ?1 ORDER BY hostname", pair.group)).map((r) => r.hostname)).toEqual([
      "gamma.proxy.rulebox.org",
      pair.site.hostname,
      pair.cloud.hostname,
    ]);
    expect(Object.keys(await kvEntries())).not.toContain(b.cloud);
    expect(cf.workersDomains().map((d) => d.hostname)).not.toContain(b.cloud);
    expect(cf.workersDomains().map((d) => d.hostname)).not.toContain(b.site);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
    expect(await rows("SELECT action, subject, result FROM audit_log WHERE action = 'deployment.hostname_remove'")).toEqual([
      { action: "deployment.hostname_remove", subject: b.cloud, result: "ok" },
    ]);
  });

  it("an alias without a site route removes just its cloud route", async () => {
    const { cf, pair, c } = await setup();
    const res = await removeAlias(pair.group, c.cloud, { deps: cf.deps() });
    expect(res.status).toBe(200);
    expect((await json<{ routes: unknown[] }>(res)).routes).toHaveLength(1);
  });

  it("E21: the last hostname cannot be removed; the hint points at deleting the deployment", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps() });
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error).toMatchObject({ code: "last_hostname", hint: expect.stringContaining(`DELETE /api/deployments/${pair.group}`) });
    await expectPairIntact(cf, pair);
    expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'deployment.hostname_remove'")).toEqual([{ result: "error", detail: `rejected: last_hostname group=${pair.group}` }]);
  });

  it("E22: removing the primary needs newPrimary and lists the candidates; nothing changes without it", async () => {
    const { cf, pair, b, c } = await setup();
    const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps() });
    expect(res.status).toBe(409);
    const error = await errorOf(res);
    expect(error.code).toBe("primary_required");
    expect((error.details!["candidates"] as string[]).sort()).toEqual([b.cloud, c.cloud].sort());
    expect(await routeCount(pair.group)).toBe(5);
    expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(0);
    expect(await primariesOf(pair.group)).toEqual([pair.cloud.hostname]);
  });

  it("E22: with newPrimary (body) the primary moves to it atomically with the removal", async () => {
    const { cf, pair, b } = await setup();
    const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud } });
    expect(res.status).toBe(200);
    expect((await json<{ primary: string }>(res)).primary).toBe(b.cloud);
    expect(await expectPrimaryInvariant(pair.group)).toBe(b.cloud);
    expect(await rows("SELECT hostname FROM routes WHERE hostname LIKE 'quiz%'")).toEqual([]);
  });

  it("E22: newPrimary also works in the query string and the query wins over the body", async () => {
    const { cf, pair, b, c } = await setup();
    const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: c.cloud } }, `?newPrimary=${b.cloud.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(await expectPrimaryInvariant(pair.group)).toBe(b.cloud);
  });

  it("E22: newPrimary must be one of the remaining hostnames", async () => {
    const { cf, pair, b } = await setup();
    for (const newPrimary of [pair.cloud.hostname, "nope.proxy.rulebox.org", b.site!]) {
      const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary } });
      expect([res.status, (await errorOf(res)).code], newPrimary).toEqual([400, "invalid_primary"]);
    }
    expect(await routeCount(pair.group)).toBe(5);
  });

  it("a newPrimary sent for a non-primary alias is ignored", async () => {
    const { cf, pair, b, c } = await setup();
    expect((await removeAlias(pair.group, b.cloud, { deps: cf.deps(), body: { newPrimary: c.cloud } })).status).toBe(200);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
  });

  it("answers 404 for an unknown deployment or hostname (a site hostname is not an alias key)", async () => {
    const { cf, pair, b } = await setup();
    expect((await removeAlias("nope", b.cloud, { deps: cf.deps() })).status).toBe(404);
    for (const name of ["nope.proxy.rulebox.org", b.site!]) {
      const res = await removeAlias(pair.group, name, { deps: cf.deps() });
      expect([res.status, (await errorOf(res)).code]).toEqual([404, "hostname_not_found"]);
    }
  });

  it("validates the body", async () => {
    const { cf, pair, b } = await setup();
    expect((await removeAlias(pair.group, b.cloud, { deps: cf.deps(), body: { extra: 1 } })).status).toBe(400);
    expect((await removeAlias(pair.group, b.cloud, { deps: cf.deps(), rawBody: "{nope" })).status).toBe(400);
  });

  describe("failure keeps the primary valid, and the same request resumes", () => {
    it("the site route cannot be detached: both rows stay as error, the primary is unchanged, nothing is lost; resume works", async () => {
      const { cf, pair, b } = await setup();
      const siteId = cf.workersDomains().find((d) => d.hostname === pair.site.hostname)!.id;
      cf.failOn("DELETE", `${DOMAINS_PATH}/${siteId}`, 403, "Authentication error");
      const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud } });
      expect(res.status).toBe(403);
      const error = await errorOf(res);
      expect(error.code).toBe("missing_permission");
      expect(error.details).toMatchObject({ stage: "custom_domain", routes: [{ hostname: pair.site.hostname, stage: "custom_domain" }, { hostname: pair.cloud.hostname, stage: null }] });
      // Nothing was deleted from D1; the old primary still exists and is still the primary.
      expect(await routeCount(pair.group)).toBe(5);
      expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
      const marked = await rows<{ hostname: string; status: string; status_detail: string }>("SELECT hostname, status, status_detail FROM routes WHERE hostname LIKE 'quiz%' ORDER BY kind");
      expect(marked.map((r) => r.status)).toEqual(["error", "error"]);
      expect(marked[1]!.status_detail).toContain("Delete incomplete at custom_domain");
      expect(marked[0]!.status_detail).toContain("Detached; waiting for the other route");
      expect(marked[0]!.status_detail).toContain(`DELETE /api/deployments/${pair.group}/hostnames/${pair.cloud.hostname}`);
      // The cloud route was detached and KV-cleaned already; nothing serves the half-removed alias.
      expect(await kvEntries()).not.toHaveProperty([pair.cloud.hostname]);
      expect(await rows("SELECT result FROM audit_log WHERE action = 'deployment.hostname_remove'")).toEqual([{ result: "error" }]);

      // Resume: the fault is gone; the repeated request (with newPrimary again) completes.
      cf.failOn("DELETE", `${DOMAINS_PATH}/${siteId}`, 404, "gone");
      const again = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud } });
      expect(again.status).toBe(200);
      expect(await expectPrimaryInvariant(pair.group)).toBe(b.cloud);
      expect(await rows("SELECT id FROM routes WHERE hostname LIKE 'quiz%'")).toEqual([]);
    });

    it("the KV delete fails: nothing is removed, the primary is unchanged", async () => {
      const { cf, pair, b } = await setup();
      const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud }, env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "delete") } });
      expect(res.status).toBe(502);
      expect((await errorOf(res)).code).toBe("kv_write_failed");
      expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
      expect(await routeCount(pair.group)).toBe(5);
    });

    it("the final D1 transaction fails: rows are kept as error and the primary is unchanged; resume works", async () => {
      const { cf, pair, b } = await setup();
      const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud }, env: { DB: failingBatch(env.DB) } });
      expect(res.status).toBe(500);
      expect((await errorOf(res)).details).toMatchObject({ stage: "database" });
      expect(await routeCount(pair.group)).toBe(5);
      expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
      expect((await rows<{ status: string }>("SELECT status FROM routes WHERE hostname LIKE 'quiz%'")).map((r) => r.status)).toEqual(["error", "error"]);
      expect((await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud } })).status).toBe(200);
      expect(await expectPrimaryInvariant(pair.group)).toBe(b.cloud);
    });

    it("race: the chosen new primary disappears before the transaction; the invariant still holds (trigger fallback)", async () => {
      const { cf, pair, b, c } = await setup();
      const db = beforeBatch(env.DB, async () => {
        // Someone deletes beta (the requested successor) between the check and the transaction.
        await env.DB.batch(b.ids.map((id) => env.DB.prepare("DELETE FROM routes WHERE id = ?1").bind(id)));
      });
      const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud }, env: { DB: db } });
      expect(res.status).toBe(200);
      // Exactly one primary, it exists, and it is the only cloud route left.
      expect(await expectPrimaryInvariant(pair.group)).toBe(c.cloud);
      expect((await json<{ primary: string }>(res)).primary).toBe(c.cloud);
    });

    it("race: two removals at once (the primary and its chosen successor) never leave zero or two primaries", async () => {
      const { cf, pair, b, c } = await setup();
      // While A (primary) is removed with successor B, another request removes B completely.
      const db = beforeBatch(env.DB, async () => {
        const second = await removeAlias(pair.group, b.cloud, { deps: cf.deps() });
        expect([200, 409]).toContain(second.status);
      });
      const res = await removeAlias(pair.group, pair.cloud.hostname, { deps: cf.deps(), body: { newPrimary: b.cloud }, env: { DB: db } });
      expect(res.status).toBe(200);
      expect(await expectPrimaryInvariant(pair.group)).toBe(c.cloud);
    });
  });
});
