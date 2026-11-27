import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { IMPORT_DNS_CHECK_CAP, IMPORT_UNIT_BUDGET } from "../src/transfer.js";
import { clearKv, kvEntries, meter } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { Z1, Z2, createPair, insertDomain, insertRoute } from "./seed.js";
import { DOMAINS_PATH, OTHER, addAliasOk, errorOf, expectPrimaryInvariant, newFakeTwoZones, primariesOf, seedDomains, type Fake } from "./group-helpers.js";

let cookie: string;
beforeEach(async () => {
  await resetDb();
  await clearKv();
  cookie = await createSession();
  await seedDomains();
});

type Doc = ReturnType<typeof makeDoc>;
const host = (hostname: string, kind: "cloud" | "site", extra: Record<string, unknown> = {}) => ({
  hostname,
  domain: "rulebox.org",
  kind,
  target: `https://gallant-civet-568.convex.${kind}`,
  enabled: true,
  ...extra,
});
const dep = (group: string, hostnames: Array<ReturnType<typeof host>>, extra: Record<string, unknown> = {}) => ({
  group,
  projectLabel: null as string | null,
  primary: null as string | null,
  hostnames,
  ...extra,
});
const makeDoc = (deployments: Array<ReturnType<typeof dep>>, extra: Record<string, unknown> = {}) => ({
  version: 1,
  exportedAt: "2026-11-27T00:00:00.000Z",
  domains: [] as unknown[],
  deployments,
  ...extra,
});
/** A deployment `<name>` + `<name>-site` on rulebox.org. */
const pairDep = (group: string, name: string, extra: Record<string, unknown> = {}) =>
  dep(group, [host(`${name}.proxy.rulebox.org`, "cloud"), host(`${name}-site.proxy.rulebox.org`, "site")], { primary: `${name}.proxy.rulebox.org`, ...extra });

const run = (doc: unknown, cf: Fake, query = "", extra: Parameters<typeof call>[1] = {}) => call(`/api/import${query}`, { body: doc, cookie, deps: cf.deps(), ...extra });

interface Item {
  index: number;
  hostname: string;
  kind: string;
  action: string;
  code: string | null;
  message: string | null;
  changes: string[];
  dnsChecked: boolean;
}
interface DryRun {
  dryRun: true;
  plan: { creates: Item[]; updates: Item[]; unchanged: Item[]; conflicts: Item[] };
  checkedThrough: number;
  nextCursor: number | null;
  total: number;
  warnings: Array<{ code: string; message: string }>;
}
interface Apply {
  dryRun: false;
  results: Array<{ index: number; hostname: string; kind: string; status: string; code: string | null; message: string | null }>;
  remaining: Array<{ index: number; hostname: string }>;
  nextCursor: number | null;
  total: number;
  counts: Record<string, number>;
  warnings: unknown[];
  note: string | null;
}

describe("GET /api/export", () => {
  it("exports domains and deployments in a stable shape, without ids or secrets", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf, { label: "Quiz" });
    const beta = await addAliasOk(cookie, cf, pair.group, { name: "beta" });
    await env.DB.prepare("UPDATE routes SET enabled = 0 WHERE hostname = ?1").bind(beta.cloud).run();
    await insertRoute({ id: "half", hostname: "half.proxy.rulebox.org", group: "g-half", status: "provisioning" });

    const res = await call("/api/export", { cookie, deps: cf.deps() });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("convex-relay-export.json");
    const doc = await json<Record<string, unknown>>(res);
    expect(Object.keys(doc).sort()).toEqual(["deployments", "domains", "exportedAt", "version"]);
    expect(doc["version"]).toBe(1);
    expect(new Date(doc["exportedAt"] as string).toISOString()).toBe(doc["exportedAt"]);
    expect(doc["domains"]).toEqual([
      { name: "other.dev", mode: "cloudflare", proxyBase: "proxy.other.dev", enabled: true },
      { name: "rulebox.org", mode: "cloudflare", proxyBase: "proxy.rulebox.org", enabled: true },
    ]);
    expect(doc["deployments"]).toEqual([
      {
        group: pair.group,
        projectLabel: "Quiz",
        primary: pair.cloud.hostname,
        hostnames: [
          { hostname: pair.cloud.hostname, domain: "rulebox.org", kind: "cloud", target: "https://gallant-civet-568.convex.cloud", enabled: true },
          { hostname: pair.site.hostname, domain: "rulebox.org", kind: "site", target: "https://gallant-civet-568.convex.site", enabled: true },
          { hostname: beta.cloud, domain: "rulebox.org", kind: "cloud", target: "https://gallant-civet-568.convex.cloud", enabled: false },
          { hostname: beta.site, domain: "rulebox.org", kind: "site", target: "https://gallant-civet-568.convex.site", enabled: true },
        ],
      },
    ]);
    // No secrets and no D1 / Cloudflare identifiers.
    const text = JSON.stringify(doc);
    for (const secret of [Z1, Z2, "wd-1", pair.cloud.id, "dom-1", env.CF_API_TOKEN, env.SESSION_SECRET, env.SETUP_TOKEN, "cf_resource", "status"]) expect(text).not.toContain(secret);
    expect(await rows("SELECT actor, action, result, detail FROM audit_log WHERE action = 'transfer.export'")).toEqual([
      { actor: "owner", action: "transfer.export", result: "ok", detail: "domains=2 deployments=1 hostnames=4" },
    ]);
  });

  it("an export of an empty install is valid", async () => {
    const doc = await json<{ deployments: unknown[] }>(await call("/api/export", { cookie }));
    expect(doc.deployments).toEqual([]);
  });

  it("an export imports into a fresh install and restores the same deployments (round trip)", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf, { label: "Quiz" });
    const beta = await addAliasOk(cookie, cf, pair.group, { name: "beta", includeSite: false });
    const mirror = await addAliasOk(cookie, cf, pair.group, { domainId: OTHER, name: "mirror" });
    await call(`/api/deployments/${pair.group}/hostnames/${pair.cloud.hostname}`, { method: "DELETE", cookie, deps: cf.deps(), body: { newPrimary: beta.cloud } });
    const exported = await json<Doc>(await call("/api/export", { cookie }));
    const wanted = await rows("SELECT hostname, kind, target_url, enabled, project_label, deployment_group, is_primary FROM routes ORDER BY hostname");

    // A fresh install: empty D1 routes, KV and Cloudflare, same domains.
    await resetDb();
    await clearKv();
    cookie = await createSession();
    await seedDomains();
    const fresh = newFakeTwoZones();
    const dry = await json<DryRun>(await run(exported, fresh, "?dryRun=1"));
    expect(dry.plan.creates.map((i) => i.hostname)).toEqual([beta.cloud, mirror.cloud, mirror.site]);
    expect(dry.plan.conflicts).toEqual([]);
    const applied = await json<Apply>(await run(exported, fresh));
    expect(applied.counts).toEqual({ created: 3, updated: 0, unchanged: 0, skipped: 0, failed: 0 });
    expect(await rows("SELECT hostname, kind, target_url, enabled, project_label, deployment_group, is_primary FROM routes ORDER BY hostname")).toEqual(wanted);
    expect(await expectPrimaryInvariant(pair.group)).toBe(beta.cloud);
    expect(Object.keys(await kvEntries()).sort()).toEqual([beta.cloud, mirror.cloud, mirror.site!].sort());
    // Importing the same document again changes nothing.
    const again = await json<Apply>(await run(exported, fresh));
    expect(again.counts).toEqual({ created: 0, updated: 0, unchanged: 3, skipped: 0, failed: 0 });
  });
});

describe("POST /api/import: validation and limits", () => {
  it("rejects unknown versions, unknown fields, wrong types and non-JSON", async () => {
    const cf = newFakeTwoZones();
    const good = makeDoc([pairDep("g1", "a")]);
    for (const [label, body] of [
      ["version 2", { ...good, version: 2 }],
      ["no version", { ...good, version: undefined }],
      ["unknown field", { ...good, extra: 1 }],
      ["unknown host field", makeDoc([dep("g", [host("a.proxy.rulebox.org", "cloud", { id: "x" })])])],
      ["bad kind", makeDoc([dep("g", [host("a.proxy.rulebox.org", "other" as "cloud")])])],
      ["empty hostnames", makeDoc([dep("g", [])])],
      ["bad group", makeDoc([dep("bad group!", [host("a.proxy.rulebox.org", "cloud")])])],
      ["bad domain mode", { ...good, domains: [{ name: "x.org", mode: "other", proxyBase: "", enabled: true }] }],
      ["not an object", []],
    ] as const) {
      const res = await run(body, cf, "?dryRun=1");
      expect([res.status, (await errorOf(res)).code], label).toEqual([400, "invalid_request"]);
    }
    expect((await errorOf(await run({ ...good, version: 2 }, cf))).message).toContain("Unsupported export version");
    expect((await run(undefined, cf, "", { rawBody: "{nope" })).status).toBe(400);
    expect((await run(good, cf, "?dryRun=maybe")).status).toBe(400);
    expect((await run(good, cf, "?cursor=-1")).status).toBe(400);
    expect(cf.calls).toHaveLength(0);
  });

  it("rejects more than 200 hostnames in total (even spread over deployments)", async () => {
    const cf = newFakeTwoZones();
    const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => host(`${prefix}${i}.proxy.rulebox.org`, "cloud"));
    expect((await run(makeDoc([dep("g1", many(200, "a"))]), cf, "?dryRun=1")).status).toBe(200);
    for (const doc of [makeDoc([dep("g1", many(201, "a"))]), makeDoc([dep("g1", many(100, "a")), dep("g2", many(101, "b"))])]) {
      const res = await run(doc, cf, "?dryRun=1");
      expect([res.status, (await errorOf(res)).code]).toEqual([400, "invalid_request"]);
      expect((await errorOf(res)).message).toContain("200");
    }
  });

  it("rejects a body over 1 MB with 413, and accepts a large valid one", async () => {
    const cf = newFakeTwoZones();
    const huge = JSON.stringify({ ...makeDoc([]), pad: "x".repeat(1024 * 1024) });
    const res = await run(undefined, cf, "?dryRun=1", { rawBody: huge });
    expect([res.status, (await errorOf(res)).code]).toEqual([413, "payload_too_large"]);
    // Well over the 16 KB of other endpoints, still fine.
    const big = makeDoc([dep("g1", Array.from({ length: 200 }, (_, i) => host(`a${i}.proxy.rulebox.org`, "cloud", { target: "https://gallant-civet-568.convex.cloud" })), { projectLabel: "x".repeat(64) })]);
    expect(JSON.stringify(big).length).toBeGreaterThan(16 * 1024);
    expect((await run(big, cf, "?dryRun=1")).status).toBe(200);
  });
});

describe("POST /api/import?dryRun=1 (E17)", () => {
  /** Everything the plan can say, in one document. */
  async function mixed() {
    const cf = newFakeTwoZones({ dnsRecords: [{ zoneId: Z1, name: "dns.proxy.rulebox.org", type: "CNAME" }] });
    const pair = await createPair(cookie, cf, { label: "Old" });
    await addAliasOk(cookie, cf, pair.group, { name: "beta" });
    const other = await createPair(cookie, cf, { name: "taken" });
    await insertDomain("ext", "ext.org", null, { mode: "external" });
    await insertDomain("off", "off.org", "3".repeat(32), { enabled: 0 });
    const doc = makeDoc([
      dep(
        pair.group,
        [
          host(pair.cloud.hostname, "cloud", { target: "https://new-name-1.convex.cloud" }), // update: target
          host(pair.site.hostname, "site", { target: "https://new-name-1.convex.site" }), // update: target
          host("beta.proxy.rulebox.org", "cloud", { enabled: false }), // update: enabled + label + primary
          host("beta-site.proxy.rulebox.org", "site"), // update: label only
          host("gamma.proxy.rulebox.org", "cloud"), // create
          host("gamma-site.proxy.rulebox.org", "site"), // create
        ],
        { projectLabel: "New", primary: "beta.proxy.rulebox.org" },
      ),
      dep("g-new", [
        host(other.cloud.hostname, "cloud"), // conflict: used by another deployment
        host("dns.proxy.rulebox.org", "cloud"), // conflict: DNS record exists
        host("evil.proxy.rulebox.org", "cloud", { target: "https://evil.example" }), // conflict: invalid_target
        host("wrongkind.proxy.rulebox.org", "cloud", { target: "https://gallant-civet-568.convex.site" }), // conflict: kind mismatch
        host("x.proxy.nowhere.net", "cloud", { domain: "nowhere.net" }), // conflict: domain missing
        host("x.proxy.off.org", "cloud", { domain: "off.org" }), // conflict: domain disabled
        host("x.proxy.ext.org", "cloud", { domain: "ext.org" }), // conflict: not a Cloudflare zone
        host("elsewhere.example.com", "cloud"), // conflict: outside domain
        host("Bad_Name.proxy.rulebox.org", "cloud"), // conflict: invalid hostname
        host("gamma.proxy.rulebox.org", "cloud"), // conflict: duplicate in the document
        host("fine.proxy.rulebox.org", "cloud"), // create (new group)
      ]),
    ]);
    return { cf, pair, other, doc };
  }

  it("classifies every hostname with a reason, writes nothing and only reads Cloudflare", async () => {
    const { cf, pair, doc } = await mixed();
    const before = {
      routes: await rows("SELECT * FROM routes ORDER BY id"),
      kv: await kvEntries(),
      audit: (await rows("SELECT id FROM audit_log")).length,
    };
    cf.calls.length = 0;
    const res = await run(doc, cf, "?dryRun=1");
    expect(res.status).toBe(200);
    const body = await json<DryRun>(res);
    const byHost = (list: Item[]) => Object.fromEntries(list.map((i) => [i.hostname, i]));
    const { creates, updates, unchanged, conflicts } = body.plan;

    expect(creates.map((i) => i.hostname)).toEqual(["gamma.proxy.rulebox.org", "gamma-site.proxy.rulebox.org", "fine.proxy.rulebox.org"]);
    expect(creates.every((i) => i.dnsChecked && i.code === null)).toBe(true);
    expect(byHost(updates)[pair.cloud.hostname]).toMatchObject({ changes: ["target", "projectLabel"] });
    expect(byHost(updates)[pair.site.hostname]).toMatchObject({ changes: ["target", "projectLabel"] });
    expect(byHost(updates)["beta.proxy.rulebox.org"]).toMatchObject({ changes: ["enabled", "projectLabel", "primary"] });
    expect(byHost(updates)["beta-site.proxy.rulebox.org"]).toMatchObject({ changes: ["projectLabel"] });
    expect(unchanged).toEqual([]);

    const codes = Object.fromEntries(conflicts.map((i) => [i.hostname, i.code]));
    expect(codes).toEqual({
      "taken.proxy.rulebox.org": "hostname_taken",
      "dns.proxy.rulebox.org": "dns_record_exists",
      "evil.proxy.rulebox.org": "invalid_target",
      "wrongkind.proxy.rulebox.org": "target_kind_mismatch",
      "x.proxy.nowhere.net": "domain_missing",
      "x.proxy.off.org": "domain_disabled",
      "x.proxy.ext.org": "domain_misconfigured", // an external domain without a host zone
      "elsewhere.example.com": "hostname_outside_domain",
      "bad_name.proxy.rulebox.org": "invalid_hostname", // hostnames are lower-cased by the schema
      "gamma.proxy.rulebox.org": "duplicate_in_document", // the SECOND gamma; the first one is the create
    });
    expect(byHost(body.plan.conflicts)["gamma.proxy.rulebox.org"]).toMatchObject({ index: 15 });
    expect(conflicts.every((i) => i.message && i.message.length > 0)).toBe(true);
    expect(byHost(conflicts)["taken.proxy.rulebox.org"]!.message).toContain("another deployment");
    expect(body.total).toBe(17);
    expect(creates.map((i) => i.index)).toEqual([4, 5, 16]);

    // Dry run: read-only against Cloudflare, nothing changed, nothing audited.
    expect(cf.calls.every((c) => c.method === "GET")).toBe(true);
    expect({ routes: await rows("SELECT * FROM routes ORDER BY id"), kv: await kvEntries(), audit: (await rows("SELECT id FROM audit_log")).length }).toEqual(before);
  });

  it("checks DNS for every create within the cap, once per hostname and once per zone", async () => {
    const { cf, doc } = await mixed();
    cf.calls.length = 0;
    await run(doc, cf, "?dryRun=1");
    expect(cf.callsTo("GET", `/zones/${Z1}/dns_records`)).toHaveLength(4); // gamma, gamma-site, dns, fine
    expect(cf.callsTo("GET", `/zones/${Z1}`).filter((c) => c.path === `/zones/${Z1}`)).toHaveLength(1);
  });

  it("flags unchanged routes, a missing zone (E16) and an ignorable primary", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const doc = makeDoc([
      dep(pair.group, [host(pair.cloud.hostname, "cloud"), host(pair.site.hostname, "site")], { primary: "nope.proxy.rulebox.org" }),
      pair2("g2", "new"),
    ]);
    function pair2(group: string, name: string) {
      return pairDep(group, name);
    }
    cf.removeZone(Z1);
    const body = await json<DryRun>(await run(doc, cf, "?dryRun=1"));
    expect(body.plan.unchanged.map((i) => i.hostname)).toEqual([pair.cloud.hostname, pair.site.hostname]);
    expect(body.plan.conflicts.map((i) => [i.hostname, i.code])).toEqual([["new.proxy.rulebox.org", "domain_missing"], ["new-site.proxy.rulebox.org", "domain_missing"]]);
    expect(body.warnings).toEqual([{ code: "unknown_primary", message: expect.stringContaining("nope.proxy.rulebox.org") }]);
  });

  it("caps the Cloudflare checks per request and lets the client continue with a cursor", async () => {
    const cf = newFakeTwoZones();
    const deployments = Array.from({ length: 35 }, (_, i) => dep(`g${i}`, [host(`n${i}.proxy.rulebox.org`, "cloud")]));
    const doc = makeDoc(deployments);
    cf.calls.length = 0;
    const first = await json<DryRun>(await run(doc, cf, "?dryRun=1"));
    expect(first.plan.creates).toHaveLength(35);
    expect(first.plan.creates.filter((i) => i.dnsChecked)).toHaveLength(IMPORT_DNS_CHECK_CAP);
    expect(first).toMatchObject({ checkedThrough: IMPORT_DNS_CHECK_CAP - 1, nextCursor: IMPORT_DNS_CHECK_CAP, total: 35 });
    expect(cf.callsTo("GET", `/zones/${Z1}/dns_records`)).toHaveLength(IMPORT_DNS_CHECK_CAP);

    cf.calls.length = 0;
    const second = await json<DryRun>(await run(doc, cf, `?dryRun=1&cursor=${first.nextCursor}`));
    expect(second.plan.creates.filter((i) => i.dnsChecked).map((i) => i.index)).toEqual([30, 31, 32, 33, 34]);
    expect(second).toMatchObject({ checkedThrough: 34, nextCursor: null });
    expect(cf.callsTo("GET", `/zones/${Z1}/dns_records`)).toHaveLength(5);
  });

  it("a failing Cloudflare read leaves the item unchecked with a warning, not a conflict", async () => {
    const cf = newFakeTwoZones();
    cf.failOn("GET", `/zones/${Z1}/dns_records`, 403, "Authentication error");
    const body = await json<DryRun>(await run(makeDoc([pairDep("g1", "a")]), cf, "?dryRun=1"));
    expect(body.plan.creates.map((i) => [i.hostname, i.dnsChecked])).toEqual([["a.proxy.rulebox.org", false], ["a-site.proxy.rulebox.org", false]]);
    expect(body.warnings.map((w) => w.code)).toEqual(["cloudflare_check_failed", "cloudflare_check_failed"]);
  });

  it("refuses to plan more hostnames than a deployment may have", async () => {
    const cf = newFakeTwoZones();
    const doc = makeDoc([dep("g1", ["a", "b", "c", "d", "e", "f"].map((n) => host(`${n}.proxy.rulebox.org`, "cloud")))]);
    const body = await json<DryRun>(await run(doc, cf, "?dryRun=1"));
    expect(body.plan.creates).toHaveLength(5);
    expect(body.plan.conflicts.map((i) => [i.hostname, i.code])).toEqual([["f.proxy.rulebox.org", "too_many_hostnames"]]);
  });

  it("does not create a site route whose cloud route is a conflict", async () => {
    const cf = newFakeTwoZones({ dnsRecords: [{ zoneId: Z1, name: "a.proxy.rulebox.org" }] });
    const body = await json<DryRun>(await run(makeDoc([pairDep("g1", "a")]), cf, "?dryRun=1"));
    expect(body.plan.conflicts.map((i) => [i.hostname, i.code])).toEqual([["a.proxy.rulebox.org", "dns_record_exists"], ["a-site.proxy.rulebox.org", "paired_route_conflict"]]);
  });

  it("a route that is still provisioning is a conflict when it would change", async () => {
    const cf = newFakeTwoZones();
    await insertRoute({ id: "p", hostname: "a.proxy.rulebox.org", group: "g1", status: "provisioning" });
    const body = await json<DryRun>(await run(makeDoc([dep("g1", [host("a.proxy.rulebox.org", "cloud", { enabled: false })])]), cf, "?dryRun=1"));
    expect(body.plan.conflicts.map((i) => i.code)).toEqual(["route_busy"]);
  });
});

describe("POST /api/import (apply)", () => {
  it("dry run and apply agree: creates are created, updates updated, conflicts skipped with the same reason", async () => {
    const cf = newFakeTwoZones({ dnsRecords: [{ zoneId: Z1, name: "dns.proxy.rulebox.org" }] });
    const pair = await createPair(cookie, cf, { label: "Old" });
    const other = await createPair(cookie, cf, { name: "taken" });
    const doc = makeDoc([
      dep(pair.group, [host(pair.cloud.hostname, "cloud", { target: "https://new-name-1.convex.cloud" }), host(pair.site.hostname, "site", { target: "https://new-name-1.convex.site" }), host("gamma.proxy.rulebox.org", "cloud")], {
        projectLabel: "New",
        primary: pair.cloud.hostname,
      }),
      dep("g-new", [host(other.cloud.hostname, "cloud"), host("dns.proxy.rulebox.org", "cloud"), host("evil.proxy.rulebox.org", "cloud", { target: "https://evil.example" })]),
    ]);
    const plan = (await json<DryRun>(await run(doc, cf, "?dryRun=1"))).plan;
    const res = await run(doc, cf);
    expect(res.status).toBe(200);
    const applied = await json<Apply>(res);

    const expected = new Map<string, string>();
    for (const [action, status] of [["create", "created"], ["update", "updated"], ["unchanged", "unchanged"], ["conflict", "skipped"]] as const) {
      for (const item of [...plan.creates, ...plan.updates, ...plan.unchanged, ...plan.conflicts].filter((i) => i.action === action)) expected.set(item.hostname, status);
    }
    expect(applied.results.map((r) => [r.hostname, r.status])).toEqual(applied.results.map((r) => [r.hostname, expected.get(r.hostname)]));
    expect(applied.counts).toEqual({ created: 1, updated: 2, unchanged: 0, skipped: 3, failed: 0 });
    for (const conflict of plan.conflicts) {
      expect(applied.results.find((r) => r.hostname === conflict.hostname)).toMatchObject({ status: "skipped", code: conflict.code, message: conflict.message });
    }
    expect(applied).toMatchObject({ remaining: [], nextCursor: null, total: 6, note: "Live everywhere within about 60 seconds." });

    // State: updated targets (D1 + KV), label on every route of the group, new routes created, conflicts untouched.
    expect(await rows("SELECT hostname, target_url, project_label FROM routes WHERE deployment_group = ?1 ORDER BY hostname", pair.group)).toEqual([
      { hostname: "gamma.proxy.rulebox.org", target_url: "https://gallant-civet-568.convex.cloud", project_label: "New" },
      { hostname: pair.site.hostname, target_url: "https://new-name-1.convex.site", project_label: "New" },
      { hostname: pair.cloud.hostname, target_url: "https://new-name-1.convex.cloud", project_label: "New" },
    ]);
    expect(JSON.parse((await env.RELAY_ROUTES.get(pair.cloud.hostname))!).target).toBe("https://new-name-1.convex.cloud");
    expect((await rows("SELECT hostname FROM routes WHERE hostname IN ('dns.proxy.rulebox.org', 'evil.proxy.rulebox.org')"))).toEqual([]);
    expect(await rows("SELECT deployment_group FROM routes WHERE hostname = ?1", other.cloud.hostname)).toEqual([{ deployment_group: other.group }]);
    expect(await expectPrimaryInvariant(pair.group)).toBe(pair.cloud.hostname);
    expect(await rows("SELECT id FROM routes WHERE deployment_group = 'g-new'")).toEqual([]);
  });

  it("applies enabled, label-only and primary updates through the normal edit code", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const beta = await addAliasOk(cookie, cf, pair.group, { name: "beta" });
    const doc = makeDoc([
      dep(
        pair.group,
        [host(pair.cloud.hostname, "cloud", { enabled: false }), host(pair.site.hostname, "site"), host(beta.cloud, "cloud"), host(beta.site!, "site")],
        { projectLabel: "Labelled", primary: beta.cloud },
      ),
    ]);
    const applied = await json<Apply>(await run(doc, cf));
    expect(applied.counts).toEqual({ created: 0, updated: 4, unchanged: 0, skipped: 0, failed: 0 });
    expect(await rows("SELECT hostname, enabled, status, project_label, is_primary FROM routes WHERE kind = 'cloud' ORDER BY hostname")).toEqual([
      { hostname: beta.cloud, enabled: 1, status: "pending_cert", project_label: "Labelled", is_primary: 1 },
      { hostname: pair.cloud.hostname, enabled: 0, status: "disabled", project_label: "Labelled", is_primary: 0 },
    ]);
    expect(await env.RELAY_ROUTES.get(pair.cloud.hostname)).toBeNull();
    expect(await primariesOf(pair.group)).toEqual([beta.cloud]);
  });

  it("uses the document's primary for a new deployment even when it is listed second", async () => {
    const cf = newFakeTwoZones();
    const doc = makeDoc([dep("g1", [host("a.proxy.rulebox.org", "cloud"), host("b.proxy.rulebox.org", "cloud")], { primary: "b.proxy.rulebox.org" })]);
    expect((await json<Apply>(await run(doc, cf))).counts.created).toBe(2);
    expect(await expectPrimaryInvariant("g1")).toBe("b.proxy.rulebox.org");
    // Without a primary in the document, the first hostname becomes the primary.
    const doc2 = makeDoc([dep("g2", [host("c.proxy.rulebox.org", "cloud"), host("d.proxy.rulebox.org", "cloud")])]);
    await run(doc2, cf);
    expect(await expectPrimaryInvariant("g2")).toBe("c.proxy.rulebox.org");
  });

  it("never fails the whole import because of one item: that pair is rolled back, the rest is created", async () => {
    const cf = newFakeTwoZones();
    cf.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => (b as { hostname: string }).hostname === "b-site.proxy.rulebox.org" });
    const doc = makeDoc([pairDep("g1", "a"), pairDep("g2", "b")]);
    const res = await run(doc, cf);
    expect(res.status).toBe(200);
    const applied = await json<Apply>(res);
    expect(applied.counts).toEqual({ created: 2, updated: 0, unchanged: 0, skipped: 0, failed: 2 });
    expect(applied.results.filter((r) => r.status === "failed").map((r) => [r.hostname, r.code])).toEqual([["b.proxy.rulebox.org", "cloudflare_error"], ["b-site.proxy.rulebox.org", "cloudflare_error"]]);
    // Nothing of the failed pair is left; the other pair is complete.
    expect((await rows<{ hostname: string }>("SELECT hostname FROM routes ORDER BY hostname")).map((r) => r.hostname)).toEqual(["a-site.proxy.rulebox.org", "a.proxy.rulebox.org"]);
    expect(Object.keys(await kvEntries()).sort()).toEqual(["a-site.proxy.rulebox.org", "a.proxy.rulebox.org"]);
    expect(cf.workersDomains().map((d) => d.hostname).sort()).toEqual(["a-site.proxy.rulebox.org", "a.proxy.rulebox.org"]);
    expect(await rows("SELECT result FROM audit_log WHERE action = 'transfer.import'")).toEqual([{ result: "error" }]);
    // A retry of the same document creates the missing pair once the cause is gone.
    cf.failOn("PUT", DOMAINS_PATH, 200, "ok", { times: 0 });
    const retry = await json<Apply>(await run(doc, newFakeTwoZones()));
    expect(retry.counts).toMatchObject({ created: 2, unchanged: 2 });
  });

  it("an item that a concurrent request grabbed first fails on its own (the UNIQUE index) and is rolled back", async () => {
    const cf = newFakeTwoZones();
    let raced = false;
    const base = cf.deps();
    const deps = {
      ...base,
      cfClient: (e: Parameters<NonNullable<typeof base.cfClient>>[0]) => {
        const inner = base.cfClient!(e);
        const attach = inner.putWorkersDomain.bind(inner);
        inner.putWorkersDomain = async (input) => {
          if (!raced) {
            raced = true;
            await insertRoute({ id: "winner", hostname: "b.proxy.rulebox.org", group: "other" });
          }
          return attach(input);
        };
        return inner;
      },
    };
    const applied = await json<Apply>(await run(makeDoc([dep("g1", [host("a.proxy.rulebox.org", "cloud")]), dep("g2", [host("b.proxy.rulebox.org", "cloud")])]), cf, "", { deps }));
    expect(applied.results.map((r) => [r.hostname, r.status, r.code])).toEqual([["a.proxy.rulebox.org", "created", null], ["b.proxy.rulebox.org", "failed", "hostname_taken"]]);
    expect((await rows<{ id: string }>("SELECT id FROM routes ORDER BY id")).map((r) => r.id)).toContain("winner");
    expect(cf.workersDomains().map((d) => d.hostname)).toEqual(["a.proxy.rulebox.org"]);
  });

  it("audits one summary entry with counts, not one per route, and nothing for a dry run", async () => {
    const cf = newFakeTwoZones();
    const doc = makeDoc([pairDep("g1", "a"), pairDep("g2", "b")]);
    await run(doc, cf, "?dryRun=1");
    expect(await rows("SELECT action FROM audit_log")).toEqual([]);
    await run(doc, cf);
    expect(await rows("SELECT actor, action, subject, result, detail FROM audit_log")).toEqual([
      { actor: "owner", action: "transfer.import", subject: null, result: "ok", detail: "created=4 updated=0 unchanged=0 skipped=0 failed=0 remaining=0 cursor=0" },
    ]);
  });
});

describe("POST /api/import: batching inside the 50-subrequest budget", () => {
  const FIVE = () => makeDoc(["a", "b", "c", "d", "e"].map((n) => pairDep(`g-${n}`, n)));

  /** Run one apply call with every D1, KV and Cloudflare call counted. */
  async function metered(doc: unknown, cf: Fake, query = "") {
    const m = meter(env.DB, env.RELAY_ROUTES);
    cf.calls.length = 0;
    const res = await run(doc, cf, query, { env: { DB: m.db, RELAY_ROUTES: m.kv } });
    expect(res.status).toBe(200);
    return { body: await json<Apply>(res), subrequests: m.total() + cf.calls.length };
  }

  it("the budget is two alias pairs per call", () => {
    expect(IMPORT_UNIT_BUDGET).toBe(40);
  });

  it("processes two pairs per call, reports what remains, and a loop over nextCursor finishes the import", async () => {
    const cf = newFakeTwoZones();
    const doc = FIVE();

    const one = await metered(doc, cf);
    expect(one.body.counts).toMatchObject({ created: 4, failed: 0 });
    expect(one.body.results.map((r) => r.hostname)).toEqual(["a.proxy.rulebox.org", "a-site.proxy.rulebox.org", "b.proxy.rulebox.org", "b-site.proxy.rulebox.org"]);
    expect(one.body.remaining.map((r) => r.hostname)).toEqual(["c.proxy.rulebox.org", "c-site.proxy.rulebox.org", "d.proxy.rulebox.org", "d-site.proxy.rulebox.org", "e.proxy.rulebox.org", "e-site.proxy.rulebox.org"]);
    expect(one.body.nextCursor).toBe(4);
    expect(one.subrequests).toBeLessThanOrEqual(50);

    const two = await metered(doc, cf, `?cursor=${one.body.nextCursor}`);
    expect(two.body.results.map((r) => r.hostname)).toEqual(["c.proxy.rulebox.org", "c-site.proxy.rulebox.org", "d.proxy.rulebox.org", "d-site.proxy.rulebox.org"]);
    expect(two.body.nextCursor).toBe(8);
    expect(two.body.remaining).toHaveLength(2);
    expect(two.subrequests).toBeLessThanOrEqual(50);

    const three = await metered(doc, cf, `?cursor=${two.body.nextCursor}`);
    expect(three.body.results.map((r) => r.hostname)).toEqual(["e.proxy.rulebox.org", "e-site.proxy.rulebox.org"]);
    expect(three.body).toMatchObject({ nextCursor: null, remaining: [] });

    expect(await rows("SELECT id FROM routes")).toHaveLength(10);
    for (const n of ["a", "b", "c", "d", "e"]) expect(await expectPrimaryInvariant(`g-${n}`)).toBe(`${n}.proxy.rulebox.org`);
    // One summary entry per call.
    expect((await rows<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'transfer.import' ORDER BY id")).map((r) => r.detail)).toEqual([
      "created=4 updated=0 unchanged=0 skipped=0 failed=0 remaining=6 cursor=0",
      "created=4 updated=0 unchanged=0 skipped=0 failed=0 remaining=2 cursor=4",
      "created=2 updated=0 unchanged=0 skipped=0 failed=0 remaining=0 cursor=8",
    ]);
  });

  it("calling again from the start skips what exists and continues where it left off", async () => {
    const cf = newFakeTwoZones();
    const doc = FIVE();
    await run(doc, cf);
    const second = await json<Apply>(await run(doc, cf));
    expect(second.counts).toMatchObject({ unchanged: 4, created: 4 });
    expect(second.results.map((r) => r.status)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged", "created", "created", "created", "created"]);
    expect(second.nextCursor).toBe(8);
  });

  it("stays under 50 subrequests when every pair of a call fails and is rolled back", async () => {
    const cf = newFakeTwoZones();
    cf.failOn("PUT", DOMAINS_PATH, 400, "bad request", { when: (b) => /-site\./.test((b as { hostname: string }).hostname) });
    const { body, subrequests } = await metered(FIVE(), cf);
    expect(body.counts).toMatchObject({ created: 0, failed: 4 });
    expect(subrequests).toBeLessThanOrEqual(50);
    expect(await rows("SELECT id FROM routes")).toEqual([]);
    expect(await kvEntries()).toEqual({});
    expect(cf.workersDomains()).toEqual([]);
  });

  it("stays under 50 subrequests for a call with updates, creates and the primary change together", async () => {
    const cf = newFakeTwoZones();
    const pair = await createPair(cookie, cf);
    const doc = makeDoc([
      dep(pair.group, [host(pair.cloud.hostname, "cloud", { target: "https://new-name-1.convex.cloud" }), host(pair.site.hostname, "site", { target: "https://new-name-1.convex.site" }), host("beta.proxy.rulebox.org", "cloud"), host("beta-site.proxy.rulebox.org", "site")], {
        primary: "beta.proxy.rulebox.org",
        projectLabel: "L",
      }),
      pairDep("g2", "c"),
    ]);
    // Two updates and one new pair use the budget; the second new pair waits for the next call.
    const { body, subrequests } = await metered(doc, cf);
    expect(body.counts).toMatchObject({ failed: 0, updated: 2, created: 2 });
    expect(body.remaining.map((r) => r.hostname)).toEqual(["c.proxy.rulebox.org", "c-site.proxy.rulebox.org"]);
    expect(subrequests).toBeLessThanOrEqual(50);
    expect(await expectPrimaryInvariant(pair.group)).toBe("beta.proxy.rulebox.org");
    const rest = await metered(doc, cf, `?cursor=${body.nextCursor}`);
    expect(rest.body.counts).toMatchObject({ failed: 0, created: 2 });
    expect(rest.subrequests).toBeLessThanOrEqual(50);
  });

  it("units that cost nothing (unchanged, conflicts) do not use up the budget", async () => {
    const cf = newFakeTwoZones();
    const pairs = ["a", "b", "c", "d", "e", "f"].map((n) => pairDep(`g-${n}`, n));
    await run(makeDoc(pairs.slice(0, 3)), cf);
    await run(makeDoc(pairs.slice(0, 3)), cf, "?cursor=4");
    const applied = await json<Apply>(await run(makeDoc(pairs), cf));
    // a, b, c exist (no cost), then d and e are created, f remains.
    expect(applied.results.map((r) => r.status)).toEqual([...Array(6).fill("unchanged"), ...Array(4).fill("created")]);
    expect(applied.remaining.map((r) => r.hostname)).toEqual(["f.proxy.rulebox.org", "f-site.proxy.rulebox.org"]);
  });

  it("a cursor past the end processes nothing", async () => {
    const cf = newFakeTwoZones();
    const applied = await json<Apply>(await run(makeDoc([pairDep("g1", "a")]), cf, "?cursor=99"));
    expect(applied).toMatchObject({ results: [], remaining: [], nextCursor: null, counts: { created: 0 } });
    expect(await rows("SELECT id FROM routes")).toEqual([]);
  });
});

void [OTHER];
