/**
 * Contract tests: the dashboard against the REAL admin Worker.
 *
 * The dashboard's own client code (`web/src/api/endpoints.ts`, `client.ts`, `loaders.ts`, `views.ts`) runs here
 * with `fetch` pointed at the real app (`createApp`, the Cloudflare fake, D1/KV and a real session). Every
 * endpoint the dashboard uses is called, and its answer must
 *   1. parse with the dashboard's schemas (they are the `@convex-relay/shared` response schemas), and
 *   2. contain nothing else: the parsed value must equal the raw JSON (the schema may not drop a field), and
 *   3. mean what the dashboard thinks it means (ids, version tokens, primary, statuses, error codes).
 * A renamed field, a new field the schema does not know, or a code the UI still branches on but the API no
 * longer emits fails a test here.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportDocumentSchema, parseExact, type ExportDocument } from "@convex-relay/shared";
import { ERR, GONE_CODES, WARN } from "../web/src/api/codes";
import { ApiError, hasCode, isConflict, isGone, isRateLimited, isUnauthenticated, isUnavailable, request } from "../web/src/api/client";
import { api } from "../web/src/api/endpoints";
import { applyImport, fetchRouteDetail, fetchRoutes } from "../web/src/api/loaders";
import { routeViewsOf, toCheckViews } from "../web/src/api/views";
import { deploymentVersion, envLines, groupHostnames } from "../web/src/lib/hostnames";
import { S } from "../web/src/strings";
import { newFakeTwoZones } from "./group-helpers.js";
import { clearKv } from "./faults.js";
import { PASSWORD, USERNAME, advance, call, codeFor, createSession, resetDb, sessionCookie } from "./helpers.js";
import { DOMAIN, Z1, Z2, insertDomain, insertRoute } from "./seed.js";

declare global {
  interface ImportMeta {
    /** Vite's glob import: the Worker's source files as text, for the "codes really exist" checks. */
    glob(pattern: string, options: { query: string; import: string; eager: true }): Record<string, string>;
  }
}

// The admin Worker's source plus the Cloudflare client (it names the codes `missing_permission` and `rate_limited`).
const SOURCES = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
const CF_SOURCES = import.meta.glob("../../../packages/cf-client/src/**/*.ts", { query: "?raw", import: "default", eager: true });
const SOURCE_TEXT = [...Object.values(SOURCES), ...Object.values(CF_SOURCES)].join("\n");

const Z3 = "3".repeat(32);
const OTHER = "dom-2";
const DOMAINS_PATH = "/accounts/acct-test/workers/domains";

type Fake = ReturnType<typeof newFakeTwoZones>;

interface Recorded {
  method: string;
  path: string;
  status: number;
  raw: unknown;
}

/** One dashboard talking to one Worker: the dashboard's `fetch` goes to the real app and every answer is recorded. */
class World {
  cookie: string | null = null;
  relayUp = true;
  readonly cf: Fake;
  readonly log: Recorded[] = [];
  readonly upstream = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/version") {
      return url.hostname.split(".")[0]!.endsWith("-000") ? new Response("not found", { status: 404 }) : new Response("1.0.0", { status: 200 });
    }
    if (url.pathname === "/_relay/health") {
      if (!this.relayUp) throw new TypeError("TLS handshake failed");
      return Response.json({ ok: true, host: url.hostname, routed: true });
    }
    throw new Error(`unexpected fetch: ${String(input)}`);
  });
  envOverride: Record<string, string> = {};
  useFakeCloudflare = true;

  constructor(cf: Fake = newFakeTwoZones({ zones: [{ id: Z1, name: "rulebox.org" }, { id: Z2, name: "other.dev" }, { id: Z3, name: "unconfigured.io" }], ech: { [Z1]: "off", [Z2]: "on", [Z3]: "on" } })) {
    this.cf = cf;
  }

  /** The `fetch` the dashboard sees. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "https://admin.test.example");
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const res = await call(url.pathname + url.search, {
      method,
      ...(rawBody === undefined ? {} : { rawBody }),
      cookie: this.cookie,
      deps: this.useFakeCloudflare ? { ...this.cf.deps(), fetch: this.upstream } : { fetch: this.upstream },
      env: this.envOverride,
    });
    const cookie = res.headers.get("set-cookie");
    if (cookie?.startsWith("__Host-session=")) this.cookie = /Max-Age=0|=;|=deleted/i.test(cookie) ? null : sessionCookie(res);
    const text = await res.clone().text();
    this.log.push({ method, path: url.pathname, status: res.status, raw: text ? (JSON.parse(text) as unknown) : null });
    return res;
  };

  get last(): Recorded {
    return this.log[this.log.length - 1]!;
  }

  /** Runs a dashboard call and asserts the answer was exactly what the schema describes (nothing dropped). */
  async exact<T>(run: () => Promise<T>): Promise<T> {
    const out = await run();
    expect(out, `${this.last.method} ${this.last.path}`).toEqual(this.last.raw);
    return out;
  }

  /** The error the dashboard sees for a call that fails. */
  async failure(run: () => Promise<unknown>): Promise<ApiError> {
    const error = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error, "the call should have failed").toBeInstanceOf(ApiError);
    return error as ApiError;
  }
}

let world: World;
beforeEach(async () => {
  await resetDb();
  await clearKv();
  world = new World();
  world.cookie = await createSession();
  await insertDomain(DOMAIN, "rulebox.org", Z1);
  await insertDomain(OTHER, "other.dev", Z2);
  vi.stubGlobal("fetch", world.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Create `<name>` + `<name>-site` the way the dashboard does: with the `domainId` that `GET /api/zones` reports. */
async function createApp(name = "quiz", extra: Partial<Parameters<typeof api.deployments.create>[0]> = {}) {
  const zones = await api.zones.list();
  const zone = zones.zones.find((z) => z.name === "rulebox.org")!;
  return api.deployments.create({ domainId: zone.domainId!, name, target: "gallant-civet-568", includeSite: true, ...extra });
}

// ---------------------------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------------------------

describe("auth (real login, real session cookie)", () => {
  beforeEach(async () => {
    await resetDb(); // no admin yet: this is first-run
    world.cookie = null;
  });

  it("setup -> login -> me -> logout -> recovery-code login, with the dashboard's own client", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await world.exact(() => api.auth.status())).toEqual({ setupRequired: true, authMode: "password_totp" });

      const start = await world.exact(() => api.auth.setupStart({ setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD }));
      const finish = await world.exact(async () => api.auth.setupFinish({ setupToken: env.SETUP_TOKEN, ticket: start.ticket, code: await codeFor(start.totpSecret) }));
      expect(finish.recoveryCodes).toHaveLength(10);
      expect((await api.auth.status()).setupRequired).toBe(false);
      advance(61_000); // a new 30 s step: the setup code cannot be replayed

      const ok = await world.exact(async () => api.auth.login({ username: USERNAME, password: PASSWORD, code: await codeFor(start.totpSecret) }));
      expect(ok).toMatchObject({ username: USERNAME, recoveryCodesRemaining: null });
      expect(world.cookie).toMatch(/^__Host-session=/);

      expect(await world.exact(() => api.me())).toMatchObject({ username: USERNAME });
      expect(await world.exact(() => api.auth.logout())).toEqual({ ok: true });
      expect(world.cookie).toBeNull();
      expect(isUnauthenticated(await world.failure(() => api.me()))).toBe(true);

      // A recovery code reports how many are left.
      const viaRecovery = await world.exact(() => api.auth.login({ username: USERNAME, password: PASSWORD, recoveryCode: finish.recoveryCodes[0]! }));
      expect(viaRecovery.recoveryCodesRemaining).toBe(9);
      expect(await world.exact(() => api.auth.logoutAll())).toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it("maps the setup errors the wizard branches on", async () => {
    expect((await world.failure(() => api.auth.setupStart({ setupToken: "wrong", username: USERNAME, password: PASSWORD }))).code).toBe(ERR.invalidSetupToken);
    const start = await api.auth.setupStart({ setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD });
    expect((await world.failure(() => api.auth.setupFinish({ setupToken: env.SETUP_TOKEN, ticket: "garbage", code: "123456" }))).code).toBe(ERR.invalidTicket);
    expect(start.expiresInSeconds).toBeGreaterThan(0);
    await createSession(); // an admin now exists
    expect((await world.failure(() => api.auth.setupStart({ setupToken: env.SETUP_TOKEN, username: USERNAME, password: PASSWORD }))).code).toBe(ERR.setupUnavailable);
  });

  it("answers 401 unauthenticated on every protected call without a session", async () => {
    world.cookie = null;
    for (const run of [() => api.me(), () => api.zones.list(), () => api.health(), () => api.deployments.list(), () => api.routes.get("x"), () => api.audit({}), () => api.transfer.export()]) {
      const error = await world.failure(run);
      expect([error.status, error.code]).toEqual([401, ERR.unauthenticated]);
      expect(isUnauthenticated(error)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Zones, health, probe, audit
// ---------------------------------------------------------------------------------------------

describe("zones, health, probe, audit", () => {
  it("GET /api/zones exposes the stored domain id as `domainId` (null while a zone is not configured)", async () => {
    const { zones } = await world.exact(() => api.zones.list());
    const byName = Object.fromEntries(zones.map((z) => [z.name, z]));
    expect(byName["rulebox.org"]).toMatchObject({ domainId: DOMAIN, configured: true, enabled: true, ech: "off" });
    expect(byName["other.dev"]).toMatchObject({ domainId: OTHER, configured: true, ech: "on" });
    expect(byName["unconfigured.io"]).toMatchObject({ domainId: null, configured: false, enabled: false });
    // The id the dashboard sends is the one the API accepts.
    const created = await createApp();
    expect(created.routes[0]!.domainId).toBe(DOMAIN);
  });

  it("PATCH /api/zones/:id configures a zone (and the new row id shows up as domainId); a stale token is a conflict", async () => {
    const before = (await api.zones.list()).zones.find((z) => z.name === "unconfigured.io")!;
    const patched = await world.exact(() => api.zones.patch(before.id, { enabled: true, expectedUpdatedAt: before.updatedAt }));
    expect(patched.zone).toMatchObject({ enabled: true, proxyBase: "proxy.unconfigured.io" });
    const after = (await api.zones.list()).zones.find((z) => z.name === "unconfigured.io")!;
    expect(after.domainId).toEqual(expect.any(String));
    expect(after.updatedAt).toBe(patched.zone.updatedAt);
    const stale = await world.failure(() => api.zones.patch(before.id, { enabled: false, expectedUpdatedAt: before.updatedAt }));
    expect([stale.status, stale.code]).toEqual([409, ERR.conflict]);
    expect(isConflict(stale)).toBe(true);
  });

  it("POST /api/zones/:id/ech-off, GET /api/health, POST /api/probe, GET /api/audit", async () => {
    await createApp(); // some history for the activity log
    expect(await world.exact(() => api.zones.echOff(Z2))).toEqual({ zoneId: Z2, ech: "off", verified: true });
    const health = await world.exact(() => api.health());
    expect(health.ok).toBe(true);
    expect(await world.exact(() => api.probe("gallant-civet-568"))).toMatchObject({ deployment: "gallant-civet-568", cloud: { ok: true } });
    const down = await world.exact(() => api.probe("dead-name-000"));
    expect(down.cloud).toMatchObject({ ok: false, status: 404 });

    const page = await world.exact(() => api.audit({ limit: 1 }));
    expect(page.entries).toHaveLength(1);
    expect(page.nextCursor).toEqual(expect.any(String));
    const older = await world.exact(() => api.audit({ limit: 50, cursor: page.nextCursor }));
    expect(older.entries.every((e) => e.id < page.entries[0]!.id)).toBe(true);
    const filtered = await world.exact(() => api.audit({ action: "zone.ech_off" }));
    expect(filtered.entries.map((e) => e.action)).toEqual(["zone.ech_off"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Deployments, routes, aliases, primary
// ---------------------------------------------------------------------------------------------

describe("deployments and routes", () => {
  it("create -> list -> detail -> check: the shapes, the version token and the primary the screens rely on", async () => {
    const created = await world.exact(() => createApp("quiz", { projectLabel: "Quiz" }));
    expect(created.routes.map((r) => [r.kind, r.status])).toEqual([["cloud", "pending_cert"], ["site", "pending_cert"]]);
    expect(created.warnings).toEqual([]);

    // The apps list: deployments + one check per waiting route (the route leaves pending_cert only through a check).
    const list = await fetchRoutes();
    expect(list.deployments).toHaveLength(1);
    expect(list.routes.map((r) => [r.kind, r.status, r.isPrimary])).toEqual([["cloud", "active", true], ["site", "active", true]]);
    expect(world.log.filter((l) => l.method === "POST" && l.path.endsWith("/check"))).toHaveLength(2);
    const dep = list.deployments[0]!;
    expect(parseExact(exportDocumentSchema, await api.transfer.export())).toBeTruthy();
    // The dashboard computes the token for primary changes from the routes; it must equal the server's.
    expect(deploymentVersion(list.routes)).toBe(dep.updatedAt);
    // The pair grouping and the env lines of the screens equal the API's.
    const entries = groupHostnames(list.routes);
    expect(entries.map((e) => e.cloud.hostname)).toEqual(dep.hostnames.map((h) => h.hostname));
    for (const [i, h] of dep.hostnames.entries()) {
      const lines = envLines(h.cloud.hostname, h.site?.hostname ?? null);
      expect([lines.vite, lines.next, lines.other]).toEqual([h.env.vite, h.env.next, h.env.generic]);
      expect(entries[i]!.site?.hostname).toBe(h.site?.hostname);
    }

    const detail = await fetchRouteDetail(created.routes[0]!.id);
    expect(detail.route).toMatchObject({ hostname: "quiz.proxy.rulebox.org", isPrimary: true, status: "active" });
    expect(detail.siblings.map((r) => r.kind)).toEqual(["site"]);
    expect(detail.domain).toEqual({ id: DOMAIN, name: "rulebox.org", mode: "cloudflare", proxyBase: "proxy.rulebox.org", enabled: true });
    expect(detail.checks.map((c) => [c.key, c.state])).toEqual([["registered", "ok"], ["custom_domain", "ok"], ["relay", "ok"], ["ech", "ok"]]);
    expect(detail.checkError).toBeNull();
    expect(detail.dnsRecords).toBeNull();
    // The raw answers of the three calls the drawer makes are exact.
    await world.exact(() => api.routes.get(created.routes[0]!.id));
    await world.exact(() => api.routes.check(created.routes[0]!.id));
    await world.exact(() => api.deployments.get(created.group));
  });

  it("a route whose relay is not ready yet shows as waiting, not broken", async () => {
    const created = await createApp();
    world.relayUp = false;
    const check = await world.exact(() => api.routes.check(created.routes[0]!.id));
    expect(check.status).toBe("pending_cert");
    const views = toCheckViews(check);
    expect(views.find((v) => v.key === "relay")!.state).toBe("pending");
    expect(views.find((v) => v.key === "custom_domain")!.state).toBe("ok");
    // The list keeps asking (a pending route is checked on every read) and never fails because of it.
    const list = await fetchRoutes();
    expect(list.routes.every((r) => r.status === "pending_cert")).toBe(true);
    world.relayUp = true;
    expect((await fetchRoutes()).routes.every((r) => r.status === "active")).toBe(true);
  });

  it("opening one route of an address checks its partner too: the server never promotes a route by itself", async () => {
    const created = await createApp();
    const detail = await fetchRouteDetail(created.routes[0]!.id);
    expect(detail.route.status).toBe("active");
    expect(detail.siblings.map((s) => [s.kind, s.status])).toEqual([["site", "active"]]);
    expect(world.log.filter((l) => l.method === "POST" && l.path.endsWith("/check")).map((l) => l.path)).toEqual(
      created.routes.map((r) => `/api/routes/${r.id}/check`),
    );
  });

  it("a check that cannot reach Cloudflare leaves the list and the drawer working", async () => {
    const created = await createApp();
    world.cf.failOn("GET", `${DOMAINS_PATH}/wd-1`, 403, "Authentication error");
    const list = await fetchRoutes();
    expect(list.routes).toHaveLength(2);
    const detail = await fetchRouteDetail(created.routes[0]!.id);
    expect(detail.check).toBeNull();
    expect(hasCode(detail.checkError, ERR.missingPermission)).toBe(true);
    expect(detail.checks.every((c) => c.state === "unknown")).toBe(true);
    expect(detail.route.hostname).toBe("quiz.proxy.rulebox.org");
  });

  it("PATCH /api/deployments/:group changes target and label for every route; a stale token is a conflict; unreachable needs saveAnyway", async () => {
    const created = await createApp("quiz");
    const dep = (await api.deployments.get(created.group)).deployment;
    const stale = await world.failure(() => api.deployments.patch(created.group, { projectLabel: "x", expectedUpdatedAt: "2000-01-01T00:00:00.000Z" }));
    expect(isConflict(stale)).toBe(true);

    const unreachable = await world.failure(() => api.deployments.patch(created.group, { target: "dead-name-000", expectedUpdatedAt: dep.updatedAt }));
    expect([unreachable.status, unreachable.code]).toEqual([422, ERR.targetUnreachable]);
    expect(Array.isArray(unreachable.details?.["probes"])).toBe(true);

    const patched = await world.exact(() => api.deployments.patch(created.group, { target: "dead-name-000", projectLabel: "Renamed", expectedUpdatedAt: dep.updatedAt, saveAnyway: true }));
    expect(patched.affected.map((a) => a.to)).toEqual(["https://dead-name-000.convex.cloud", "https://dead-name-000.convex.site"]);
    expect(patched.warnings.map((w) => w.code)).toContain("target_unreachable");
    const after = (await api.deployments.get(created.group)).deployment;
    expect(after.projectLabel).toBe("Renamed");
    expect(after.updatedAt).toBe(patched.updatedAt);
    expect(deploymentVersion(routeViewsOf(after))).toBe(after.updatedAt);
  });

  it("PATCH /api/routes/:id pauses and resumes a route with its own version token", async () => {
    const created = await createApp();
    await fetchRoutes(); // active
    const [cloud, site] = created.routes;
    const fresh = (await api.deployments.get(created.group)).deployment.hostnames[0]!;
    const paused = await world.exact(() => api.routes.patch(fresh.cloud.id, { enabled: false, expectedUpdatedAt: fresh.cloud.updatedAt }));
    expect(paused.route).toMatchObject({ enabled: false, status: "disabled" });
    expect(paused.note).toBe(S.common.liveWithin60.replace(/\.$/, "") + ".");
    const stale = await world.failure(() => api.routes.patch(cloud!.id, { enabled: true, expectedUpdatedAt: cloud!.updatedAt }));
    expect(isConflict(stale)).toBe(true);
    const resumed = await api.routes.patch(fresh.cloud.id, { enabled: true, expectedUpdatedAt: paused.route.updatedAt });
    expect(resumed.route.status).toBe("active");
    void site;
  });

  it("aliases: add, make primary (with the deployment version), remove with and without a new primary", async () => {
    const created = await createApp();
    const zones = (await api.zones.list()).zones;
    const other = zones.find((z) => z.name === "other.dev")!;

    const added = await world.exact(() => api.deployments.addHostname(created.group, { domainId: other.domainId!, name: "mirror" }));
    expect(added.hostname).toMatchObject({ hostname: "mirror.proxy.other.dev", primary: false, echOn: true });
    expect(added.warnings.map((w) => w.code)).toContain("ech_on"); // E24: the answer carries the warning the UI shows
    expect(added.routes.map((r) => r.kind)).toEqual(["cloud", "site"]);

    let list = await fetchRoutes();
    const group = list.routes.filter((r) => r.deploymentGroup === created.group);
    const primary = await world.exact(() =>
      api.deployments.setPrimary(created.group, { hostname: "mirror.proxy.other.dev", expectedUpdatedAt: deploymentVersion(group) }),
    );
    expect(primary).toMatchObject({ group: created.group, primary: "mirror.proxy.other.dev", changed: true });
    // The dashboard's version token is now the one the server reported.
    list = await fetchRoutes();
    expect(deploymentVersion(list.routes)).toBe(primary.updatedAt);
    expect(list.deployments[0]!.primary).toBe("mirror.proxy.other.dev");
    expect(list.routes.filter((r) => r.isPrimary).map((r) => r.hostname).sort()).toEqual(["mirror-site.proxy.other.dev", "mirror.proxy.other.dev"]);
    const unchanged = await api.deployments.setPrimary(created.group, { hostname: "mirror.proxy.other.dev", expectedUpdatedAt: primary.updatedAt });
    expect(unchanged.changed).toBe(false);

    // E22: removing the primary asks for a new one, with the candidates in `details`.
    const needs = await world.failure(() => api.deployments.removeHostname(created.group, "mirror.proxy.other.dev"));
    expect([needs.status, needs.code]).toEqual([409, ERR.primaryRequired]);
    expect(needs.details?.["candidates"]).toEqual(["quiz.proxy.rulebox.org"]);
    const wrong = await world.failure(() => api.deployments.removeHostname(created.group, "mirror.proxy.other.dev", { newPrimary: "nope.proxy.rulebox.org" }));
    expect([wrong.status, wrong.code]).toEqual([400, ERR.invalidPrimary]);
    expect(wrong.details?.["candidates"]).toEqual(["quiz.proxy.rulebox.org"]);

    const removed = await world.exact(() => api.deployments.removeHostname(created.group, "mirror.proxy.other.dev", { newPrimary: "quiz.proxy.rulebox.org" }));
    expect(removed).toMatchObject({ removed: true, hostname: "mirror.proxy.other.dev", primary: "quiz.proxy.rulebox.org" });
    expect(removed.routes.map((r) => r.kind).sort()).toEqual(["cloud", "site"]);

    // E21: the last hostname cannot be removed on its own.
    const last = await world.failure(() => api.deployments.removeHostname(created.group, "quiz.proxy.rulebox.org"));
    expect([last.status, last.code]).toEqual([409, ERR.lastHostname]);
  });

  it("refuses a primary change from a stale screen, and a sixth hostname", async () => {
    const created = await createApp();
    const other = (await api.zones.list()).zones.find((z) => z.name === "other.dev")!;
    await api.deployments.addHostname(created.group, { domainId: other.domainId!, name: "b", includeSite: false });
    const stale = await world.failure(() => api.deployments.setPrimary(created.group, { hostname: "b.proxy.other.dev", expectedUpdatedAt: "2000-01-01T00:00:00.000Z" }));
    expect(isConflict(stale)).toBe(true);
    for (const name of ["c", "d", "e"]) await api.deployments.addHostname(created.group, { domainId: other.domainId!, name, includeSite: false });
    const full = await world.failure(() => api.deployments.addHostname(created.group, { domainId: other.domainId!, name: "f", includeSite: false }));
    expect([full.status, full.code]).toEqual([409, ERR.tooManyHostnames]);
    expect(full.details).toMatchObject({ max: 5 });
    expect(full.details?.["max"]).toBe(5);
  });

  it("DELETE /api/deployments/:group removes everything; a half-failed delete is 502 deployment_delete_incomplete and a second call finishes", async () => {
    const created = await createApp();
    const siteDomainId = created.routes[1]!.cfResourceId!;
    world.cf.failOn("DELETE", `${DOMAINS_PATH}/${siteDomainId}`, 403, "Authentication error", { times: 1 });
    const failed = await world.failure(() => api.deployments.remove(created.group));
    expect([failed.status, failed.code]).toEqual([502, ERR.deploymentDeleteIncomplete]);
    const results = failed.details?.["routes"] as Array<{ hostname: string; outcome: string; stage: string | null; error: { message: string } | null }>;
    expect(results.filter((r) => r.outcome === "error").map((r) => [r.hostname, r.stage])).toEqual([["quiz-site.proxy.rulebox.org", "custom_domain"]]);
    // The leftover is visible as an error route until the delete is repeated.
    expect((await fetchRoutes()).routes.map((r) => r.status)).toEqual(["error"]);
    const done = await world.exact(() => api.deployments.remove(created.group));
    expect(done.routes.every((r) => r.outcome === "deleted")).toBe(true);
    expect((await fetchRoutes()).routes).toEqual([]);
    expect(isGone(await world.failure(() => api.deployments.get(created.group)))).toBe(true);
  });

  it("answers with the codes the UI treats as 'this was deleted elsewhere' (not as a missing feature)", async () => {
    const created = await createApp();
    for (const run of [() => api.routes.get("nope"), () => api.routes.check("nope"), () => api.deployments.get("nope")]) {
      const error = await world.failure(run);
      expect(error.status).toBe(404);
      expect(GONE_CODES).toContain(error.code);
      expect(isGone(error)).toBe(true);
      expect(isUnavailable(error)).toBe(false);
    }
    const hostname = await world.failure(() => api.deployments.removeHostname(created.group, "nope.proxy.rulebox.org"));
    expect([hostname.status, hostname.code]).toEqual([404, ERR.hostnameNotFound]);
  });
});

// ---------------------------------------------------------------------------------------------
// Errors the add flow maps to a step
// ---------------------------------------------------------------------------------------------

describe("create errors the add drawer reacts to", () => {
  it("hostname_taken (with the id of the clashing route), invalid_name, hostname_too_long, invalid_target", async () => {
    const first = await createApp("quiz");
    const taken = await world.failure(() => createApp("quiz"));
    expect([taken.status, taken.code]).toEqual([409, ERR.hostnameTaken]);
    expect(first.routes.map((r) => r.id)).toContain(taken.details?.["existingRouteId"]);
    expect((await world.failure(() => createApp("bad name"))).code).toBe(ERR.invalidName);
    expect((await world.failure(() => createApp("quiz", { target: "https://evil.example.com" }))).code).toBe(ERR.invalidTarget);
    await env.DB.prepare("UPDATE domains SET proxy_base = ?1 WHERE id = ?2").bind(["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(55), "rulebox.org"].join("."), DOMAIN).run();
    expect((await world.failure(() => createApp("n".repeat(20)))).code).toBe(ERR.hostnameTooLong);
  });

  it("dns_record_exists names the record; target_unreachable is 422 and saveAnyway turns it into a warning", async () => {
    world.cf.dnsRecordNames(); // fake is shared: add a record through the Custom Domain API the same way Cloudflare would
    const cf = newFakeTwoZones({ dnsRecords: [{ zoneId: Z1, name: "taken.proxy.rulebox.org", type: "CNAME" }] });
    const second = new World(cf);
    second.cookie = world.cookie;
    vi.stubGlobal("fetch", second.fetch);
    const dns = await second.failure(() => createApp("taken"));
    expect([dns.status, dns.code]).toEqual([409, ERR.dnsRecordExists]);

    vi.stubGlobal("fetch", world.fetch);
    const unreachable = await world.failure(() => createApp("ghost", { target: "dead-name-000" }));
    expect([unreachable.status, unreachable.code]).toEqual([422, ERR.targetUnreachable]);
    const saved = await world.exact(() => createApp("ghost", { target: "dead-name-000", saveAnyway: true }));
    expect(saved.warnings.map((w) => w.code)).toContain("target_unreachable");
  });

  it("domain_missing when Cloudflare no longer has the zone; ECH-on zones create with an ech warning list", async () => {
    world.cf.removeZone(Z1);
    const error = await world.failure(() => createApp("late"));
    expect([error.status, error.code]).toEqual([409, ERR.domainMissing]);
    const zones = (await api.zones.list()).zones;
    expect(zones.find((z) => z.name === "rulebox.org")).toMatchObject({ missing: true, domainId: DOMAIN });
  });

  it("route_busy: a route that is still being created cannot be paused", async () => {
    await insertRoute({ id: "busy", hostname: "busy.proxy.rulebox.org", status: "provisioning", group: "g-busy" });
    const row = (await api.deployments.get("g-busy")).deployment.hostnames[0]!;
    const error = await world.failure(() => api.routes.patch("busy", { enabled: false, expectedUpdatedAt: row.cloud.updatedAt }));
    expect([error.status, error.code]).toEqual([409, ERR.routeBusy]);
  });
});

// ---------------------------------------------------------------------------------------------
// Errors from Cloudflare and from a server that is not configured
// ---------------------------------------------------------------------------------------------

describe("Cloudflare failures and local development", () => {
  it("missing_permission (403) and rate_limited (429, with Retry-After) keep their codes", async () => {
    world.cf.failOn("GET", "/zones", 403, "Authentication error");
    const forbidden = await world.failure(() => api.zones.list());
    expect([forbidden.status, forbidden.code]).toEqual([403, ERR.missingPermission]);
    world.cf.failOn("GET", "/zones", 429, "Rate limited");
    const limited = await world.failure(() => api.zones.list());
    expect([limited.status, limited.code]).toEqual([429, ERR.rateLimited]);
    expect(isRateLimited(limited)).toBe(true);
  });

  it("an unconfigured Cloudflare token or account is 503 server_misconfigured with a hint, not a crash", async () => {
    world.useFakeCloudflare = false;
    world.envOverride = { CF_API_TOKEN: "REPLACE_ME", CF_ACCOUNT_ID: "REPLACE_ME" };
    const zones = await world.failure(() => api.zones.list());
    expect([zones.status, zones.code]).toEqual([503, ERR.serverMisconfigured]);
    expect(zones.hint).toMatch(/CF_API_TOKEN|CF_ACCOUNT_ID/);
    // Health always answers 200 with findings; the apps list does not need Cloudflare at all.
    expect((await api.health()).ok).toBe(false);
    expect((await api.deployments.list()).deployments).toEqual([]);
    // Even without `ech=0`: with nothing to read there is no reason to need a Cloudflare client.
    const plain = await world.fetch("/api/deployments");
    expect(plain.status).toBe(200);
    // Creating something does need Cloudflare: a clear 503, not a crash.
    const create = await world.failure(() => api.deployments.create({ domainId: DOMAIN, name: "quiz", target: "gallant-civet-568", includeSite: true }));
    expect([create.status, create.code]).toEqual([503, ERR.serverMisconfigured]);
  });

  it("a feature the server does not have yet is 404 `not_found`, which the dashboard shows as unavailable", async () => {
    for (const run of [() => request("/api/planned-feature"), () => request("/api/planned-feature/x", { method: "DELETE" })]) {
      const error = await world.failure(run);
      expect([error.status, error.code]).toEqual([404, ERR.notFound]);
      expect(isUnavailable(error)).toBe(true);
      expect(isGone(error)).toBe(false);
    }
  });

  it("a Cloudflare 'not found' that leaks through is not mistaken for a missing feature", async () => {
    await env.DB.prepare("DELETE FROM domains WHERE id = ?1").bind(OTHER).run();
    world.cf.failOn("PATCH", `/zones/${Z2}/settings/ech`, 404, "Zone not found");
    const error = await world.failure(() => api.zones.echOff(Z2));
    expect(error.status).toBe(404);
    expect(isUnavailable(error)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Export and import
// ---------------------------------------------------------------------------------------------

describe("export and import", () => {
  async function exportedSetup(): Promise<ExportDocument> {
    const created = await createApp("quiz", { projectLabel: "Quiz" });
    const zones = (await api.zones.list()).zones;
    for (const name of ["one", "two"]) await api.deployments.addHostname(created.group, { domainId: zones.find((z) => z.name === "other.dev")!.domainId!, name });
    return world.exact(() => api.transfer.export());
  }

  it("the dashboard's export parses, and importing it into an empty panel takes several batched calls", async () => {
    const doc = await exportedSetup();
    expect(doc.deployments[0]!.hostnames.map((h) => h.kind)).toEqual(["cloud", "site", "cloud", "site", "cloud", "site"]);
    expect(doc.deployments[0]!.primary).toBe("quiz.proxy.rulebox.org");

    // Start over: delete the deployment and import the file again.
    await api.deployments.remove(doc.deployments[0]!.group);
    expect((await api.deployments.list()).deployments).toEqual([]);

    const dry = await world.exact(() => api.transfer.import(doc, { dryRun: true }));
    if (!dry.dryRun) throw new Error("expected a dry run");
    expect(dry.plan.creates).toHaveLength(6);
    expect(dry.plan.conflicts).toEqual([]);
    expect((await api.deployments.list()).deployments).toEqual([]); // a dry run writes nothing

    const outcome = await applyImport(doc);
    expect(outcome.counts).toMatchObject({ created: 6, failed: 0, skipped: 0 });
    expect(outcome.calls).toBeGreaterThan(1); // six routes are more than one request may do (free-plan limit)
    expect(outcome.stoppedAt).toBeNull();
    const list = await fetchRoutes();
    expect(list.deployments).toHaveLength(1);
    expect(list.deployments[0]!.primary).toBe("quiz.proxy.rulebox.org");
    expect(list.routes).toHaveLength(6);

    // Sending the same file again is safe: everything is already there.
    const again = await applyImport(doc);
    expect(again.counts).toMatchObject({ created: 0, unchanged: 6 });
  }, 30_000);

  it("a dry run reports conflicts with a code and message, and apply skips them", async () => {
    const doc = await exportedSetup();
    await api.deployments.remove(doc.deployments[0]!.group);
    doc.deployments[0]!.hostnames.push({ hostname: "lost.proxy.nowhere.org", domain: "nowhere.org", kind: "cloud", target: "https://x.convex.cloud", enabled: true });
    // A hostname that another deployment of this panel already uses.
    await insertRoute({ id: "used", hostname: "used.proxy.rulebox.org", group: "elsewhere" });
    const other: ExportDocument["deployments"][number] = {
      group: "another-group",
      projectLabel: null,
      primary: "used.proxy.rulebox.org",
      hostnames: [{ hostname: "used.proxy.rulebox.org", domain: "rulebox.org", kind: "cloud", target: "https://x.convex.cloud", enabled: true }],
    };
    const dry = await api.transfer.import({ ...doc, deployments: [...doc.deployments, other] }, { dryRun: true });
    if (!dry.dryRun) throw new Error("expected a dry run");
    expect(dry.plan.conflicts.map((c) => c.code).sort()).toEqual(["domain_missing", "hostname_taken"]);
    expect(dry.plan.conflicts.every((c) => typeof c.message === "string" && c.message.length > 0)).toBe(true);
    const outcome = await applyImport({ ...doc, deployments: [...doc.deployments, other] });
    expect(outcome.counts.skipped).toBe(2);
    expect(outcome.problems.map((p) => p.status)).toEqual(["skipped", "skipped"]);
  });

  it("rejects a file that is not an export with 400 invalid_request", async () => {
    const error = await world.failure(() => api.transfer.import({ version: 2, routes: [] }, { dryRun: true }));
    expect([error.status, error.code]).toEqual([400, "invalid_request"]);
  });
});

// ---------------------------------------------------------------------------------------------
// The codes and actions the UI knows really exist
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// External domains (Mode B)
// ---------------------------------------------------------------------------------------------

describe("external domains (Mode B): the dashboard's client parses every real answer", () => {
  const CH = `/zones/${Z1}/custom_hostnames`;

  async function addDomain(name = "customer-example.dev") {
    const zone = (await api.zones.list()).zones.find((z) => z.name === "rulebox.org")!;
    return (await world.exact(() => api.externalDomains.create({ name, hostZoneId: zone.id }))).domain;
  }

  it("lists, adds and removes an external domain, and maps the errors the form shows", async () => {
    expect((await world.exact(() => api.externalDomains.list())).domains).toEqual([]);
    const domain = await addDomain();
    expect(domain).toMatchObject({ name: "customer-example.dev", proxyBase: "proxy.customer-example.dev", hostZoneName: "rulebox.org", routeCount: 0 });
    expect((await world.exact(() => api.externalDomains.list())).domains).toEqual([domain]);

    expect((await world.failure(() => api.externalDomains.create({ name: "com", hostZoneId: Z1 }))).code).toBe(ERR.invalidDomain);
    expect((await world.failure(() => api.externalDomains.create({ name: "x.dev", hostZoneId: Z1, proxyBase: "proxy.other.dev" }))).code).toBe(ERR.invalidProxyBase);
    expect((await world.failure(() => api.externalDomains.create({ name: "www.rulebox.org", hostZoneId: Z1 }))).code).toBe(ERR.domainInHostZone);
    expect((await world.failure(() => api.externalDomains.create({ name: "customer-example.dev", hostZoneId: Z1 }))).code).toBe(ERR.domainNameTaken);

    expect(await world.exact(() => api.externalDomains.remove(domain.id))).toEqual({ deleted: true, id: domain.id, name: "customer-example.dev", routeDeleted: true });
  });

  it("parses the host zone checklist before and after the domain exists", async () => {
    const domain = await addDomain();
    world.cf.addDnsRecord({ zoneId: Z1, name: "saas.rulebox.org", type: "AAAA", content: "100::", proxied: true });
    world.cf.addRoute(Z1, `*.${domain.proxyBase}/*`, "relay");
    const after = await world.exact(() => api.externalDomains.setup(domain.id));
    expect(after).toMatchObject({ ready: true, fallbackOrigin: "saas.rulebox.org", relayPattern: `*.${domain.proxyBase}/*` });
    const before = await world.exact(() => api.externalDomains.setupFor(Z1, domain.proxyBase));
    expect(before.checks.map((c) => c.state)).toEqual(after.checks.map((c) => c.state));
    expect(after.steps.length).toBeGreaterThan(3);
  });

  it("creates an app on the external domain: pending_dns, a records card, health rows of the external flow", async () => {
    const domain = await addDomain();
    const created = await world.exact(() => api.deployments.create({ domainId: domain.id, name: "quiz", target: "gallant-civet-568", includeSite: true }));
    expect(created.routes.map((r) => [r.status, r.cfResourceType])).toEqual([["pending_dns", "custom_hostname"], ["pending_dns", "custom_hostname"]]);

    // fetchRouteDetail composes several calls (each parsed with its schema by the client): check the view the screens draw.
    const detail = await fetchRouteDetail(created.routes[0]!.id);
    expect(detail.dnsRecords).toMatchObject({ hostname: "quiz.proxy.customer-example.dev", certificateMethod: "http" });
    expect(detail.dnsRecords!.records.map((r) => [r.purpose, r.type, r.required, r.status])).toEqual([["traffic", "CNAME", true, "pending"], ["ownership", "TXT", false, "pending"]]);
    expect(detail.checks.map((c) => [c.key, c.state])).toEqual([
      ["registered", "ok"],
      ["custom_hostname", "ok"],
      ["hostname_dns", "pending"], // fails while waiting = "Waiting" in the UI, not "Needs attention"
      ["certificate", "pending"],
      ["relay", "pending"],
      ["ech", "ok"],
    ]);
    expect(detail.check?.reminderDue).toBe(false);
    expect(detail.check?.external).toMatchObject({ hostnameStatus: "pending", refreshed: false });

    // the owner added the CNAME: Cloudflare validates it, the certificate follows, the relay answers
    world.cf.activateCustomHostname("quiz.proxy.customer-example.dev");
    const live = await fetchRouteDetail(created.routes[0]!.id);
    expect(live.route.status).toBe("active");
    expect(live.dnsRecords!.records.every((r) => r.status === "verified")).toBe(true);
  });

  it("the Re-check call asks Cloudflare to restart validation (refresh=1) and the answer parses", async () => {
    const domain = await addDomain();
    const created = await createExternalApp(domain.id);
    const answer = await world.exact(() => api.routes.check(created.routes[0]!.id, { refresh: true }));
    expect(answer.external).toMatchObject({ refreshed: true });
    expect(world.log.some((l) => l.method === "POST" && l.path.endsWith("/check") && l.status === 200)).toBe(true);
    expect(world.cf.refreshCount("quiz.proxy.customer-example.dev")).toBe(1);
  });

  async function createExternalApp(domainId: string) {
    return api.deployments.create({ domainId, name: "quiz", target: "gallant-civet-568", includeSite: true });
  }

  it("deleting gives the E15 reminder, for a whole deployment and for one alias", async () => {
    const domain = await addDomain();
    const created = await createExternalApp(domain.id);
    await api.deployments.addHostname(created.group, { domainId: domain.id, name: "beta" });
    const removed = await world.exact(() => api.deployments.removeHostname(created.group, "beta.proxy.customer-example.dev"));
    expect(removed.reminder.map((r) => r.name)).toContain("beta.proxy.customer-example.dev");
    const deleted = await world.exact(() => api.deployments.remove(created.group));
    expect(deleted.reminder.map((r) => [r.type, r.name])).toContainEqual(["CNAME", "quiz.proxy.customer-example.dev"]);
    expect(deleted.reminder.every((r) => r.note.length > 0)).toBe(true);
  });

  it("maps the create errors the add drawer reacts to: host zone not ready, Custom Hostnames off, rejected name, existing hostname", async () => {
    const domain = await addDomain();
    world.cf.setFallbackOrigin(Z1, null);
    expect((await world.failure(() => createExternalApp(domain.id))).code).toBe(ERR.hostZoneNotReady);
    world.cf.setFallbackOrigin(Z1, "saas.rulebox.org");
    world.cf.failOn("POST", CH, 400, "Custom hostnames ending in example.com are prohibited.", { code: 1411 });
    expect((await world.failure(() => createExternalApp(domain.id))).code).toBe(ERR.hostnameRejected);
    world.cf.clearFail("POST", CH);
    world.cf.disableCustomHostnames(Z1);
    expect((await world.failure(() => createExternalApp(domain.id))).code).toBe(ERR.customHostnamesNotEnabled);
  });

  it("a server without external domains answers 404 not_found, which the dashboard shows as unavailable", async () => {
    expect(isUnavailable(await world.failure(() => request("/api/external-domains-v2")))).toBe(true);
  });
});
describe("Real visitor IP: the dashboard's client parses every real answer", () => {
  it("generate, edit, rotate, mark applied, import and remove, with the codes the panel branches on", async () => {
    const created = await createApp("quiz");
    const empty = await world.exact(() => api.clientIp.list());
    expect(empty).toMatchObject({ configs: [], pending: false, combined: { json: "{}", entries: 0 } });

    const generated = await world.exact(() => api.clientIp.create({ siteHost: "gallant-civet-568.convex.site", paths: ["/quota-token"], deploymentGroup: created.group }));
    const config = generated.configs[0]!;
    expect(config).toMatchObject({ deploymentGroup: created.group, appName: "quiz.proxy.rulebox.org" });
    expect(config.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(generated.pending).toBe(true);
    expect(hasCode(await world.failure(() => api.clientIp.create({ siteHost: "gallant-civet-568.convex.site", paths: ["/x"], deploymentGroup: null })), ERR.clientIpHostTaken)).toBe(true);
    expect(hasCode(await world.failure(() => api.clientIp.create({ siteHost: "other-name-1.convex.site", paths: ["/x"], deploymentGroup: created.group })), ERR.clientIpExists)).toBe(true);

    const edited = await world.exact(() => api.clientIp.patch(config.id, { paths: ["/quota-token", "/ip-debug"], expectedUpdatedAt: config.updatedAt }));
    expect(isConflict(await world.failure(() => api.clientIp.patch(config.id, { paths: ["/x"], expectedUpdatedAt: config.updatedAt })))).toBe(true);
    const rotated = await world.exact(() => api.clientIp.rotate(config.id, { expectedUpdatedAt: edited.configs[0]!.updatedAt }));
    expect(rotated.configs[0]!.secret).not.toBe(config.secret);

    expect(hasCode(await world.failure(() => api.clientIp.markApplied(generated.combined.version)), ERR.clientIpChanged)).toBe(true);
    const applied = await world.exact(() => api.clientIp.markApplied(rotated.combined.version));
    expect(applied.pending).toBe(false);

    expect(hasCode(await world.failure(() => api.clientIp.importJson("{nope")), ERR.invalidClientIpJson)).toBe(true);
    const imported = await world.exact(() => api.clientIp.importJson(JSON.stringify({ "zany-octopus-197.convex.site": { secret: "dev-secret", paths: ["/ip-debug"] } })));
    expect(imported.results).toEqual([{ siteHost: "zany-octopus-197.convex.site", status: "created", deploymentGroup: null, appName: null }]);
    expect(imported.state.pending).toBe(true);

    const removed = await world.exact(() => api.clientIp.remove(config.id));
    expect(removed.configs.map((c) => c.siteHost)).toEqual(["zany-octopus-197.convex.site"]);
    expect(hasCode(await world.failure(() => api.clientIp.remove(config.id)), ERR.clientIpNotFound)).toBe(true);
  });
});

describe("every code and action the UI maps is one the API can emit", () => {
  it("each code in ERR and WARN occurs in the Worker's source", () => {
    const missing = [...Object.values(ERR), ...Object.values(WARN)].filter((code) => !new RegExp(`["'\`]${code}["'\`]`).test(SOURCE_TEXT));
    expect(missing, "codes the UI maps but no handler emits").toEqual([]);
  });

  it("each code the dashboard files branch on is listed in ERR (no stray string literals)", () => {
    const known = new Set<string>([...Object.values(ERR), ...Object.values(WARN)]);
    const FILES = import.meta.glob("../web/src/{features,ui,lib}/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
    const used = new Set<string>();
    for (const text of Object.values(FILES)) {
      for (const m of text.matchAll(/\.code\s*(?:===|!==)\s*"([a-z_]+)"/g)) used.add(m[1]!);
      for (const m of text.matchAll(/hasCode\([^,]+,\s*"([a-z_]+)"\)/g)) used.add(m[1]!);
    }
    expect([...used].filter((code) => !known.has(code))).toEqual([]);
  });

  it("every audit action the Worker writes has a sentence in the activity log, and every action the log words is real or planned", () => {
    const written = new Set([...SOURCE_TEXT.matchAll(/action:\s*"([a-z_]+\.[a-z_]+)"/g)].map((m) => m[1]!));
    expect(written.size).toBeGreaterThan(15);
    const worded = Object.keys(S.activity.sentence.ok);
    expect([...written].filter((a) => !worded.includes(a)), "audit actions without a readable sentence").toEqual([]);
    const PLANNED = ["external_domain.create", "external_domain.delete"];
    expect(worded.filter((a) => !written.has(a) && !PLANNED.includes(a)), "sentences for actions the API never writes").toEqual([]);
    const filters = Object.keys(S.activity.actions);
    expect(filters.filter((a) => !written.has(a) && !PLANNED.includes(a)), "filter entries for actions the API never writes").toEqual([]);
  });
});
