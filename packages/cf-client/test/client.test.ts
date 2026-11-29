import { describe, expect, it, vi } from "vitest";
import { CfApiError, CfClient, PERMISSIONS } from "../src/index.js";

const TOKEN = "super-secret-token-value";

function ok(result: unknown, extra: Record<string, unknown> = {}): Response {
  return Response.json({ success: true, errors: [], messages: [], result, ...extra });
}
function fail(status: number, errors: { code: number; message: string }[], headers: HeadersInit = {}): Response {
  return Response.json({ success: false, errors, messages: [], result: null }, { status, headers });
}

function setup(...responses: Array<Response | Error>) {
  const queue = [...responses];
  const fetchMock = vi.fn<typeof fetch>(async () => {
    const next = queue.shift();
    if (!next) throw new Error("fetch called more times than mocked");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async (_ms: number) => {});
  const client = new CfClient({
    apiToken: TOKEN,
    accountId: "acct1",
    fetch: fetchMock,
    sleep,
    random: () => 0.5,
  });
  return { client, fetchMock, sleep };
}

const lastCall = (m: ReturnType<typeof setup>["fetchMock"], i = 0) => {
  const [url, init] = m.mock.calls[i]!;
  return { url: new URL(String(url)), init: init as RequestInit & { headers: Record<string, string> } };
};

const domain = { id: "d1", hostname: "quiz.proxy.example.org", service: "relay", zone_id: "z1", zone_name: "example.org" };

describe("operations", () => {
  it("verifyToken sends the bearer token to /user/tokens/verify", async () => {
    const { client, fetchMock } = setup(ok({ id: "tok1", status: "active" }));
    expect(await client.verifyToken()).toEqual({ id: "tok1", status: "active" });
    const { url, init } = lastCall(fetchMock);
    expect(url.href).toBe("https://api.cloudflare.com/client/v4/user/tokens/verify");
    expect(init.method).toBe("GET");
    expect(init.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("putWorkerSecret PUTs one secret_text binding of the named script, with the Workers Scripts permission on 403", async () => {
    const { client, fetchMock } = setup(ok({ name: "CLIENT_IP_SECRETS", type: "secret_text" }), fail(403, [{ code: 10000, message: "Authentication error" }]));
    await expect(client.putWorkerSecret("relay", { name: "CLIENT_IP_SECRETS", text: "{}" })).resolves.toBeUndefined();
    const { url, init } = lastCall(fetchMock);
    expect(url.href).toBe("https://api.cloudflare.com/client/v4/accounts/acct1/workers/scripts/relay/secrets");
    expect(init.method).toBe("PUT");
    expect(init.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(init.body))).toEqual({ name: "CLIENT_IP_SECRETS", text: "{}", type: "secret_text" });

    const error = await client.putWorkerSecret("re/lay", { name: "X", text: "v" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CfApiError);
    expect((error as CfApiError).missingPermissions).toEqual([PERMISSIONS.workersScriptsEdit]);
    expect(lastCall(fetchMock, 1).url.pathname).toBe("/client/v4/accounts/acct1/workers/scripts/re%2Flay/secrets");
  });

  it("listZones follows pagination", async () => {
    const { client, fetchMock } = setup(
      ok([{ id: "z1", name: "a.org", status: "active", account: { id: "acct1" } }], { result_info: { page: 1, per_page: 50, total_pages: 2 } }),
      ok([{ id: "z2", name: "b.org", status: "active" }], { result_info: { page: 2, per_page: 50, total_pages: 2 } }),
    );
    expect(await client.listZones()).toEqual([
      { id: "z1", name: "a.org", status: "active", accountId: "acct1" },
      { id: "z2", name: "b.org", status: "active", accountId: null },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastCall(fetchMock, 1).url.searchParams.get("page")).toBe("2");
  });

  it("getEch / setEch use the zone setting endpoint", async () => {
    const { client, fetchMock } = setup(ok({ id: "ech", value: "on", editable: true }), ok({ id: "ech", value: "off" }));
    expect(await client.getEch("z1")).toBe("on");
    expect(await client.setEch("z1", "off")).toBe("off");
    const { url, init } = lastCall(fetchMock, 1);
    expect(url.pathname).toBe("/client/v4/zones/z1/settings/ech");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ value: "off" });
  });

  it("getZone, getAccount and the read-only probes hit the expected endpoints", async () => {
    const { client, fetchMock } = setup(
      ok({ id: "z1", name: "a.org", status: "active", account: { id: "acct1" } }),
      ok({ id: "acct1", name: "Acme" }),
      ok([]),
      ok([]),
    );
    expect(await client.getZone("z1")).toEqual({ id: "z1", name: "a.org", status: "active", accountId: "acct1" });
    expect(await client.getAccount()).toEqual({ id: "acct1", name: "Acme" });
    await client.probeDnsAccess("z1");
    await client.probeWorkersRoutesAccess("z1");
    expect(lastCall(fetchMock, 0).url.pathname).toBe("/client/v4/zones/z1");
    expect(lastCall(fetchMock, 1).url.pathname).toBe("/client/v4/accounts/acct1");
    const dns = lastCall(fetchMock, 2);
    expect(dns.url.pathname).toBe("/client/v4/zones/z1/dns_records");
    expect(dns.url.searchParams.get("per_page")).toBe("1");
    expect(lastCall(fetchMock, 3).url.pathname).toBe("/client/v4/zones/z1/workers/routes");
    for (let i = 0; i < 4; i++) expect(lastCall(fetchMock, i).init.method).toBe("GET");
  });

  it("probes report the exact missing permission on 403 (E12)", async () => {
    const { client } = setup(fail(403, [{ code: 9109, message: "Unauthorized to access requested resource" }]));
    const error = await client.probeDnsAccess("z1").catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "missing_permission", missingPermissions: [PERMISSIONS.dnsEdit] });
  });

  it("lists, puts and deletes Workers custom domains", async () => {
    const { client, fetchMock } = setup(ok([domain]), ok(domain), ok(null));
    expect(await client.listWorkersDomains()).toEqual([
      { id: "d1", hostname: "quiz.proxy.example.org", service: "relay", zoneId: "z1", zoneName: "example.org", environment: null },
    ]);
    const put = await client.putWorkersDomain({ hostname: "quiz.proxy.example.org", service: "relay", zoneId: "z1" });
    expect(put.id).toBe("d1");
    const putCall = lastCall(fetchMock, 1);
    expect(putCall.url.pathname).toBe("/client/v4/accounts/acct1/workers/domains");
    expect(putCall.init.method).toBe("PUT");
    expect(JSON.parse(String(putCall.init.body))).toEqual({
      hostname: "quiz.proxy.example.org",
      service: "relay",
      zone_id: "z1",
      environment: "production",
    });
    await client.deleteWorkersDomain("d1");
    const del = lastCall(fetchMock, 2);
    expect(del.url.pathname).toBe("/client/v4/accounts/acct1/workers/domains/d1");
    expect(del.init.method).toBe("DELETE");
  });
  it("getWorkersDomain reads one Custom Domain and a 404 is not_found", async () => {
    const { client, fetchMock } = setup(ok(domain), fail(404, [{ code: 10007, message: "not found" }]));
    expect(await client.getWorkersDomain("d1")).toMatchObject({ id: "d1", hostname: "quiz.proxy.example.org", service: "relay", zoneId: "z1" });
    const read = lastCall(fetchMock, 0);
    expect(read.url.pathname).toBe("/client/v4/accounts/acct1/workers/domains/d1");
    expect(read.init.method).toBe("GET");
    await expect(client.getWorkersDomain("gone")).rejects.toMatchObject({ code: "not_found" });
  });

  it("listDnsRecords asks for the exact name and maps the records", async () => {
    const { client, fetchMock } = setup(
      ok([{ id: "r1", type: "CNAME", name: "quiz.proxy.example.org", content: "x.example.net", proxied: true }]),
      ok([]),
    );
    expect(await client.listDnsRecords({ zoneId: "z1", name: "quiz.proxy.example.org" })).toEqual([
      { id: "r1", type: "CNAME", name: "quiz.proxy.example.org", content: "x.example.net", proxied: true },
    ]);
    const { url, init } = lastCall(fetchMock, 0);
    expect(url.pathname).toBe("/client/v4/zones/z1/dns_records");
    expect(url.searchParams.get("name")).toBe("quiz.proxy.example.org");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(await client.listDnsRecords({ zoneId: "z1", name: "free.proxy.example.org" })).toEqual([]);
  });

  it("listDnsRecords names the DNS permission when refused (E12)", async () => {
    const { client } = setup(fail(403, [{ code: 10000, message: "Authentication error" }]));
    await expect(client.listDnsRecords({ zoneId: "z1", name: "a.b.org" })).rejects.toMatchObject({
      code: "missing_permission",
      missingPermissions: [PERMISSIONS.dnsEdit],
    });
  });
});

describe("retry with backoff (E13)", () => {
  it("retries 429 and honours Retry-After", async () => {
    const { client, fetchMock, sleep } = setup(
      fail(429, [{ code: 971, message: "Rate limited" }], { "retry-after": "2" }),
      ok({ id: "tok1", status: "active" }),
    );
    await expect(client.verifyToken()).resolves.toMatchObject({ status: "active" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(2000);
  });

  it("retries 5xx with exponential backoff and stops after 3 tries", async () => {
    const { client, fetchMock, sleep } = setup(
      fail(502, [{ code: 1, message: "bad gateway" }]),
      fail(503, [{ code: 2, message: "unavailable" }]),
      fail(500, [{ code: 3, message: "boom" }]),
    );
    const error = await client.verifyToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CfApiError);
    expect(error).toMatchObject({ code: "cloudflare_unavailable", status: 500, attempts: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([188, 375]);
  });

  it("succeeds when a later try works", async () => {
    const { client, fetchMock } = setup(fail(500, []), fail(500, []), ok([]));
    await expect(client.listZones()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("surfaces a persistent 429 as rate_limited after 3 tries", async () => {
    const { client, fetchMock } = setup(fail(429, []), fail(429, []), fail(429, []));
    await expect(client.listZones()).rejects.toMatchObject({ code: "rate_limited", attempts: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries network failures, then reports cloudflare_unreachable", async () => {
    const { client, fetchMock } = setup(new TypeError("fail"), new TypeError("fail"), new TypeError("fail"));
    await expect(client.verifyToken()).rejects.toMatchObject({ code: "cloudflare_unreachable", status: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 403, 404])("does not retry a %i", async (status) => {
    const { client, fetchMock, sleep } = setup(fail(status, [{ code: 1, message: "nope" }]));
    await expect(client.listZones()).rejects.toBeInstanceOf(CfApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("error mapping", () => {
  it("403 maps to missing_permission and names the permissions the operation needs (E12)", async () => {
    const { client } = setup(fail(403, [{ code: 10000, message: "Authentication error" }]));
    const error = (await client.setEch("z1", "off").catch((e: unknown) => e)) as CfApiError;
    expect(error.isMissingPermission).toBe(true);
    expect(error.missingPermissions).toEqual([PERMISSIONS.zoneSettingsEdit]);
    expect(error.toApiError()).toEqual({
      code: "missing_permission",
      message: "Authentication error",
      hint: expect.stringContaining("Zone > Zone Settings > Edit"),
    });
  });

  it("lists every permission a Workers custom domain change needs", async () => {
    const { client } = setup(fail(403, [{ code: 10000, message: "Authentication error" }]));
    const error = (await client.putWorkersDomain({ hostname: "a.b.org", service: "relay", zoneId: "z" }).catch((e: unknown) => e)) as CfApiError;
    expect(error.missingPermissions).toEqual([
      PERMISSIONS.workersScriptsEdit,
      PERMISSIONS.workersRoutesEdit,
      PERMISSIONS.dnsEdit,
    ]);
  });

  it("401 and 'invalid token' 403 map to invalid_token", async () => {
    const a = setup(fail(401, [{ code: 1000, message: "Invalid API Token" }]));
    await expect(a.client.verifyToken()).rejects.toMatchObject({ code: "invalid_token" });
    const b = setup(fail(403, [{ code: 9109, message: "Invalid access token" }]));
    await expect(b.client.listZones()).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("404 maps to not_found and other 4xx to cloudflare_error", async () => {
    await expect(setup(fail(404, [])).client.deleteWorkersDomain("x")).rejects.toMatchObject({ code: "not_found" });
    await expect(setup(fail(400, [{ code: 1, message: "bad" }])).client.listZones()).rejects.toMatchObject({
      code: "cloudflare_error",
      message: "bad",
    });
  });

  it("maps an existing-record / existing-attachment answer to conflict, without retrying", async () => {
    for (const response of [
      fail(409, [{ code: 100117, message: "Hostname already exists" }]),
      fail(400, [{ code: 100117, message: "Hostname 'a.b.org' already has externally managed DNS records (A, AAAA, or CNAME)" }]),
      fail(400, [{ code: 1, message: "This hostname is already in use by another Worker" }]),
    ]) {
      const { client, fetchMock, sleep } = setup(response);
      const error = (await client.putWorkersDomain({ hostname: "a.b.org", service: "relay", zoneId: "z" }).catch((e: unknown) => e)) as CfApiError;
      expect(error).toMatchObject({ code: "conflict" });
      expect(error.toApiError().hint).toContain("already exists");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });

  it("success:false on a 200 is an error", async () => {
    const { client } = setup(Response.json({ success: false, errors: [{ code: 5, message: "no" }], result: null }));
    await expect(client.listZones()).rejects.toMatchObject({ code: "cloudflare_error", message: "no" });
  });

  it("a malformed result or non-JSON body is unexpected_response", async () => {
    await expect(setup(ok([{ nope: 1 }])).client.listZones()).rejects.toMatchObject({ code: "unexpected_response" });
    await expect(setup(new Response("<html>", { status: 200 })).client.verifyToken()).rejects.toMatchObject({
      code: "unexpected_response",
    });
  });

  it("never leaks the token in errors", async () => {
    const { client } = setup(fail(403, [{ code: 10000, message: "Authentication error" }]));
    const error = (await client.listZones().catch((e: unknown) => e)) as CfApiError;
    const dump = JSON.stringify({ ...error, message: error.message, api: error.toApiError(), stack: error.stack });
    expect(dump).not.toContain(TOKEN);
  });
});
