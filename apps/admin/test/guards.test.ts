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

/** Every endpoint added in M2 steps 2a and 2b. */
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
