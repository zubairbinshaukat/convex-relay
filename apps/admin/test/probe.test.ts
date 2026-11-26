import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROBE_TIMEOUT_MS, probeOrigin } from "../src/probe.js";
import { call, createSession, json, resetDb } from "./helpers.js";

let cookie: string;
beforeEach(async () => {
  await resetDb();
  cookie = await createSession();
});

/** A fetch that answers per URL; any URL not listed is a test failure (it must never be requested). */
function fetchFor(answers: Record<string, Response | Error>) {
  return vi.fn<typeof fetch>(async (input) => {
    const answer = answers[String(input)];
    if (!answer) throw new Error(`unexpected fetch: ${String(input)}`);
    if (answer instanceof Error) throw answer;
    return answer.clone();
  });
}

const probe = (target: unknown, fetchMock: typeof fetch) => call("/api/probe", { body: { target }, cookie, deps: { fetch: fetchMock } });
const okVersion = () => new Response("1.2.3", { status: 200 });

describe("POST /api/probe", () => {
  const cloud = "https://gallant-civet-568.convex.cloud/version";
  const site = "https://gallant-civet-568.convex.site/version";

  it.each([
    ["a deployment name", "gallant-civet-568"],
    ["a .convex.cloud URL", "https://gallant-civet-568.convex.cloud"],
    ["a .convex.cloud URL with a trailing slash", "https://gallant-civet-568.convex.cloud/"],
    ["a .convex.site URL", "https://gallant-civet-568.convex.site"],
    ["surrounding whitespace and upper case", "  Gallant-Civet-568  "],
  ])("accepts %s and probes both derived URLs", async (_label, target) => {
    const fetchMock = fetchFor({ [cloud]: okVersion(), [site]: okVersion() });
    const res = await probe(target, fetchMock);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      deployment: "gallant-civet-568",
      cloud: { url: cloud, ok: true, status: 200, error: null },
      site: { url: site, ok: true, status: 200, error: null },
    });
    expect(fetchMock.mock.calls.map((c) => String(c[0])).sort()).toEqual([cloud, site]);
  });

  it("sends GET with redirects disabled and a 5 s timeout signal", async () => {
    const fetchMock = fetchFor({ [cloud]: okVersion(), [site]: okVersion() });
    await probe("gallant-civet-568", fetchMock);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({ method: "GET", redirect: "manual" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(PROBE_TIMEOUT_MS).toBe(5000);
  });

  it("reports each side independently: one up, one down", async () => {
    const fetchMock = fetchFor({ [cloud]: okVersion(), [site]: new Response("nope", { status: 404 }) });
    const body = await json<{ cloud: unknown; site: unknown }>(await probe("gallant-civet-568", fetchMock));
    expect(body.cloud).toMatchObject({ ok: true, status: 200 });
    expect(body.site).toEqual({ url: site, ok: false, status: 404, error: null });
  });

  it("reports network failures and timeouts without failing the request", async () => {
    const fetchMock = fetchFor({ [cloud]: new TypeError("connect failed"), [site]: new DOMException("timed out", "TimeoutError") });
    const res = await probe("gallant-civet-568", fetchMock);
    expect(res.status).toBe(200);
    const body = await json<{ cloud: unknown; site: unknown }>(res);
    expect(body.cloud).toEqual({ url: cloud, ok: false, status: null, error: "network_error" });
    expect(body.site).toEqual({ url: site, ok: false, status: null, error: "timeout" });
  });

  it("does not follow redirects: a 3xx is reported, its Location is never requested", async () => {
    const fetchMock = fetchFor({
      [cloud]: new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
      [site]: okVersion(),
    });
    const body = await json<{ cloud: unknown }>(await probe("gallant-civet-568", fetchMock));
    expect(body.cloud).toEqual({ url: cloud, ok: false, status: 302, error: "redirect" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("enforces the timeout against a fetch that never answers", async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    expect(await probeOrigin("https://gallant-civet-568.convex.cloud", hang, 20)).toEqual({
      url: cloud,
      ok: false,
      status: null,
      error: "timeout",
    });
  });

  describe("rejects anything that is not a Convex deployment (E5, SSRF)", () => {
    it.each([
      "https://evil.com",
      "https://evil.com/x.convex.cloud",
      "https://x.convex.cloud.evil.com",
      "https://x.convex.cloud@evil.com",
      "https://evil.com#.convex.cloud",
      "https://evil.com?.convex.cloud",
      "https://user:pw@x.convex.cloud",
      "https://x.convex.cloud:8443",
      "https://x.convex.cloud/version",
      "https://x.convex.cloud/?a=b",
      "https://a.b.convex.cloud",
      "https://convex.cloud",
      "https://dashboard.convex.dev",
      "http://x.convex.cloud",
      "http://x.convex.site",
      "ftp://x.convex.cloud",
      "//x.convex.cloud",
      "x.convex.cloud",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://169.254.169.254/latest/meta-data",
      "http://localhost:8787",
      "https://[::1]",
      "../etc/passwd",
      "name/with/slash",
      "name:8080",
      "-bad-",
      "has space",
      "under_score",
      "a".repeat(64),
      "",
      "   ",
    ])("%j -> 400 invalid_target and no fetch", async (target) => {
      const fetchMock = fetchFor({});
      const res = await probe(target, fetchMock);
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        error: { code: "invalid_target", message: expect.any(String), hint: expect.stringContaining("gallant-civet-568") },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a body that is not { target: string }", async () => {
      const fetchMock = fetchFor({});
      for (const body of [{}, { target: 5 }, { target: ["a"] }, { target: "x", url: "https://evil.com" }, "str"]) {
        const res = await call("/api/probe", { body, cookie, deps: { fetch: fetchMock } });
        expect(res.status).toBe(400);
        expect((await json<{ error: { code: string } }>(res)).error.code).toBe("invalid_request");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("probeOrigin itself refuses origins outside the allow-list", async () => {
      const fetchMock = fetchFor({});
      for (const origin of ["https://evil.com", "https://x.convex.cloud.evil.com", "http://x.convex.cloud", "https://x.convex.cloud/path"]) {
        await expect(probeOrigin(origin, fetchMock)).rejects.toThrow(/non-Convex/);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
