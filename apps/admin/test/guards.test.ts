import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { fakeCloudflare } from "./cf-fake.js";
import { call, createSession, json, resetDb } from "./helpers.js";

const Z1 = "1".repeat(32);

/** Status an endpoint answers once the guards pass (the route/domain ids below do not exist, so most answer 404). */
interface Endpoint {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  workStatus?: number;
}

const ROUTE = "00000000-0000-4000-8000-000000000000";
const GROUP = "00000000-0000-4000-8000-000000000001";

/** Every endpoint added in M2 steps 2a, 2b and 2c. */
const ENDPOINTS: Endpoint[] = [
  { method: "GET", path: "/api/zones" },
  { method: "PATCH", path: `/api/zones/${Z1}`, body: { enabled: true } },
  { method: "POST", path: `/api/zones/${Z1}/ech-off`, body: {} },
  { method: "GET", path: "/api/health" },
  { method: "POST", path: "/api/probe", body: { target: "gallant-civet-568" } },
  { method: "GET", path: "/api/audit" },
  { method: "POST", path: "/api/deployments", body: { domainId: "nope", name: "quiz", target: "gallant-civet-568" }, workStatus: 404 },
  { method: "GET", path: "/api/routes" },
  { method: "GET", path: `/api/routes/${ROUTE}`, workStatus: 404 },
  { method: "PATCH", path: `/api/routes/${ROUTE}`, body: { enabled: false, expectedUpdatedAt: "x" }, workStatus: 404 },
  { method: "DELETE", path: `/api/routes/${ROUTE}`, workStatus: 404 },
  { method: "POST", path: `/api/routes/${ROUTE}/check`, body: {}, workStatus: 404 },
  { method: "GET", path: "/api/deployments" },
  { method: "GET", path: `/api/deployments/${GROUP}`, workStatus: 404 },
  { method: "PATCH", path: `/api/deployments/${GROUP}`, body: { target: "gallant-civet-568", expectedUpdatedAt: "x" }, workStatus: 404 },
  { method: "PATCH", path: `/api/deployments/${GROUP}?dryRun=1`, body: { projectLabel: "x", expectedUpdatedAt: "x" }, workStatus: 404 },
  { method: "DELETE", path: `/api/deployments/${GROUP}`, workStatus: 404 },
  { method: "POST", path: `/api/deployments/${GROUP}/hostnames`, body: { domainId: "nope", name: "alias" }, workStatus: 404 },
  { method: "DELETE", path: `/api/deployments/${GROUP}/hostnames/alias.proxy.a.org`, workStatus: 404 },
  { method: "PATCH", path: `/api/deployments/${GROUP}/primary`, body: { hostname: "alias.proxy.a.org", expectedUpdatedAt: "x" }, workStatus: 404 },
  // M5: external domains (Mode B)
  { method: "GET", path: "/api/external-domains" },
  { method: "POST", path: "/api/external-domains", body: { name: "customer-example.dev", hostZoneId: Z1 }, workStatus: 404 },
  { method: "DELETE", path: `/api/external-domains/${ROUTE}`, workStatus: 404 },
  { method: "POST", path: `/api/external-domains/${ROUTE}/route`, body: {}, workStatus: 404 },
  { method: "GET", path: `/api/external-domains/${ROUTE}/setup`, workStatus: 404 },
  { method: "GET", path: `/api/external-domains/setup?hostZoneId=${Z1}&proxyBase=proxy.customer-example.dev`, workStatus: 404 },
  // Real visitor IP (CLIENT_IP_SECRETS)
  { method: "GET", path: "/api/client-ip" },
  { method: "POST", path: "/api/client-ip", body: { siteHost: "gallant-civet-568.convex.site", paths: ["/quota-token"] }, workStatus: 201 },
  { method: "PATCH", path: `/api/client-ip/${ROUTE}`, body: { paths: ["/a"], expectedUpdatedAt: "x" }, workStatus: 404 },
  { method: "POST", path: `/api/client-ip/${ROUTE}/rotate`, body: { expectedUpdatedAt: "x" }, workStatus: 404 },
  { method: "DELETE", path: `/api/client-ip/${ROUTE}`, workStatus: 404 },
  { method: "POST", path: "/api/client-ip/import", body: { json: '{"gallant-civet-568.convex.site":{"secret":"abc","paths":["/a"]}}' } },
  { method: "POST", path: "/api/client-ip/applied", body: { version: "not-the-current-one" }, workStatus: 409 },
  { method: "POST", path: "/api/client-ip/apply-relay", body: { version: "not-the-current-one" }, workStatus: 409 },
  { method: "GET", path: "/api/export" },
  { method: "POST", path: "/api/import?dryRun=1", body: { version: 1, exportedAt: "2026-11-27T00:00:00.000Z", domains: [], deployments: [] } },
  { method: "POST", path: "/api/import", body: { version: 1, exportedAt: "2026-11-27T00:00:00.000Z", domains: [], deployments: [] } },
];

beforeEach(resetDb);

describe.each(ENDPOINTS)("$method $path", (endpoint) => {
  const options = (extra: Parameters<typeof call>[1] = {}) => ({
    method: endpoint.method,
    ...(endpoint.body === undefined ? {} : { body: endpoint.body }),
    ...extra,
  });

  it("answers 401 without a session cookie and never reaches Cloudflare", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    const res = await call(endpoint.path, options({ deps: cf.deps() }));
    expect(res.status).toBe(401);
    expect(await json(res)).toEqual({ error: { code: "unauthenticated", message: expect.any(String), hint: expect.any(String) } });
    expect(cf.calls).toHaveLength(0);
  });

  it("answers 401 for a malformed or unknown session cookie", async () => {
    for (const cookie of ["__Host-session=garbage", `__Host-session=${"A".repeat(43)}`]) {
      expect((await call(endpoint.path, options({ cookie }))).status).toBe(401);
    }
  });

  it("answers 401 for an expired session", async () => {
    const cookie = await createSession();
    await env.DB.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await call(endpoint.path, options({ cookie }))).status).toBe(401);
  });

  if (endpoint.method !== "GET") {
    it("rejects a missing or foreign Origin (403) before touching the session or Cloudflare", async () => {
      const cookie = await createSession();
      const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
      for (const origin of [null, "https://evil.example", "http://admin.test.example"]) {
        const res = await call(endpoint.path, options({ cookie, origin, deps: cf.deps() }));
        expect(res.status).toBe(403);
        expect((await json<{ error: { code: string } }>(res)).error.code).toBe("bad_origin");
      }
      expect(cf.calls).toHaveLength(0);
    });

    it("rejects a non-JSON content type (415)", async () => {
      const cookie = await createSession();
      const res = await call(endpoint.path, options({ cookie, contentType: "text/plain" }));
      expect(res.status).toBe(415);
    });
  }

  it("works with a valid session", async () => {
    const cookie = await createSession();
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    const res = await call(endpoint.path, options({ cookie, deps: { ...cf.deps(), fetch: async () => new Response("ok") } }));
    expect(res.status).toBe(endpoint.workStatus ?? 200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
