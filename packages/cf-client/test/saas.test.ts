import { describe, expect, it, vi } from "vitest";
import { CfApiError, CfClient, PERMISSIONS } from "../src/index.js";

/*
 * Cloudflare for SaaS (custom hostnames, fallback origin) and the read-only Workers route / DNS reads Mode B needs.
 * Field names and error codes follow https://developers.cloudflare.com/api/resources/custom_hostnames/ (2026-11-27).
 */

const TOKEN = "super-secret-token-value";
const ok = (result: unknown): Response => Response.json({ success: true, errors: [], messages: [], result });
const fail = (status: number, errors: { code: number; message: string }[], headers: HeadersInit = {}): Response =>
  Response.json({ success: false, errors, messages: [], result: null }, { status, headers });

function setup(...responses: Array<Response | Error>) {
  const queue = [...responses];
  const fetchMock = vi.fn<typeof fetch>(async () => {
    const next = queue.shift();
    if (!next) throw new Error("fetch called more times than mocked");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async (_ms: number) => {});
  return { client: new CfClient({ apiToken: TOKEN, accountId: "acct1", fetch: fetchMock, sleep, random: () => 0.5 }), fetchMock, sleep };
}

const call = (m: ReturnType<typeof setup>["fetchMock"], i = 0) => {
  const [url, init] = m.mock.calls[i]!;
  const req = init as RequestInit & { headers: Record<string, string> };
  return { url: new URL(String(url)), method: req.method, body: typeof req.body === "string" ? (JSON.parse(req.body) as unknown) : undefined };
};

const hostname = {
  id: "0d89c70d-ad9f-4843-b99f-6cc0252067e9",
  hostname: "quiz.proxy.example.org",
  status: "pending",
  verification_errors: ["custom hostname does not CNAME to this zone."],
  created_at: "2026-11-27T10:00:00.000000Z",
  ownership_verification: { type: "txt", name: "_cf-custom-hostname.quiz.proxy.example.org", value: "own-1" },
  ownership_verification_http: { http_url: "http://quiz.proxy.example.org/.well-known/cf-custom-hostname-challenge/x", http_body: "own-1" },
  ssl: {
    id: "ssl-1",
    status: "pending_validation",
    method: "txt",
    type: "dv",
    certificate_authority: "google",
    validation_errors: [{ message: "SERVFAIL looking up CAA" }],
    validation_records: [{ status: "pending", txt_name: "_acme-challenge.quiz.proxy.example.org", txt_value: "tok" }],
    dcv_delegation_records: [{ cname: "_acme-challenge.quiz.proxy.example.org", cname_target: "abc.dcv.cloudflare.com" }],
  },
};

describe("custom hostnames", () => {
  it("createCustomHostname POSTs hostname + ssl {method, type: dv} and maps the answer", async () => {
    const { client, fetchMock } = setup(ok(hostname));
    const created = await client.createCustomHostname({ zoneId: "z1", hostname: "quiz.proxy.example.org", method: "http" });
    const sent = call(fetchMock);
    expect([sent.method, sent.url.pathname]).toEqual(["POST", "/client/v4/zones/z1/custom_hostnames"]);
    expect(sent.body).toEqual({ hostname: "quiz.proxy.example.org", ssl: { method: "http", type: "dv" } });
    expect(created).toEqual({
      id: hostname.id,
      hostname: "quiz.proxy.example.org",
      status: "pending",
      verificationErrors: ["custom hostname does not CNAME to this zone."],
      createdAt: "2026-11-27T10:00:00.000000Z",
      ownershipVerification: { name: "_cf-custom-hostname.quiz.proxy.example.org", value: "own-1" },
      ssl: {
        status: "pending_validation",
        method: "txt",
        type: "dv",
        certificateAuthority: "google",
        validationErrors: ["SERVFAIL looking up CAA"],
        validationRecords: [{ status: "pending", txtName: "_acme-challenge.quiz.proxy.example.org", txtValue: "tok", httpUrl: null, httpBody: null, cname: null, cnameTarget: null }],
        dcvDelegationRecords: [{ status: null, txtName: null, txtValue: null, httpUrl: null, httpBody: null, cname: "_acme-challenge.quiz.proxy.example.org", cnameTarget: "abc.dcv.cloudflare.com" }],
      },
    });
  });

  it("asks for Cloudflare branding when the hostname is longer than 64 characters", async () => {
    const { client, fetchMock } = setup(ok({ id: "x", hostname: "h" }), ok({ id: "x", hostname: "h" }));
    await client.createCustomHostname({ zoneId: "z1", hostname: `${"a".repeat(64)}.example.org`, method: "http" });
    expect(call(fetchMock).body).toMatchObject({ ssl: { cloudflare_branding: true } });
    await client.createCustomHostname({ zoneId: "z1", hostname: "short.example.org", method: "txt" });
    expect((call(fetchMock, 1).body as { ssl: Record<string, unknown> }).ssl).not.toHaveProperty("cloudflare_branding");
  });

  it("tolerates a response with almost nothing in it (the POST answer has no validation records yet)", async () => {
    const { client } = setup(ok({ id: "x", hostname: "quiz.proxy.example.org" }));
    expect(await client.createCustomHostname({ zoneId: "z1", hostname: "quiz.proxy.example.org", method: "http" })).toEqual({
      id: "x",
      hostname: "quiz.proxy.example.org",
      status: null,
      verificationErrors: [],
      createdAt: null,
      ownershipVerification: null,
      ssl: null,
    });
  });

  it("keeps status values it has never seen verbatim", async () => {
    const { client } = setup(ok({ id: "x", hostname: "h.example.org", status: "some_new_status", ssl: { status: "another_new_one" } }));
    const got = await client.getCustomHostname("z1", "x");
    expect([got.status, got.ssl?.status]).toEqual(["some_new_status", "another_new_one"]);
  });

  it("getCustomHostname / deleteCustomHostname / refreshCustomHostname use the documented paths and verbs", async () => {
    const { client, fetchMock } = setup(ok(hostname), ok({ ...hostname, status: "pending" }), ok({ id: hostname.id }));
    await client.getCustomHostname("z1", hostname.id);
    await client.refreshCustomHostname("z1", hostname.id, "http");
    await client.deleteCustomHostname("z1", hostname.id);
    expect([0, 1, 2].map((i) => [call(fetchMock, i).method, call(fetchMock, i).url.pathname])).toEqual([
      ["GET", `/client/v4/zones/z1/custom_hostnames/${hostname.id}`],
      ["PATCH", `/client/v4/zones/z1/custom_hostnames/${hostname.id}`],
      ["DELETE", `/client/v4/zones/z1/custom_hostnames/${hostname.id}`],
    ]);
    expect(call(fetchMock, 1).body).toEqual({ ssl: { method: "http", type: "dv" } });
  });

  it("listCustomHostnames filters by hostname; findCustomHostname compares the name itself", async () => {
    const { client, fetchMock } = setup(
      ok([{ id: "other", hostname: "other.example.org" }, hostname]), // a filter that was ignored must not fool the caller
      ok([]),
    );
    expect((await client.findCustomHostname("z1", "QUIZ.proxy.example.org"))?.id).toBe(hostname.id);
    expect(call(fetchMock).url.searchParams.get("hostname")).toBe("QUIZ.proxy.example.org");
    expect(await client.findCustomHostname("z1", "nope.example.org")).toBeNull();
  });

  it("probeSslAccess lists one small page", async () => {
    const { client, fetchMock } = setup(ok([]));
    await client.probeSslAccess("z1");
    expect(call(fetchMock).url.searchParams.get("per_page")).toBe("5");
  });

  it("rejects a response that is not a custom hostname (unexpected_response)", async () => {
    const { client } = setup(ok({ nothing: true }));
    await expect(client.getCustomHostname("z1", "x")).rejects.toMatchObject({ code: "unexpected_response", operation: "getCustomHostname" });
  });
});

describe("fallback origin", () => {
  it("getFallbackOrigin maps the answer, and returns null when none is set (404) or the origin is empty", async () => {
    const { client } = setup(
      ok({ origin: "saas.example.org", status: "active", errors: [], created_at: "x", updated_at: "y" }),
      fail(404, [{ code: 1000, message: "not found" }]),
      ok({ origin: "", status: "initializing" }),
    );
    expect(await client.getFallbackOrigin("z1")).toEqual({ origin: "saas.example.org", status: "active", errors: [] });
    expect(await client.getFallbackOrigin("z1")).toBeNull();
    expect(await client.getFallbackOrigin("z1")).toBeNull();
  });

  it("carries Cloudflare's errors for a pending fallback origin", async () => {
    const { client } = setup(ok({ origin: "saas.example.org", status: "pending_deployment", errors: ["DNS records are not setup correctly. Origin should be a proxied A/AAAA/CNAME dns record"] }));
    expect(await client.getFallbackOrigin("z1")).toMatchObject({ status: "pending_deployment", errors: [expect.stringContaining("proxied")] });
  });

  it("setFallbackOrigin PUTs {origin}; deleteFallbackOrigin DELETEs", async () => {
    const { client, fetchMock } = setup(ok({ origin: "saas.example.org", status: "pending_deployment" }), ok({ id: "x" }));
    expect(await client.setFallbackOrigin("z1", "saas.example.org")).toEqual({ origin: "saas.example.org", status: "pending_deployment", errors: [] });
    await client.deleteFallbackOrigin("z1");
    expect([call(fetchMock).method, call(fetchMock).url.pathname, call(fetchMock).body]).toEqual(["PUT", "/client/v4/zones/z1/custom_hostnames/fallback_origin", { origin: "saas.example.org" }]);
    expect([call(fetchMock, 1).method, call(fetchMock, 1).url.pathname]).toEqual(["DELETE", "/client/v4/zones/z1/custom_hostnames/fallback_origin"]);
  });
});

describe("read-only zone reads for setup checks", () => {
  it("listWorkersRoutes maps routes, a route without a Worker has script null", async () => {
    const { client, fetchMock } = setup(ok([{ id: "r1", pattern: "*.proxy.example.org/*", script: "relay" }, { id: "r2", pattern: "api.example.org/*" }]));
    expect(await client.listWorkersRoutes("z1")).toEqual([
      { id: "r1", pattern: "*.proxy.example.org/*", script: "relay" },
      { id: "r2", pattern: "api.example.org/*", script: null },
    ]);
    expect(call(fetchMock).method).toBe("GET");
  });

  it("listDnsRecords also returns content and proxied (the placeholder record check)", async () => {
    const { client } = setup(ok([{ id: "d1", type: "AAAA", name: "saas.example.org", content: "100::", proxied: true }, { id: "d2", type: "TXT", name: "saas.example.org" }]));
    expect(await client.listDnsRecords({ zoneId: "z1", name: "saas.example.org" })).toEqual([
      { id: "d1", type: "AAAA", name: "saas.example.org", content: "100::", proxied: true },
      { id: "d2", type: "TXT", name: "saas.example.org", content: null, proxied: null },
    ]);
  });
});

describe("error mapping for Cloudflare for SaaS (documented API codes)", () => {
  const code = async (response: Response): Promise<CfApiError> => {
    const { client } = setup(response);
    return client.getCustomHostname("z1", "x").then(
      () => Promise.reject(new Error("should have failed")),
      (e: unknown) => e as CfApiError,
    );
  };

  it("403 / 1404 = Custom Hostnames not enabled (not a missing permission)", async () => {
    const error = await code(fail(403, [{ code: 1404, message: "No quota has been allocated for this zone." }]));
    expect(error.code).toBe("custom_hostnames_not_enabled");
    expect(error.isMissingPermission).toBe(false);
    expect(error.toApiError().hint).toContain("Custom Hostnames > Enable");
  });

  it("403 / 1405 = quota exceeded", async () => {
    expect((await code(fail(403, [{ code: 1405, message: "Quota exceeded" }]))).code).toBe("custom_hostnames_quota");
  });

  it("a plain 403 stays a missing permission and names SSL and Certificates", async () => {
    const error = await code(fail(403, [{ code: 10000, message: "Authentication error" }]));
    expect(error.code).toBe("missing_permission");
    expect(error.missingPermissions).toEqual([PERMISSIONS.sslEdit]);
    expect(error.toApiError().hint).toContain("Zone > SSL and Certificates > Edit");
  });

  it("409 / 1406 = duplicate custom hostname (conflict)", async () => {
    expect((await code(fail(409, [{ code: 1406, message: "Duplicate custom hostname found." }]))).code).toBe("conflict");
  });

  it.each([1407, 1408, 1409, 1410, 1411, 1469])("400 / %i = the hostname itself is refused", async (apiCode) => {
    const error = await code(fail(400, [{ code: apiCode, message: "Invalid custom hostname" }]));
    expect(error.code).toBe("hostname_rejected");
    expect(error.toApiError().hint).toContain("example.com");
  });

  it("404 / 1436 = not found, and a 404 that merely carries code 1404 is not read as 'not enabled'", async () => {
    expect((await code(fail(404, [{ code: 1436, message: "The custom hostname was not found." }]))).code).toBe("not_found");
    expect((await code(fail(404, [{ code: 1404, message: "gone" }]))).code).toBe("not_found");
  });

  it("429 from the SaaS endpoints is retried with backoff, then surfaced", async () => {
    const { client, sleep } = setup(
      fail(429, [{ code: 971, message: "rate" }], { "retry-after": "2" }),
      fail(429, [{ code: 971, message: "rate" }]),
      ok({ id: "x", hostname: "h.example.org" }),
    );
    expect((await client.getCustomHostname("z1", "x")).id).toBe("x");
    expect(sleep).toHaveBeenNthCalledWith(1, 2000);

    const exhausted = setup(fail(429, [{ code: 971, message: "rate" }]), fail(429, [{ code: 971, message: "rate" }]), fail(429, [{ code: 971, message: "rate" }]));
    await expect(exhausted.client.createCustomHostname({ zoneId: "z1", hostname: "h.example.org", method: "http" })).rejects.toMatchObject({ code: "rate_limited", attempts: 3 });
  });

  it("never puts the token in an error", async () => {
    const error = await code(fail(403, [{ code: 1404, message: "x" }]));
    expect(JSON.stringify(error.toApiError()) + error.message).not.toContain(TOKEN);
  });
});

describe("Workers routes (managed route of an external domain, PRD 3.3.1)", () => {
  it("createWorkersRoute POSTs {pattern, script} and maps the answer", async () => {
    const { client, fetchMock } = setup(ok({ id: "r1", pattern: "*.proxy.example.org/*", script: "relay" }));
    expect(await client.createWorkersRoute({ zoneId: "z1", pattern: "*.proxy.example.org/*", script: "relay" })).toEqual({ id: "r1", pattern: "*.proxy.example.org/*", script: "relay" });
    expect([call(fetchMock).method, call(fetchMock).url.pathname, call(fetchMock).body]).toEqual(["POST", "/client/v4/zones/z1/workers/routes", { pattern: "*.proxy.example.org/*", script: "relay" }]);
  });

  it("a refused pattern is a 4xx cloudflare_error (not retried, not a permission error)", async () => {
    const { client, fetchMock } = setup(fail(400, [{ code: 10022, message: "Route pattern must include your zone name" }]));
    await expect(client.createWorkersRoute({ zoneId: "z1", pattern: "*.proxy.other.dev/*", script: "relay" })).rejects.toMatchObject({ code: "cloudflare_error", status: 400, attempts: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a 403 names Zone > Workers Routes > Edit", async () => {
    const { client } = setup(fail(403, [{ code: 10000, message: "Authentication error" }]));
    const error = await client.createWorkersRoute({ zoneId: "z1", pattern: "p/*", script: "relay" }).catch((e: unknown) => e as CfApiError);
    expect((error as CfApiError).missingPermissions).toEqual([PERMISSIONS.workersRoutesEdit]);
  });

  it("deleteWorkersRoute DELETEs the route; an unknown route is not_found", async () => {
    const { client, fetchMock } = setup(ok({ id: "r1" }), fail(404, [{ code: 10007, message: "Route not found" }]));
    await client.deleteWorkersRoute("z1", "r1");
    expect([call(fetchMock).method, call(fetchMock).url.pathname]).toEqual(["DELETE", "/client/v4/zones/z1/workers/routes/r1"]);
    await expect(client.deleteWorkersRoute("z1", "gone")).rejects.toMatchObject({ code: "not_found" });
  });
});
