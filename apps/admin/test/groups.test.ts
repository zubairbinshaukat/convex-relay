import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { beforeBatch, clearKv, failingBatch, failingDb, failingKv, fetchFor, kvEntries, meter } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { DOMAIN, Z1, Z2, convexUp, createPair, insertDomain, insertRoute } from "./seed.js";
import {
  DOMAINS_PATH,
  OTHER,
  addAliasOk,
  errorOf,
  expectPrimaryInvariant,
  newFakeTwoZones,
  primariesOf,
  routeCount,
  seedDomains,
  type Fake,
} from "./group-helpers.js";

let cookie: string;
beforeEach(async () => {
  await resetDb();
  await clearKv();
  cookie = await createSession();
  await seedDomains();
});

interface HostnameBody {
  hostname: string;
  primary: boolean;
  domainName: string;
  status: string;
  echOn: boolean | null;
  cloud: { hostname: string; kind: string };
  site: { hostname: string } | null;
  env: { vite: string; next: string; generic: string };
}
interface DeploymentBody {
  group: string;
  projectLabel: string | null;
  deployment: string | null;
  targets: { cloud: string | null; site: string | null };
  targetsConsistent: boolean;
  primary: string | null;
  status: string;
  hostnames: HostnameBody[];
  unpaired: Array<{ hostname: string }>;
  createdAt: string;
  updatedAt: string;
  lastSeen: unknown;
  warnings: Array<{ code: string; message: string }>;
}

const detail = async (group: string, cf: Fake, query = ""): Promise<DeploymentBody> => {
  const res = await call(`/api/deployments/${group}${query}`, { cookie, deps: cf.deps() });
  expect(res.status).toBe(200);
  return (await json<{ deployment: DeploymentBody }>(res)).deployment;
};

/** quiz (+site) on rulebox.org as primary, beta (+site) on rulebox.org, mirror (+site) on other.dev: 6 routes. */
async function setup3() {
  const cf = newFakeTwoZones();
  const pair = await createPair(cookie, cf, { label: "Quiz" });
  const beta = await addAliasOk(cookie, cf, pair.group, { name: "beta" });
  const mirror = await addAliasOk(cookie, cf, pair.group, { domainId: OTHER, name: "mirror" });
  return { cf, pair, beta, mirror };
}

describe("GET /api/deployments and /api/deployments/:groupId", () => {
  it("returns the deployment with every hostname, its status, primary, domain, ECH, env lines and lastSeen null", async () => {
    const { cf, pair, beta, mirror } = await setup3();
    const d = await detail(pair.group, cf);
    expect(d).toMatchObject({
      group: pair.group,
      projectLabel: "Quiz",
      deployment: "gallant-civet-568",
      targets: { cloud: "https://gallant-civet-568.convex.cloud", site: "https://gallant-civet-568.convex.site" },
      targetsConsistent: true,
      primary: pair.cloud.hostname,
      status: "pending_cert",
      unpaired: [],
      lastSeen: null,
    });
    // Primary first, then oldest first.
    expect(d.hostnames.map((h) => [h.hostname, h.primary, h.domainName, h.echOn, h.status])).toEqual([
      [pair.cloud.hostname, true, "rulebox.org", false, "pending_cert"],
      [beta.cloud, false, "rulebox.org", false, "pending_cert"],
      [mirror.cloud, false, "other.dev", true, "pending_cert"],
    ]);
    expect(d.hostnames[2]).toMatchObject({ site: { hostname: mirror.site }, cloud: { kind: "cloud" } });
    expect(d.hostnames[0]!.env).toEqual({
      vite: `VITE_CONVEX_URL=https://${pair.cloud.hostname}\nCONVEX_SITE_URL=https://${pair.site.hostname}`,
      next: `NEXT_PUBLIC_CONVEX_URL=https://${pair.cloud.hostname}\nCONVEX_SITE_URL=https://${pair.site.hostname}`,
      generic: `CONVEX_URL=https://${pair.cloud.hostname}\nCONVEX_SITE_URL=https://${pair.site.hostname}`,
    });
    expect(d.warnings).toEqual([{ code: "ech_on", message: expect.stringContaining("other.dev") }]);
    const max = (await rows<{ m: string }>("SELECT MAX(updated_at) AS m FROM routes WHERE deployment_group = ?1", pair.group))[0]!.m;
    expect(d.updatedAt).toBe(max);
  });

  it("reads ECH once per distinct zone, never per hostname, and not at all with ech=0", async () => {
    const { cf, pair } = await setup3();
    cf.calls.length = 0;
    await detail(pair.group, cf);
    expect(cf.callsTo("GET", `/zones/${Z1}/settings/ech`)).toHaveLength(1);
    expect(cf.callsTo("GET", `/zones/${Z2}/settings/ech`)).toHaveLength(1);
    expect(cf.calls).toHaveLength(2);

    cf.calls.length = 0;
    const res = await call("/api/deployments?ech=0", { cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    expect(cf.calls).toHaveLength(0);
    const list = (await json<{ deployments: DeploymentBody[] }>(res)).deployments;
    expect(list[0]!.hostnames.map((h) => h.echOn)).toEqual([null, null, null]);
    expect(list[0]!.warnings).toEqual([]);
  });

  it("lists every group newest first; a failed ECH read is null, not an error", async () => {
    const { cf, pair } = await setup3();
    const second = await createPair(cookie, cf, { name: "other-app" });
    cf.calls.length = 0;
    cf.failOn("GET", `/zones/${Z2}/settings/ech`, 403);
    const res = await call("/api/deployments", { cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    const list = (await json<{ deployments: DeploymentBody[] }>(res)).deployments;
    expect(list.map((d) => d.group)).toEqual([second.group, pair.group]);
    expect(list[1]!.hostnames.map((h) => h.echOn)).toEqual([false, false, null]);
    expect(cf.callsTo("GET", "/zones/")).toHaveLength(2);
  });

  it("caps the ECH reads per request (10 zones); the rest report null", async () => {
    const zones = Array.from({ length: 12 }, (_, i) => ({ id: `${(i + 1).toString(16)}`.padStart(32, "a"), name: `z${i}.org` }));
    for (const [i, z] of zones.entries()) {
      await insertDomain(`d${i}`, z.name, z.id);
      await insertRoute({ id: `r${i}`, hostname: `a.proxy.${z.name}`, domainId: `d${i}`, group: `g${i}` });
    }
    const cf = newFakeTwoZones({ zones });
    const res = await call("/api/deployments", { cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    expect(cf.callsTo("GET", "/zones/")).toHaveLength(10);
    const echs = (await json<{ deployments: DeploymentBody[] }>(res)).deployments.map((d) => d.hostnames[0]!.echOn);
    expect(echs.filter((e) => e === null)).toHaveLength(2);
  });

  it("rolls the worst status up, reports unpaired site routes and mixed targets", async () => {
    await insertRoute({ id: "c", hostname: "a.proxy.rulebox.org", group: "g", status: "active", target: "https://one-1.convex.cloud" });
    await insertRoute({ id: "s", hostname: "a-site.proxy.rulebox.org", group: "g", kind: "site", status: "error", target: "https://two-2.convex.site" });
    await insertRoute({ id: "lone", hostname: "lone-site.proxy.rulebox.org", group: "g", kind: "site", status: "active", target: "https://one-1.convex.site" });
    const d = await detail("g", newFakeTwoZones());
    expect(d.status).toBe("error");
    expect(d.targetsConsistent).toBe(false);
    expect(d.hostnames).toHaveLength(1);
    expect(d.hostnames[0]!.site!.hostname).toBe("a-site.proxy.rulebox.org");
    expect(d.unpaired.map((r) => r.hostname)).toEqual(["lone-site.proxy.rulebox.org"]);
  });

  it("answers 404 for an unknown deployment and 400 for a bad query", async () => {
    const cf = newFakeTwoZones();
    const res = await call("/api/deployments/nope", { cookie, deps: cf.deps() });
    expect([res.status, (await errorOf(res)).code]).toEqual([404, "deployment_not_found"]);
    expect((await call("/api/deployments?ech=2", { cookie, deps: cf.deps() })).status).toBe(400);
    expect((await call("/api/deployments/bad%20id", { cookie, deps: cf.deps() })).status).toBe(400);
    expect((await json<{ deployments: unknown[] }>(await call("/api/deployments", { cookie, deps: cf.deps() }))).deployments).toEqual([]);
  });
});

describe("PATCH /api/deployments/:groupId/primary (E14)", () => {
  const patch = (group: string, body: unknown, extra: Parameters<typeof call>[1] = {}) =>
    call(`/api/deployments/${group}/primary`, { method: "PATCH", body, cookie, ...extra });

  it("moves the primary and returns the new version", async () => {
    const { cf, pair, beta } = await setup3();
    const before = await detail(pair.group, cf, "?ech=0");
    const res = await patch(pair.group, { hostname: beta.cloud.toUpperCase(), expectedUpdatedAt: before.updatedAt }, { deps: cf.deps() });
    expect(res.status).toBe(200);
    const body = await json<{ primary: string; changed: boolean; updatedAt: string }>(res);
    expect(body).toMatchObject({ primary: beta.cloud, changed: true });
    expect(body.updatedAt > before.updatedAt).toBe(true);
    expect(await expectPrimaryInvariant(pair.group)).toBe(beta.cloud);
    const after = await detail(pair.group, cf, "?ech=0");
    expect([after.primary, after.hostnames[0]!.hostname, after.updatedAt]).toEqual([beta.cloud, beta.cloud, body.updatedAt]);
    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'deployment.primary'")).toEqual([
      { actor: "owner", action: "deployment.primary", subject: beta.cloud, result: "ok" },
    ]);
  });

  it("setting the current primary again changes nothing", async () => {
    const { cf, pair } = await setup3();
    const before = await detail(pair.group, cf, "?ech=0");
    const res = await patch(pair.group, { hostname: pair.cloud.hostname, expectedUpdatedAt: before.updatedAt }, { deps: cf.deps() });
    expect(await json(res)).toEqual({ group: pair.group, primary: pair.cloud.hostname, changed: false, updatedAt: before.updatedAt });
    expect((await detail(pair.group, cf, "?ech=0")).updatedAt).toBe(before.updatedAt);
  });

  it("E14: a stale version is 409 and nothing changes; a second request with the same token loses", async () => {
    const { cf, pair, beta, mirror } = await setup3();
    const token = (await detail(pair.group, cf, "?ech=0")).updatedAt;
    const stale = await patch(pair.group, { hostname: beta.cloud, expectedUpdatedAt: "2000-01-01T00:00:00.000Z" }, { deps: cf.deps() });
    expect([stale.status, (await errorOf(stale)).code]).toEqual([409, "conflict"]);
    expect(await primariesOf(pair.group)).toEqual([pair.cloud.hostname]);

    expect((await patch(pair.group, { hostname: beta.cloud, expectedUpdatedAt: token }, { deps: cf.deps() })).status).toBe(200);
    const loser = await patch(pair.group, { hostname: mirror.cloud, expectedUpdatedAt: token }, { deps: cf.deps() });
    expect(loser.status).toBe(409);
    expect(await expectPrimaryInvariant(pair.group)).toBe(beta.cloud);
  });

  it("E14 race: the group changes between the check and the write; the guarded batch writes nothing", async () => {
    const { cf, pair, beta } = await setup3();
    const token = (await detail(pair.group, cf, "?ech=0")).updatedAt;
    const db = beforeBatch(env.DB, async () => {
      await env.DB.prepare("UPDATE routes SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = ?1").bind(pair.site.id).run();
    });
    const res = await patch(pair.group, { hostname: beta.cloud, expectedUpdatedAt: token }, { deps: cf.deps(), env: { DB: db } });
    expect([res.status, (await errorOf(res)).code]).toEqual([409, "conflict"]);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
  });

  it("race: the target alias is removed before the write; the old primary is kept", async () => {
    const { cf, pair, beta } = await setup3();
    const token = (await detail(pair.group, cf, "?ech=0")).updatedAt;
    const db = beforeBatch(env.DB, async () => {
      await env.DB.prepare("DELETE FROM routes WHERE hostname = ?1").bind(beta.cloud).run();
    });
    const res = await patch(pair.group, { hostname: beta.cloud, expectedUpdatedAt: token }, { deps: cf.deps(), env: { DB: db } });
    expect(res.status).toBe(409);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
  });

  it("rejects a hostname outside the group, a site hostname, a busy alias, and a bad body", async () => {
    const { cf, pair, beta } = await setup3();
    const token = (await detail(pair.group, cf, "?ech=0")).updatedAt;
    for (const hostname of ["nope.proxy.rulebox.org", pair.site.hostname]) {
      const res = await patch(pair.group, { hostname, expectedUpdatedAt: token }, { deps: cf.deps() });
      expect([res.status, (await errorOf(res)).code], hostname).toEqual([404, "hostname_not_found"]);
    }
    await env.DB.prepare("UPDATE routes SET status = 'provisioning' WHERE hostname = ?1").bind(beta.cloud).run();
    const busy = await patch(pair.group, { hostname: beta.cloud, expectedUpdatedAt: token }, { deps: cf.deps() });
    expect((await errorOf(busy)).code).toBe("route_busy");
    for (const body of [{}, { hostname: beta.cloud }, { hostname: beta.cloud, expectedUpdatedAt: token, x: 1 }]) {
      expect((await patch(pair.group, body, { deps: cf.deps() })).status).toBe(400);
    }
    expect((await patch("nope", { hostname: beta.cloud, expectedUpdatedAt: token }, { deps: cf.deps() })).status).toBe(404);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
  });

  it("a failing transaction changes nothing and answers 500", async () => {
    const { cf, pair, beta } = await setup3();
    const token = (await detail(pair.group, cf, "?ech=0")).updatedAt;
    const res = await patch(pair.group, { hostname: beta.cloud, expectedUpdatedAt: token }, { deps: cf.deps(), env: { DB: failingBatch(env.DB) } });
    expect([res.status, (await errorOf(res)).code]).toEqual([500, "database_error"]);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
  });
});

describe("PATCH /api/deployments/:groupId (E23)", () => {
  const NEW = "brave-otter-2";
  const patch = (group: string, body: Record<string, unknown>, extra: Parameters<typeof call>[1] & { fetch?: typeof fetch } = {}, query = "") => {
    const { fetch: fetchMock, deps, ...rest } = extra;
    return call(`/api/deployments/${group}${query}`, { method: "PATCH", body, cookie, ...rest, deps: { ...(deps ?? {}), fetch: fetchMock ?? convexUp(NEW) } });
  };
  const versionOf = async (group: string) => (await rows<{ m: string }>("SELECT MAX(updated_at) AS m FROM routes WHERE deployment_group = ?1", group))[0]!.m;
  const snapshot = async (group: string) => ({
    routes: await rows("SELECT id, target_url, project_label, updated_at, status FROM routes WHERE deployment_group = ?1 ORDER BY id", group),
    kv: await kvEntries(),
  });

  it("dryRun lists every affected hostname with its derived URL and changes nothing", async () => {
    const { cf, pair } = await setup3();
    const before = await snapshot(pair.group);
    const fetchMock = convexUp(NEW);
    const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { fetch: fetchMock, deps: cf.deps() }, "?dryRun=1");
    expect(res.status).toBe(200);
    const body = await json<{ dryRun: boolean; affected: Array<{ hostname: string; kind: string; from: string; to: string; enabled: boolean }>; note: unknown; updatedAt: string }>(res);
    expect(body.dryRun).toBe(true);
    expect(body.note).toBeNull();
    expect(body.affected).toHaveLength(6);
    expect(body.affected.map((a) => [a.kind, a.from, a.to]).sort()).toEqual(
      [
        ...Array(3).fill(["cloud", "https://gallant-civet-568.convex.cloud", `https://${NEW}.convex.cloud`]),
        ...Array(3).fill(["site", "https://gallant-civet-568.convex.site", `https://${NEW}.convex.site`]),
      ].sort(),
    );
    expect(await snapshot(pair.group)).toEqual(before);
    expect(cf.calls.filter((c) => c.method !== "GET")).toHaveLength(6); // only the setup's attaches
    expect(await rows("SELECT id FROM audit_log WHERE action = 'deployment.update'")).toEqual([]);
  });

  it("switches every route of the group: D1, KV for all enabled routes, one version, E11 note", async () => {
    const { cf, pair, beta, mirror } = await setup3();
    const before = await versionOf(pair.group);
    const res = await patch(pair.group, { target: `https://${NEW}.convex.site`, expectedUpdatedAt: before }, { deps: cf.deps() });
    expect(res.status).toBe(200);
    const body = await json<{ dryRun: boolean; affected: Array<{ hostname: string; id: string }>; updatedAt: string; note: string; warnings: unknown[]; projectLabel: string }>(res);
    expect(body).toMatchObject({ dryRun: false, note: "Live everywhere within about 60 seconds.", warnings: [], projectLabel: "Quiz" });
    expect(body.affected.map((a) => a.hostname).sort()).toEqual([pair.cloud.hostname, pair.site.hostname, beta.cloud, beta.site!, mirror.cloud, mirror.site!].sort());
    expect(body.updatedAt > before).toBe(true);
    expect(await versionOf(pair.group)).toBe(body.updatedAt);
    const stored = await rows<{ hostname: string; kind: string; target_url: string; updated_at: string }>("SELECT hostname, kind, target_url, updated_at FROM routes WHERE deployment_group = ?1", pair.group);
    for (const r of stored) {
      expect(r.target_url, r.hostname).toBe(`https://${NEW}.convex.${r.kind === "cloud" ? "cloud" : "site"}`);
      expect(r.updated_at).toBe(body.updatedAt);
      expect(JSON.parse((await env.RELAY_ROUTES.get(r.hostname))!)).toEqual({ target: r.target_url, v: 1 });
    }
    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'deployment.update'")).toEqual([{ actor: "owner", action: "deployment.update", subject: pair.group, result: "ok" }]);
    expect((await detail(pair.group, cf, "?ech=0")).deployment).toBe(NEW);
  });

  it("only the label: every row is relabelled (null and empty clear it), KV is not touched", async () => {
    const { cf, pair } = await setup3();
    const kv = await kvEntries();
    const ok = await patch(pair.group, { projectLabel: "  Renamed ", expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps() });
    expect(ok.status).toBe(200);
    expect(await rows("SELECT DISTINCT project_label FROM routes WHERE deployment_group = ?1", pair.group)).toEqual([{ project_label: "Renamed" }]);
    expect(await kvEntries()).toEqual(kv);
    for (const projectLabel of [null, ""]) {
      await patch(pair.group, { projectLabel: "Again", expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps() });
      expect((await patch(pair.group, { projectLabel, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps() })).status).toBe(200);
      expect(await rows("SELECT DISTINCT project_label FROM routes WHERE deployment_group = ?1", pair.group)).toEqual([{ project_label: null }]);
    }
  });

  it("a route that is disabled gets the new target in D1 but no KV key", async () => {
    const { cf, pair, beta } = await setup3();
    await env.DB.prepare("UPDATE routes SET enabled = 0, status = 'disabled' WHERE hostname = ?1").bind(beta.cloud).run();
    await env.RELAY_ROUTES.delete(beta.cloud);
    const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps() });
    expect(res.status).toBe(200);
    expect((await json<{ affected: Array<{ hostname: string; enabled: boolean }> }>(res)).affected.find((a) => a.hostname === beta.cloud)!.enabled).toBe(false);
    expect((await rows<{ target_url: string }>("SELECT target_url FROM routes WHERE hostname = ?1", beta.cloud))[0]!.target_url).toBe(`https://${NEW}.convex.cloud`);
    expect(await env.RELAY_ROUTES.get(beta.cloud)).toBeNull();
  });

  it("nothing to change is a 200 with no affected routes and no writes", async () => {
    const { cf, pair } = await setup3();
    const v = await versionOf(pair.group);
    const res = await patch(pair.group, { target: "gallant-civet-568", expectedUpdatedAt: v }, { deps: cf.deps(), fetch: fetchFor({}) });
    expect(await json(res)).toMatchObject({ affected: [], updatedAt: v, note: null });
    expect(await versionOf(pair.group)).toBe(v);
  });

  it("rejects an invalid target (E5), a stale version (E14), a busy group, and bad bodies", async () => {
    const { cf, pair } = await setup3();
    const v = await versionOf(pair.group);
    for (const target of ["https://evil.example", "http://x.convex.cloud", "not a url", ""]) {
      const res = await patch(pair.group, { target, expectedUpdatedAt: v }, { deps: cf.deps(), fetch: fetchFor({}) });
      expect([res.status, (await errorOf(res)).code], target).toEqual([400, "invalid_target"]);
    }
    expect((await errorOf(await patch(pair.group, { target: NEW, expectedUpdatedAt: "2000-01-01T00:00:00.000Z" }, { deps: cf.deps() }))).code).toBe("conflict");
    await env.DB.prepare("UPDATE routes SET status = 'provisioning' WHERE id = ?1").bind(pair.site.id).run();
    expect((await errorOf(await patch(pair.group, { target: NEW, expectedUpdatedAt: v }, { deps: cf.deps() }))).code).toBe("route_busy");
    for (const body of [{ expectedUpdatedAt: v }, { target: NEW }, { target: NEW, expectedUpdatedAt: v, x: 1 }, { projectLabel: "x".repeat(65), expectedUpdatedAt: v }]) {
      expect((await patch(pair.group, body, { deps: cf.deps() })).status).toBe(400);
    }
    expect((await patch("nope", { target: NEW, expectedUpdatedAt: v }, { deps: cf.deps() })).status).toBe(404);
    expect((await rows("SELECT target_url FROM routes WHERE target_url LIKE '%otter%'"))).toEqual([]);
  });

  it("E6: an unreachable new target is 422 with probe details unless saveAnyway; a dry run only warns", async () => {
    const { cf, pair } = await setup3();
    const v = await versionOf(pair.group);
    const down = () => fetchFor({ [`https://${NEW}.convex.cloud/version`]: new Response("gone", { status: 404 }), [`https://${NEW}.convex.site/version`]: new Response("ok") });
    const before = await snapshot(pair.group);
    const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: v }, { deps: cf.deps(), fetch: down() });
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error.code).toBe("target_unreachable");
    expect(error.details!["probes"]).toEqual([
      { kind: "cloud", url: `https://${NEW}.convex.cloud/version`, ok: false, status: 404, error: null },
      { kind: "site", url: `https://${NEW}.convex.site/version`, ok: true, status: 200, error: null },
    ]);
    expect(await snapshot(pair.group)).toEqual(before);

    const dry = await patch(pair.group, { target: NEW, expectedUpdatedAt: v }, { deps: cf.deps(), fetch: down() }, "?dryRun=1");
    expect(dry.status).toBe(200);
    expect((await json<{ warnings: Array<{ code: string }> }>(dry)).warnings[0]!.code).toBe("target_unreachable");

    const forced = await patch(pair.group, { target: NEW, expectedUpdatedAt: v, saveAnyway: true }, { deps: cf.deps(), fetch: down() });
    expect(forced.status).toBe(200);
    expect((await json<{ warnings: Array<{ code: string }> }>(forced)).warnings[0]!.code).toBe("target_unreachable");
  });

  it("probes each new origin once, however many aliases there are", async () => {
    const { cf, pair } = await setup3();
    const fetchMock = convexUp(NEW);
    await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps(), fetch: fetchMock });
    expect(fetchMock.mock.calls.map((c) => String(c[0])).sort()).toEqual([`https://${NEW}.convex.cloud/version`, `https://${NEW}.convex.site/version`]);
  });

  describe("rollback matrix: the group is never half-switched", () => {
    const expectUntouched = async (group: string, before: Awaited<ReturnType<typeof snapshot>>) => {
      expect(await snapshot(group)).toEqual(before);
    };

    it("the KV put fails for the 2nd route: the 1st is restored in KV and D1, and so is everything else", async () => {
      const { cf, pair } = await setup3();
      const before = await snapshot(pair.group);
      const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps(), env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip: 1, times: 1 }) } });
      expect(res.status).toBe(502);
      const error = await errorOf(res);
      expect(error).toMatchObject({ code: "kv_write_failed", hint: expect.stringContaining("put back") });
      await expectUntouched(pair.group, before);
      expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'deployment.update'")).toEqual([
        { result: "error", detail: expect.stringContaining("database reverted") },
      ]);
    });

    it("the KV put fails for the very first route, and for the last route", async () => {
      for (const skip of [0, 5]) {
        const { cf, pair } = await setup3_again();
        const before = await snapshot(pair.group);
        const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps(), env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip, times: 1 }) } });
        expect(res.status, `skip ${skip}`).toBe(502);
        await expectUntouched(pair.group, before);
      }
    });

    it("the D1 batch fails: nothing was written anywhere", async () => {
      const { cf, pair } = await setup3();
      const before = await snapshot(pair.group);
      const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps(), env: { DB: failingBatch(env.DB) } });
      expect([res.status, (await errorOf(res)).code]).toEqual([500, "database_error"]);
      await expectUntouched(pair.group, before);
    });

    it("a concurrent edit of one route loses the whole change; the routes that did apply are put back", async () => {
      const { cf, pair, beta } = await setup3();
      const before = await snapshot(pair.group);
      const db = beforeBatch(env.DB, async () => {
        // Someone edits beta's cloud route (label) between the read and the write: same `updated_at` guard fails.
        await env.DB.prepare("UPDATE routes SET updated_at = '2999-01-01T00:00:00.000Z' WHERE hostname = ?1").bind(beta.cloud).run();
      });
      const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps(), env: { DB: db } });
      expect([res.status, (await errorOf(res)).code]).toEqual([409, "conflict"]);
      const after = await snapshot(pair.group);
      expect(after.kv).toEqual(before.kv);
      // Every target is the old one; only the concurrently edited row has its own new timestamp.
      expect((after.routes as Array<{ target_url: string }>).every((r) => r.target_url.includes("gallant-civet-568"))).toBe(true);
      expect((after.routes as Array<{ updated_at: string; id: string }>).filter((r, i) => r.updated_at !== (before.routes as Array<{ updated_at: string }>)[i]!.updated_at)).toHaveLength(1);
    });

    it("the KV restore fails as well: D1 is reverted and the routes whose KV is unsure are marked error", async () => {
      const { cf, pair } = await setup3();
      // Writes 1 succeeds; every later put (the failing one, then the restores) fails.
      const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, { deps: cf.deps(), env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip: 1 }) } });
      expect(res.status).toBe(502);
      expect((await errorOf(res)).hint).toContain("marked error");
      expect((await rows<{ target_url: string }>("SELECT target_url FROM routes WHERE deployment_group = ?1", pair.group)).every((r) => r.target_url.includes("gallant-civet-568"))).toBe(true);
      const errored = await rows<{ status: string; status_detail: string }>("SELECT status, status_detail FROM routes WHERE status = 'error'");
      expect(errored.length).toBeGreaterThan(0);
      expect(errored[0]!.status_detail).toContain("KV may be out of sync");
    });

    it("the D1 revert fails as well: every route of the group is marked error with a way out", async () => {
      const { cf, pair } = await setup3();
      const res = await patch(pair.group, { target: NEW, expectedUpdatedAt: await versionOf(pair.group) }, {
        deps: cf.deps(),
        env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "put", { skip: 1, times: 1 }), DB: failingBatch(env.DB, { skip: 1 }) },
      });
      expect(res.status).toBe(502);
      expect((await rows<{ status: string }>("SELECT status FROM routes WHERE deployment_group = ?1", pair.group)).map((r) => r.status)).toEqual(Array(6).fill("error"));
      expect((await rows<{ status_detail: string }>("SELECT status_detail FROM routes LIMIT 1"))[0]!.status_detail).toContain("could not be reverted");
      expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'deployment.update'")).toEqual([{ result: "error", detail: expect.stringContaining("NOT reverted") }]);
    });

    async function setup3_again() {
      await resetDb();
      await clearKv();
      cookie = await createSession();
      await seedDomains();
      return setup3();
    }
  });
});

describe("DELETE /api/deployments/:groupId", () => {
  const del = (group: string, extra: Parameters<typeof call>[1] = {}) => call(`/api/deployments/${group}`, { method: "DELETE", cookie, ...extra });

  it("removes every route of the group (D1, KV, Custom Domains) and reports each one", async () => {
    const { cf, pair } = await setup3();
    await createPair(cookie, cf, { name: "keep" });
    const res = await del(pair.group, { deps: cf.deps() });
    expect(res.status).toBe(200);
    const body = await json<{ deleted: boolean; group: string; routes: Array<{ outcome: string; stage: string | null; error: unknown }> }>(res);
    expect(body).toMatchObject({ deleted: true, group: pair.group });
    expect(body.routes).toHaveLength(6);
    expect(body.routes.every((r) => r.outcome === "deleted" && r.stage === null && r.error === null)).toBe(true);
    expect(await routeCount(pair.group)).toBe(0);
    expect(Object.keys(await kvEntries()).sort()).toEqual(["keep-site.proxy.rulebox.org", "keep.proxy.rulebox.org"]);
    expect(cf.workersDomains().map((d) => d.hostname).sort()).toEqual(["keep-site.proxy.rulebox.org", "keep.proxy.rulebox.org"]);
    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'deployment.delete'")).toEqual([{ actor: "owner", action: "deployment.delete", subject: pair.group, result: "ok" }]);
    expect((await del(pair.group, { deps: cf.deps() })).status).toBe(404);
  });

  it("a route that fails stays as error, the others are deleted, and the same call resumes (idempotent)", async () => {
    const { cf, pair, beta } = await setup3();
    const betaCloudId = cf.workersDomains().find((d) => d.hostname === beta.cloud)!.id;
    cf.failOn("DELETE", `${DOMAINS_PATH}/${betaCloudId}`, 403, "Authentication error", { times: 1 });
    const res = await del(pair.group, { deps: cf.deps() });
    expect(res.status).toBe(502);
    const error = await errorOf(res);
    expect(error).toMatchObject({ code: "deployment_delete_incomplete", message: "1 of 6 routes could not be deleted.", details: { group: pair.group } });
    const results = error.details!["routes"] as Array<{ hostname: string; outcome: string; stage: string | null; error: { code: string } | null }>;
    expect(results).toHaveLength(6);
    expect(results.filter((r) => r.outcome === "deleted")).toHaveLength(5);
    expect(results.find((r) => r.outcome === "error")).toMatchObject({ hostname: beta.cloud, stage: "custom_domain", error: { code: "missing_permission" } });
    // The failed row is the only one left; its KV key is already gone.
    expect(await rows("SELECT hostname, status, status_detail FROM routes WHERE deployment_group = ?1", pair.group)).toEqual([
      { hostname: beta.cloud, status: "error", status_detail: expect.stringContaining("Delete incomplete at custom_domain") },
    ]);
    expect(await expectPrimaryInvariant(pair.group)).toBe(beta.cloud);
    expect(await kvEntries()).toEqual({});
    expect(await rows("SELECT result, detail FROM audit_log WHERE action = 'deployment.delete'")).toEqual([{ result: "error", detail: expect.stringContaining(`${beta.cloud}@custom_domain:missing_permission`) }]);

    // Resume: the group now only has the failed route; with the fault gone the call finishes.
    const again = await del(pair.group, { deps: cf.deps() });
    expect(again.status).toBe(200);
    expect((await json<{ routes: unknown[] }>(again)).routes).toHaveLength(1);
    expect(await routeCount(pair.group)).toBe(0);
    expect(cf.workersDomains()).toEqual([]);
  });

  it("every route failing is reported route by route, then a second call finishes the job", async () => {
    const { cf, pair } = await setup3();
    const res = await del(pair.group, { deps: cf.deps(), env: { RELAY_ROUTES: failingKv(env.RELAY_ROUTES, "delete") } });
    expect(res.status).toBe(502);
    const results = (await errorOf(res)).details!["routes"] as Array<{ outcome: string; stage: string }>;
    expect(results.map((r) => [r.outcome, r.stage])).toEqual(Array(6).fill(["error", "kv"]));
    expect((await rows<{ status: string }>("SELECT status FROM routes WHERE deployment_group = ?1", pair.group)).every((r) => r.status === "error")).toBe(true);
    expect(cf.callsTo("DELETE", DOMAINS_PATH)).toHaveLength(0);
    expect((await del(pair.group, { deps: cf.deps() })).status).toBe(200);
    expect(await routeCount(pair.group)).toBe(0);
    expect(await expectPrimaryInvariant(pair.group)).toBeNull();
  });

  it("a failing D1 row delete leaves that route as error and is resumable", async () => {
    const { cf, pair } = await setup3();
    const res = await del(pair.group, { deps: cf.deps(), env: { DB: failingDb(env.DB, /DELETE FROM routes/, { skip: 2, times: 1 }) } });
    expect(res.status).toBe(502);
    const results = (await errorOf(res)).details!["routes"] as Array<{ outcome: string; stage: string | null }>;
    expect(results.filter((r) => r.outcome === "error")).toEqual([expect.objectContaining({ stage: "database" })]);
    expect(await routeCount(pair.group)).toBe(1);
    expect((await del(pair.group, { deps: cf.deps() })).status).toBe(200);
  });

  it("works for a group whose routes have no stored Custom Domain id (found by hostname) and a deployment with a lone site route", async () => {
    const cf = newFakeTwoZones();
    cf.addWorkersDomain({ id: "wd-x", hostname: "lone-site.proxy.rulebox.org", zoneId: Z1, service: env.RELAY_WORKER_NAME });
    await insertRoute({ id: "lone", hostname: "lone-site.proxy.rulebox.org", kind: "site", group: "g-lone", cfResourceId: null });
    const res = await del("g-lone", { deps: cf.deps() });
    expect(res.status).toBe(200);
    expect(cf.workersDomains()).toEqual([]);
  });
});

describe("subrequest budget (free plan: 50 per request, D1 + KV + fetch)", () => {
  /** The largest legal deployment: 5 hostnames, 10 routes. */
  async function full() {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    for (const name of ["b", "c", "d"]) await addAliasOk(cookie, cf, pair.group, { name });
    await addAliasOk(cookie, cf, pair.group, { domainId: OTHER, name: "e" });
    expect(await routeCount(pair.group)).toBe(10);
    return { cf, pair };
  }
  const versionOf = async (group: string) => (await rows<{ m: string }>("SELECT MAX(updated_at) AS m FROM routes WHERE deployment_group = ?1", group))[0]!.m;

  async function measure(path: string, options: Parameters<typeof call>[1], cf: Fake, probe?: ReturnType<typeof convexUp>, kv: KVNamespace = env.RELAY_ROUTES) {
    const m = meter(env.DB, kv);
    cf.calls.length = 0;
    const res = await call(path, { cookie, ...options, env: { DB: m.db, RELAY_ROUTES: m.kv }, deps: { ...cf.deps(), ...(probe ? { fetch: probe } : {}) } });
    return { res, subrequests: m.total() + cf.calls.length + (probe?.mock.calls.length ?? 0) };
  }

  it("changing the target of a full deployment, with and without a complete rollback, stays well under 50", async () => {
    const { cf, pair } = await full();
    const probe = convexUp("brave-otter-2");
    const ok = await measure(`/api/deployments/${pair.group}`, { method: "PATCH", body: { target: "brave-otter-2", expectedUpdatedAt: await versionOf(pair.group) } }, cf, probe);
    expect(ok.res.status).toBe(200);
    expect(ok.subrequests).toBeLessThanOrEqual(25);

    // Worst case: the very last KV put fails, so ten keys are put back and the rows are restored.
    const bad = await measure(
      `/api/deployments/${pair.group}`,
      { method: "PATCH", body: { target: "gallant-civet-568", expectedUpdatedAt: await versionOf(pair.group) } },
      cf,
      convexUp("gallant-civet-568"),
      failingKv(env.RELAY_ROUTES, "put", { skip: 9, times: 1 }),
    );
    expect(bad.res.status).toBe(502);
    expect(bad.subrequests).toBeLessThanOrEqual(45);
  });

  it("deleting a full deployment, and adding the fifth hostname, stay under 50", async () => {
    const { cf, pair } = await full();
    const del = await measure(`/api/deployments/${pair.group}`, { method: "DELETE" }, cf);
    expect(del.res.status).toBe(200);
    expect(del.subrequests).toBeLessThanOrEqual(40);

    const cf2 = newFakeTwoZones();
    const p2 = await createPair(cookie, cf2, { name: "solo" });
    for (const name of ["b", "c", "d"]) await addAliasOk(cookie, cf2, p2.group, { name });
    const add = await measure(`/api/deployments/${p2.group}/hostnames`, { method: "POST", body: { domainId: OTHER, name: "fifth" } }, cf2);
    expect(add.res.status).toBe(201);
    expect(add.subrequests).toBeLessThanOrEqual(30);

    // The same request failing on the second route and rolling back both.
    cf2.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => (b as { hostname: string }).hostname === "sixth-site.proxy.rulebox.org" });
    const rolled = await measure(`/api/deployments/${p2.group}/hostnames`, { method: "POST", body: { domainId: DOMAIN, name: "sixth" } }, cf2);
    expect(rolled.res.status).toBe(409); // too many hostnames: refused before any work
    expect(rolled.subrequests).toBeLessThanOrEqual(10);
  });

  it("removing an alias that has to move the primary stays under 20", async () => {
    const { cf, pair } = await full();
    const remove = await measure(`/api/deployments/${pair.group}/hostnames/${pair.cloud.hostname}`, { method: "DELETE", body: { newPrimary: "b.proxy.rulebox.org" } }, cf);
    expect(remove.res.status).toBe(200);
    expect(remove.subrequests).toBeLessThanOrEqual(20);
  });
});

void [DOMAIN, Z1];