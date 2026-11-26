import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearKv, beforeRun, fetchFor } from "./faults.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { DOMAIN, Z1, createPair, insertDomain, insertRoute, newFake } from "./seed.js";

const CLOUD = "quiz.proxy.rulebox.org";
const SITE = "quiz-site.proxy.rulebox.org";
const HEALTH = `https://${CLOUD}/_relay/health`;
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

interface CheckBody {
  route: { id: string; status: string; statusDetail: string | null; lastCheckedAt: string | null; updatedAt: string };
  status: string;
  statusDetail: string | null;
  checkedAt: string;
  echOn: boolean | null;
  checks: Array<{ id: string; label: string; state: string; detail: string | null; checkedAt: string }>;
}
interface ErrorBody {
  error: { code: string; message: string; hint: string };
}

const routed = (host = CLOUD) => Response.json({ ok: true, host, routed: true });
const check = (id: string, cf: Fake, fetchMock: typeof fetch, extra: CallOptions = {}) =>
  call(`/api/routes/${id}/check`, { method: "POST", body: {}, cookie, deps: { ...cf.deps(), fetch: fetchMock }, ...extra });
const states = (body: CheckBody) => Object.fromEntries(body.checks.map((c) => [c.id, c.state]));
const dbRow = async (id: string) => (await rows<Record<string, unknown>>("SELECT * FROM routes WHERE id = ?1", id))[0];

/** A fresh pair on a zone where ECH is off, ready to be checked. */
async function setup(ech: "on" | "off" = "off") {
  const cf = newFake({ ech: { [Z1]: ech } });
  const pair = await createPair(cookie, cf);
  cf.calls.length = 0;
  return { cf, pair };
}

describe("POST /api/routes/:id/check", () => {
  it("promotes a route to active when the relay answers routed:true, and records the checklist", async () => {
    const { cf, pair } = await setup();
    const fetchMock = fetchFor({ [HEALTH]: routed() });
    const res = await check(pair.cloud.id, cf, fetchMock);
    expect(res.status).toBe(200);
    const body = await json<CheckBody>(res);
    expect(body).toMatchObject({ status: "active", statusDetail: null, echOn: false });
    expect(body.route).toMatchObject({ id: pair.cloud.id, status: "active", lastCheckedAt: body.checkedAt });
    expect(body.checks.map((c) => [c.id, c.state])).toEqual([["registered", "pass"], ["custom_domain", "pass"], ["relay", "pass"], ["ech", "pass"]]);
    expect(body.checks.every((c) => c.checkedAt === body.checkedAt && c.label.length > 0)).toBe(true);
    expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "active", status_detail: null, last_checked_at: body.checkedAt });
    // Read-only against Cloudflare: one GET for the Custom Domain, one for ECH.
    expect(cf.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([`GET ${DOMAINS_PATH}/wd-1`, `GET /zones/${Z1}/settings/ech`]);
    expect(await rows("SELECT actor, action, subject, result, detail FROM audit_log WHERE action = 'route.check'")).toEqual([
      { actor: "owner", action: "route.check", subject: CLOUD, result: "ok", detail: "status pending_cert -> active" },
    ]);
  });

  it("fetches https://<hostname>/_relay/health with a 5 s timeout and without following redirects", async () => {
    const { cf, pair } = await setup();
    const fetchMock = fetchFor({ [HEALTH]: routed() });
    await check(pair.cloud.id, cf, fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(HEALTH);
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("does not bump updated_at, so a check never invalidates an owner's pending edit (E14)", async () => {
    const { cf, pair } = await setup();
    await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() }));
    expect((await dbRow(pair.cloud.id))!["updated_at"]).toBe(pair.cloud.updatedAt);
  });

  it("checks the site route against its own hostname", async () => {
    const { cf, pair } = await setup();
    const url = `https://${SITE}/_relay/health`;
    const res = await check(pair.site.id, cf, fetchFor({ [url]: routed(SITE) }));
    expect((await json<CheckBody>(res)).status).toBe("active");
  });

  describe("ECH (E10, E24)", () => {
    it("ECH on is a warning, not a failure: the route is still active", async () => {
      const { cf, pair } = await setup("on");
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() })));
      expect(body).toMatchObject({ status: "active", echOn: true });
      const ech = body.checks.find((c) => c.id === "ech")!;
      expect(ech.state).toBe("warn");
      expect(ech.detail).toContain(`/api/zones/${Z1}/ech-off`);
      expect(states(body)).toEqual({ registered: "pass", custom_domain: "pass", relay: "pass", ech: "warn" });
    });

    it("failing to read ECH is also only a warning (echOn null)", async () => {
      const { cf, pair } = await setup();
      cf.failOn("GET", `/zones/${Z1}/settings/ech`, 403, "Authentication error");
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() })));
      expect(body).toMatchObject({ status: "active", echOn: null });
      expect(body.checks.find((c) => c.id === "ech")).toMatchObject({ state: "warn", detail: expect.stringContaining("missing_permission") });
    });
  });

  describe("pending certificate", () => {
    it.each([
      ["a TLS / connection failure", new TypeError("fetch failed"), "Could not connect"],
      ["a timeout", new DOMException("timed out", "TimeoutError"), "5 seconds"],
    ])("%s means pending_cert while the Custom Domain exists", async (_label, failure, text) => {
      const { cf, pair } = await setup();
      const res = await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: failure }));
      expect(res.status).toBe(200);
      const body = await json<CheckBody>(res);
      expect(body).toMatchObject({ status: "pending_cert", statusDetail: expect.stringContaining(text) });
      expect(states(body)).toMatchObject({ custom_domain: "pass", relay: "fail" });
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "pending_cert", last_checked_at: body.checkedAt });
    });

    it("an active route whose certificate disappears goes back to pending_cert", async () => {
      const { cf, pair } = await setup();
      await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() }));
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: new TypeError("fetch failed") })));
      expect(body.status).toBe("pending_cert");
    });
  });

  describe("error", () => {
    it("the relay answers but has no route for the host: error with a KV hint", async () => {
      const { cf, pair } = await setup();
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: Response.json({ ok: true, host: CLOUD, routed: false }) })));
      expect(body).toMatchObject({ status: "error", statusDetail: expect.stringContaining("no route for this hostname") });
    });

    it.each([
      ["a 404", new Response("no", { status: 404 }), "HTTP 404"],
      ["a 525", new Response("ssl", { status: 525 }), "HTTP 525"],
      ["a redirect", new Response(null, { status: 301, headers: { location: "https://elsewhere.example/" } }), "redirect"],
      ["a non-relay body", new Response("<html>hello</html>", { status: 200 }), "not with the relay's health response"],
      ["an oversized body", new Response("x".repeat(5000), { status: 200 }), "not with the relay's health response"],
    ])("%s is an error", async (_label, response, text) => {
      const { cf, pair } = await setup();
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: response })));
      expect(body.status).toBe("error");
      expect(body.statusDetail).toContain(text);
      expect(states(body).relay).toBe("fail");
    });

    it("the Custom Domain is gone in Cloudflare: error, even if the hostname still answers", async () => {
      const { cf, pair } = await setup();
      cf.removeWorkersDomain("wd-1");
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() })));
      expect(body).toMatchObject({ status: "error", statusDetail: expect.stringContaining("no longer has this Custom Domain") });
      expect(states(body)).toMatchObject({ registered: "pass", custom_domain: "fail", relay: "pass" });
    });

    it("the Custom Domain points at another Worker: error", async () => {
      const { cf, pair } = await setup();
      cf.addWorkersDomain({ id: "wd-1", hostname: CLOUD, zoneId: Z1, service: "not-the-relay" });
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() })));
      expect(body).toMatchObject({ status: "error", statusDetail: expect.stringContaining('"not-the-relay"') });
    });

    it("a row without a stored Custom Domain id is an error and skips the Cloudflare read", async () => {
      await insertRoute({ id: "noid", hostname: CLOUD, cfResourceId: null, status: "pending_cert" });
      const cf = newFake();
      const body = await json<CheckBody>(await check("noid", cf, fetchFor({ [HEALTH]: routed() })));
      expect(body).toMatchObject({ status: "error", statusDetail: expect.stringContaining("No Cloudflare Custom Domain is recorded") });
      expect(cf.callsTo("GET", DOMAINS_PATH)).toHaveLength(0);
    });

    it("an error route recovers to active on a later successful check", async () => {
      const { cf, pair } = await setup();
      await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: new Response("x", { status: 500 }) }));
      expect((await dbRow(pair.cloud.id))!["status"]).toBe("error");
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() })));
      expect(body).toMatchObject({ status: "active", statusDetail: null });
    });
  });

  describe("disabled routes keep their status", () => {
    it("never overwrites 'disabled', does not call the relay, and still records the check time", async () => {
      const { cf, pair } = await setup();
      await call(`/api/routes/${pair.cloud.id}`, { method: "PATCH", body: { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, cookie });
      const fetchMock = fetchFor({});
      const res = await check(pair.cloud.id, cf, fetchMock);
      expect(res.status).toBe(200);
      const body = await json<CheckBody>(res);
      expect(body).toMatchObject({ status: "disabled", statusDetail: "Disabled by the owner (was pending_cert)." });
      expect(states(body)).toMatchObject({ custom_domain: "pass", relay: "skipped" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "disabled", last_checked_at: body.checkedAt });
    });

    it("keeps 'disabled' even when the Custom Domain is gone", async () => {
      const { cf, pair } = await setup();
      await call(`/api/routes/${pair.cloud.id}`, { method: "PATCH", body: { enabled: false, expectedUpdatedAt: pair.cloud.updatedAt }, cookie });
      cf.removeWorkersDomain("wd-1");
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({})));
      expect(body.status).toBe("disabled");
      expect(states(body).custom_domain).toBe("fail");
    });

    it("a route disabled while the check is running is not overwritten (the guard is in SQL)", async () => {
      const { cf, pair } = await setup();
      const db = beforeRun(env.DB, /SET last_checked_at/, async () => {
        await env.DB.prepare("UPDATE routes SET enabled = 0, status = 'disabled', status_detail = 'Disabled by the owner (was pending_cert).' WHERE id = ?1").bind(pair.cloud.id).run();
      });
      const body = await json<CheckBody>(await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() }), { env: { DB: db } }));
      expect(body.status).toBe("disabled");
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "disabled", enabled: 0 });
    });

    it("leaves a route that is still provisioning alone", async () => {
      await insertRoute({ id: "prov", hostname: CLOUD, status: "provisioning", cfResourceId: "wd-9" });
      const cf = newFake();
      cf.addWorkersDomain({ id: "wd-9", hostname: CLOUD, zoneId: Z1, service: env.RELAY_WORKER_NAME });
      const body = await json<CheckBody>(await check("prov", cf, fetchFor({ [HEALTH]: routed() })));
      expect(body.status).toBe("provisioning");
      expect(await dbRow("prov")).toMatchObject({ status: "provisioning", last_checked_at: body.checkedAt });
    });
  });

  it("only requests hostnames inside the route's own zone", async () => {
    await insertRoute({ id: "evil", hostname: "internal.example.net", cfResourceId: "wd-1" });
    const cf = newFake();
    cf.addWorkersDomain({ id: "wd-1", hostname: "internal.example.net", zoneId: Z1, service: env.RELAY_WORKER_NAME });
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("must not be called");
    });
    const body = await json<CheckBody>(await check("evil", cf, fetchMock));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(body).toMatchObject({ status: "error", statusDetail: expect.stringContaining("not inside its zone") });
  });

  describe("Cloudflare errors abort the check without changing anything (E12, E13)", () => {
    it("a missing permission on the Custom Domain read answers 403 with the permission name", async () => {
      const { cf, pair } = await setup();
      cf.failOn("GET", `${DOMAINS_PATH}/wd-1`, 403, "Authentication error");
      const res = await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() }));
      expect(res.status).toBe(403);
      expect(((await json<ErrorBody>(res)).error)).toMatchObject({ code: "missing_permission", hint: expect.stringContaining("Workers Scripts > Read") });
      expect(await dbRow(pair.cloud.id)).toMatchObject({ status: "pending_cert", last_checked_at: null });
    });

    it("a persistent 429 answers 429 rate_limited after the client's retries", async () => {
      const { cf, pair } = await setup();
      cf.failOn("GET", `${DOMAINS_PATH}/wd-1`, 429, "slow down");
      const res = await check(pair.cloud.id, cf, fetchFor({ [HEALTH]: routed() }));
      expect(res.status).toBe(429);
      expect((await json<ErrorBody>(res)).error.code).toBe("rate_limited");
      expect(cf.callsTo("GET", `${DOMAINS_PATH}/wd-1`)).toHaveLength(3);
    });
  });

  it("answers 404 for an unknown route and 400 for a malformed id", async () => {
    const cf = newFake();
    const res = await check("missing", cf, fetchFor({}));
    expect(res.status).toBe(404);
    expect((await json<ErrorBody>(res)).error.code).toBe("route_not_found");
    expect((await check("bad%20id", cf, fetchFor({}))).status).toBe(400);
    expect(cf.calls).toHaveLength(0);
  });
});
