import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_ECH_READS } from "../src/zones/routes.js";
import { FAKE_TOKEN, fakeCloudflare } from "./cf-fake.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";

const Z1 = "1".repeat(32);
const Z2 = "2".repeat(32);
const Z3 = "3".repeat(32);

let cookie: string;
beforeEach(async () => {
  await resetDb();
  cookie = await createSession();
});

interface Zone {
  id: string;
  name: string;
  status: string | null;
  domainId: string | null;
  configured: boolean;
  enabled: boolean;
  proxyBase: string;
  defaultProxyBase: string;
  routeCount: number;
  ech: "on" | "off" | null;
  echError: { code: string; message: string; hint: string } | null;
  missing: boolean;
  updatedAt: string | null;
}
const listZones = async (cf: ReturnType<typeof fakeCloudflare>) =>
  (await json<{ zones: Zone[] }>(await call("/api/zones", { cookie, deps: cf.deps() }))).zones;
const patch = (cf: ReturnType<typeof fakeCloudflare>, zoneId: string, body: unknown, extra: Record<string, unknown> = {}) =>
  call(`/api/zones/${zoneId}`, { method: "PATCH", body, cookie, deps: cf.deps(), ...extra });
const errorCode = async (res: Response) => (await json<{ error: { code: string } }>(res)).error.code;

async function insertDomain(id: string, name: string, zoneId: string | null, extra: { enabled?: number; proxyBase?: string; mode?: string } = {}) {
  await env.DB.prepare(
    "INSERT INTO domains (id, name, mode, zone_id, host_zone_id, proxy_base, enabled, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  )
    .bind(id, name, extra.mode ?? "cloudflare", zoneId, extra.proxyBase ?? `proxy.${name}`, extra.enabled ?? 1)
    .run();
}

describe("GET /api/zones", () => {
  it("lists zones with defaults for zones that are not configured yet", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z2, name: "b.org" }, { id: Z1, name: "a.org", status: "pending" }], ech: { [Z1]: "off" } });
    const res = await call("/api/zones", { cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      zones: [
        { id: Z1, name: "a.org", status: "pending", domainId: null, configured: false, enabled: false, proxyBase: "proxy.a.org", defaultProxyBase: "proxy.a.org", routeCount: 0, ech: "off", echError: null, missing: false, updatedAt: null },
        { id: Z2, name: "b.org", status: "active", domainId: null, configured: false, enabled: false, proxyBase: "proxy.b.org", defaultProxyBase: "proxy.b.org", routeCount: 0, ech: "on", echError: null, missing: false, updatedAt: null },
      ],
    });
  });

  it("merges D1 domain state and counts routes", async () => {
    await insertDomain("d1", "a.org", Z1, { enabled: 1, proxyBase: "a.org" });
      for (const [i, kind] of ["cloud", "site"].entries()) {
      await env.DB.prepare(
        "INSERT INTO routes (id, domain_id, deployment_group, hostname, kind, target_url, enabled, cf_resource_type, status, created_at, updated_at) VALUES (?1, 'd1', 'g1', ?2, ?3, 'https://x.convex.cloud', 1, 'workers_domain', 'active', 't', 't')",
      )
        .bind(`r${i}`, `quiz${i}.a.org`, kind)
        .run();
    }
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    const [zone] = await listZones(cf);
    expect(zone).toMatchObject({ configured: true, enabled: true, proxyBase: "a.org", routeCount: 2, updatedAt: "2026-01-01T00:00:00.000Z", missing: false });
  });

  it("exposes the stored domain row id as domainId (what POST /api/deployments needs), also for a missing zone", async () => {
    await insertDomain("row-a", "a.org", Z1);
    await insertDomain("row-gone", "gone.org", Z3);
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }, { id: Z2, name: "b.org" }] });
    const zones = await listZones(cf);
    expect(zones.map((z) => [z.name, z.domainId])).toEqual([["a.org", "row-a"], ["b.org", null], ["gone.org", "row-gone"]]);
    // A configured zone's id is accepted by the create endpoint as `domainId`.
    expect(zones[0]!.domainId).toBe("row-a");
  });

  it("reports zones that exist in D1 but not in Cloudflare as missing and never deletes them (E16)", async () => {
    await insertDomain("d1", "gone.org", Z3);
    await insertDomain("d2", "ext.org", null, { mode: "external" });
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    const zones = await listZones(cf);
    expect(zones.map((z) => [z.name, z.missing])).toEqual([["a.org", false], ["gone.org", true]]);
    expect(zones[1]).toMatchObject({ id: Z3, status: null, enabled: true, proxyBase: "proxy.gone.org", ech: null, echError: null });
    expect(await rows("SELECT name FROM domains ORDER BY name")).toEqual([{ name: "ext.org" }, { name: "gone.org" }]);
    // No ECH call for a zone Cloudflare does not return.
    expect(cf.callsTo("GET", `/zones/${Z3}`)).toHaveLength(0);
  });

  it("isolates a per-zone ECH read failure: ech null plus echError, list still 200", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }, { id: Z2, name: "b.org" }], ech: { [Z2]: "off" } });
    cf.failOn("GET", `/zones/${Z1}/settings/ech`, 403, "Authentication error");
    const zones = await listZones(cf);
    expect(zones[0]).toMatchObject({ id: Z1, ech: null, echError: { code: "missing_permission", hint: expect.stringContaining("Zone > Zone Settings > Read") } });
    expect(zones[1]).toMatchObject({ id: Z2, ech: "off", echError: null });
  });

  it("caps ECH reads per request and reads enabled zones first", async () => {
    const many = Array.from({ length: MAX_ECH_READS + 3 }, (_, i) => ({ id: String(i).padStart(32, "0"), name: `z${String(i).padStart(2, "0")}.org` }));
    const last = many[many.length - 1]!;
    await insertDomain("dl", last.name, last.id, { enabled: 1 });
    const cf = fakeCloudflare({ zones: many });
    const zones = await listZones(cf);
    expect(zones.find((z) => z.id === last.id)?.ech).toBe("on");
    const skipped = zones.filter((z) => z.echError?.code === "ech_not_read");
    expect(skipped).toHaveLength(3);
    expect(cf.callsTo("GET", "/zones/").filter((c) => c.path.endsWith("/settings/ech"))).toHaveLength(MAX_ECH_READS);
  });

  it("surfaces a missing Zone Read permission with the exact name (E12)", async () => {
    const cf = fakeCloudflare();
    cf.failOn("GET", "/zones", 403, "Authentication error");
    const res = await call("/api/zones", { cookie, deps: cf.deps() });
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string; hint: string } }>(res)).error).toMatchObject({ code: "missing_permission", hint: expect.stringContaining('"Zone > Zone > Read"') });
  });

  it("answers 503 when the Cloudflare token or account id is not configured", async () => {
    const res = await call("/api/zones", { cookie, env: { CF_ACCOUNT_ID: "REPLACE_ME" } });
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("server_misconfigured");
  });

  it("sends the API token to Cloudflare only and never to the client", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    const res = await call("/api/zones", { cookie, deps: cf.deps() });
    expect(await res.text()).not.toContain(FAKE_TOKEN);
    expect(cf.calls.every((c) => c.authorization === `Bearer ${FAKE_TOKEN}`)).toBe(true);
  });
});

describe("PATCH /api/zones/:zoneId", () => {
  it("creates the domain row on first enable with the default proxy base, and audits it", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    const res = await patch(cf, Z1, { enabled: true });
    expect(res.status).toBe(200);
    const { zone } = await json<{ zone: { id: string; name: string; enabled: boolean; proxyBase: string; updatedAt: string } }>(res);
    expect(zone).toMatchObject({ id: Z1, name: "rulebox.org", enabled: true, proxyBase: "proxy.rulebox.org" });
    expect(await rows("SELECT name, mode, zone_id, host_zone_id, proxy_base, enabled, updated_at FROM domains")).toEqual([
      { name: "rulebox.org", mode: "cloudflare", zone_id: Z1, host_zone_id: null, proxy_base: "proxy.rulebox.org", enabled: 1, updated_at: zone.updatedAt },
    ]);
    expect(await rows("SELECT actor, action, subject, result FROM audit_log WHERE action = 'zone.update'")).toEqual([
      { actor: "owner", action: "zone.update", subject: "rulebox.org", result: "ok" },
    ]);
  });

  it("creates a new row disabled unless told otherwise", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    const res = await patch(cf, Z1, { proxyBase: "edge.rulebox.org" });
    expect((await json<{ zone: { enabled: boolean } }>(res)).zone.enabled).toBe(false);
  });

  it("accepts the bare zone via an empty string and a subdomain of the zone", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    expect((await json<{ zone: { proxyBase: string } }>(await patch(cf, Z1, { proxyBase: "" }))).zone.proxyBase).toBe("rulebox.org");
    expect((await json<{ zone: { proxyBase: string } }>(await patch(cf, Z1, { proxyBase: " A.B.Rulebox.org " }))).zone.proxyBase).toBe("a.b.rulebox.org");
    expect((await json<{ zone: { proxyBase: string } }>(await patch(cf, Z1, { proxyBase: "rulebox.org" }))).zone.proxyBase).toBe("rulebox.org");
  });

  it.each([
    ["another domain", "proxy.evil.com"],
    ["a lookalike suffix", "proxy.notrulebox.org"],
    ["the zone as a prefix of another name", "rulebox.org.evil.com"],
  ])("rejects a proxy base outside the zone: %s", async (_label, proxyBase) => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    const res = await patch(cf, Z1, { proxyBase });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_proxy_base");
    expect(await rows("SELECT * FROM domains")).toHaveLength(0);
  });

  it.each(["bad_host", "proxy..rulebox.org", "-x.rulebox.org", `${"a".repeat(64)}.rulebox.org`, "https://proxy.rulebox.org", "proxy.rulebox.org/x"])(
    "rejects an invalid hostname %j",
    async (proxyBase) => {
      const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
      const res = await patch(cf, Z1, { proxyBase });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    },
  );

  it("validates the body and the zone id", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    expect((await patch(cf, Z1, {})).status).toBe(400);
    expect((await patch(cf, Z1, { enabled: "yes" })).status).toBe(400);
    expect((await patch(cf, Z1, { enabled: true, extra: 1 })).status).toBe(400);
    expect((await patch(cf, "not-a-zone-id", { enabled: true })).status).toBe(400);
    expect((await call(`/api/zones/${Z1}`, { method: "PATCH", rawBody: "{nope", cookie, deps: cf.deps() })).status).toBe(400);
    expect(cf.calls).toHaveLength(0);
  });

  it("updates an existing row and keeps the fields that were not sent", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    await patch(cf, Z1, { enabled: true, proxyBase: "edge.rulebox.org" });
    const res = await patch(cf, Z1, { enabled: false });
    expect((await json<{ zone: Record<string, unknown> }>(res)).zone).toMatchObject({ enabled: false, proxyBase: "edge.rulebox.org" });
    expect(await rows("SELECT COUNT(*) AS n FROM domains")).toEqual([{ n: 1 }]);
  });

  it("returns 404 when Cloudflare does not know the zone", async () => {
    const cf = fakeCloudflare({ zones: [] });
    const res = await patch(cf, Z1, { enabled: true });
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("zone_not_found");
  });

  describe("optimistic concurrency (E14)", () => {
    it("accepts a matching expectedUpdatedAt and changes the version", async () => {
      const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
      const first = (await json<{ zone: { updatedAt: string } }>(await patch(cf, Z1, { enabled: true, expectedUpdatedAt: null }))).zone.updatedAt;
      const second = await patch(cf, Z1, { enabled: false, expectedUpdatedAt: first });
      expect(second.status).toBe(200);
      expect((await json<{ zone: { updatedAt: string } }>(second)).zone.updatedAt > first).toBe(true);
    });

    it("returns 409 conflict for a stale expectedUpdatedAt and does not write", async () => {
      const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
      const first = (await json<{ zone: { updatedAt: string } }>(await patch(cf, Z1, { enabled: true }))).zone.updatedAt;
      await patch(cf, Z1, { enabled: false, expectedUpdatedAt: first }); // someone else got there first
      const stale = await patch(cf, Z1, { enabled: true, expectedUpdatedAt: first });
      expect(stale.status).toBe(409);
      expect(await json(stale)).toEqual({ error: { code: "conflict", message: expect.any(String), hint: expect.stringContaining("Reload") } });
      expect(await rows("SELECT enabled FROM domains")).toEqual([{ enabled: 0 }]);
    });

    it("returns 409 when the client expects a row that does not exist, or no row but one exists", async () => {
      const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
      expect((await patch(cf, Z1, { enabled: true, expectedUpdatedAt: "2026-01-01T00:00:00.000Z" })).status).toBe(409);
      await patch(cf, Z1, { enabled: true });
      expect((await patch(cf, Z1, { enabled: false, expectedUpdatedAt: null })).status).toBe(409);
    });

    it("never reuses a version even for two writes in the same millisecond", async () => {
      const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
      const versions = new Set<string>();
      for (let i = 0; i < 5; i++) {
        versions.add((await json<{ zone: { updatedAt: string } }>(await patch(cf, Z1, { enabled: i % 2 === 0 }))).zone.updatedAt);
      }
      expect(versions.size).toBe(5);
    });
  });

  it("refuses to take over a name registered as an external domain", async () => {
    await insertDomain("d1", "rulebox.org", null, { mode: "external" });
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    const res = await patch(cf, Z1, { enabled: true });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("domain_name_taken");
  });
});

describe("POST /api/zones/:zoneId/ech-off", () => {
  const post = (cf: ReturnType<typeof fakeCloudflare>, zoneId = Z1) =>
    call(`/api/zones/${zoneId}/ech-off`, { method: "POST", body: {}, cookie, deps: cf.deps() });

  it("PATCHes ech to off, re-reads it and audits the change", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }], ech: { [Z1]: "on" } });
    await insertDomain("d1", "rulebox.org", Z1);
    const res = await post(cf);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ zoneId: Z1, ech: "off", verified: true });
    expect(cf.echOf(Z1)).toBe("off");
    expect(cf.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /zones/${Z1}/settings/ech`, `GET /zones/${Z1}/settings/ech`]);
    expect(cf.calls[0]!.body).toEqual({ value: "off" });
    expect(await rows("SELECT actor, action, subject, result, detail FROM audit_log WHERE action = 'zone.ech_off'")).toEqual([
      { actor: "owner", action: "zone.ech_off", subject: "rulebox.org", result: "ok", detail: "ech=off verified=true" },
    ]);
  });

  it("is the only route that changes a zone setting", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    await listZones(cf);
    await patch(cf, Z1, { enabled: true });
    expect(cf.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("audits and maps a Cloudflare failure (missing Zone Settings > Edit, E12)", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    cf.failOn("PATCH", `/zones/${Z1}/settings/ech`, 403, "Authentication error");
    const res = await post(cf);
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string; hint: string } }>(res)).error).toMatchObject({
      code: "missing_permission",
      hint: expect.stringContaining('"Zone > Zone Settings > Edit"'),
    });
    expect(await rows("SELECT subject, result, detail FROM audit_log WHERE action = 'zone.ech_off'")).toEqual([
      { subject: Z1, result: "error", detail: "missing_permission" },
    ]);
  });

  it("still succeeds, with verified false, when only the re-read fails", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }] });
    // First call (PATCH) works; the GET after it fails.
    cf.failOn("GET", `/zones/${Z1}/settings/ech`, 500, "boom");
    const res = await post(cf);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ zoneId: Z1, ech: "off", verified: false });
  });

  it("rejects an invalid zone id without calling Cloudflare", async () => {
    const cf = fakeCloudflare();
    expect((await post(cf, "nope")).status).toBe(400);
    expect(cf.calls).toHaveLength(0);
  });
});
