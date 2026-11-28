import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.js";

// The Worker module keeps a module-level cache, so every test uses its own hostname.
let n = 0;
const freshHost = () => `t${++n}.proxy.example.org`;

const seed = (host: string, target = "https://gallant-civet-568.convex.cloud") =>
  env.RELAY_ROUTES.put(host, JSON.stringify({ target, v: 1 }));

let upstream: MockInstance<typeof fetch>;

beforeEach(() => {
  upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response("This Convex deployment is running"));
});
afterEach(() => vi.restoreAllMocks());

describe("relay Worker with a real (simulated) KV binding", () => {
  it("ships with passthrough off (wrangler.toml var)", () => {
    expect(env.PASSTHROUGH_UNKNOWN).toBe("false");
  });

  it("routes a KV-registered host to its Convex target", async () => {
    const host = freshHost();
    await seed(host);
    const res = await worker.fetch(new Request(`https://${host}/api/x?a=1`, { method: "POST", body: "{}" }), env);

    expect(await res.text()).toBe("This Convex deployment is running");
    expect(res.headers.get("x-relay")).toBe("1");
    const sent = upstream.mock.calls[0]![0] as Request;
    expect(sent.url).toBe("https://gallant-civet-568.convex.cloud/api/x?a=1");
    expect(sent.method).toBe("POST");
  });

  it("404 unknown_host for hosts not in KV", async () => {
    const res = await worker.fetch(new Request(`https://${freshHost()}/`), env);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_host" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not forward when KV holds a non-Convex target", async () => {
    const host = freshHost();
    await seed(host, "https://example.com");
    const res = await worker.fetch(new Request(`https://${host}/`), env);
    expect(res.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("passes unknown hosts through when PASSTHROUGH_UNKNOWN is true", async () => {
    const host = freshHost();
    const req = new Request(`https://${host}/page`);
    const res = await worker.fetch(req, { ...env, PASSTHROUGH_UNKNOWN: "true" });
    expect(res.status).toBe(200);
    expect(upstream.mock.calls[0]![0]).toBe(req);
  });

  it("answers /_relay/health from KV state without forwarding", async () => {
    const host = freshHost();
    await seed(host);
    const res = await worker.fetch(new Request(`https://${host}/_relay/health`), env);
    expect(await res.json()).toEqual({ ok: true, host, routed: true });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("serves repeat requests from the module cache instead of KV", async () => {
    const host = freshHost();
    await seed(host);
    const get = vi.spyOn(env.RELAY_ROUTES, "get");
    await worker.fetch(new Request(`https://${host}/a`), env);
    await worker.fetch(new Request(`https://${host}/b`), env);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("forwards a WebSocket upgrade request with Upgrade intact", async () => {
    const host = freshHost();
    await seed(host);
    await worker.fetch(
      new Request(`https://${host}/api/sync`, {
        headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13" },
      }),
      env,
    );
    const sent = upstream.mock.calls[0]![0] as Request;
    expect(sent.headers.get("upgrade")).toBe("websocket");
    expect(sent.url).toBe("https://gallant-civet-568.convex.cloud/api/sync");
  });
});

describe("CLIENT_IP_SECRETS (opt-in real client IP)", () => {
  const SECRET = "relay-secret-0123456789";
  const UPSTREAM = "gallant-civet-568.convex.cloud";
  const cfg = (paths = ["/quota-token", "/contact"]) => JSON.stringify({ [UPSTREAM]: { secret: SECRET, paths } });
  const withCfg = (raw: string | null) => ({ ...env, ...(raw === null ? {} : { CLIENT_IP_SECRETS: raw }) });
  const sentRequest = () => upstream.mock.calls[0]![0] as Request;
  const call = async (path: string, init: RequestInit, raw: string | null = cfg()) => {
    const host = freshHost();
    await seed(host);
    return worker.fetch(new Request(`https://${host}${path}`, init), withCfg(raw));
  };

  it("opted-in host and path get the real IP and the secret, with redirect manual", async () => {
    await call("/quota-token", { headers: { "cf-connecting-ip": "203.0.113.9" } });
    const sent = sentRequest();
    expect(sent.headers.get("x-qs-client-ip")).toBe("203.0.113.9");
    expect(sent.headers.get("x-qs-relay-secret")).toBe(SECRET);
    expect(sent.redirect).toBe("manual");
  });

  it("forged client x-qs-* headers are replaced on an opted-in request, or removed when no IP is known", async () => {
    await call("/contact", { headers: { "cf-connecting-ip": "203.0.113.9", "x-qs-client-ip": "6.6.6.6", "x-qs-relay-secret": "forged" } });
    expect(sentRequest().headers.get("x-qs-client-ip")).toBe("203.0.113.9");
    expect(sentRequest().headers.get("x-qs-relay-secret")).toBe(SECRET);

    upstream.mockClear();
    await call("/contact", { headers: { "x-qs-client-ip": "6.6.6.6", "x-qs-relay-secret": "forged" } });
    expect(sentRequest().headers.get("x-qs-client-ip")).toBeNull();
    expect(sentRequest().headers.get("x-qs-relay-secret")).toBeNull();
  });

  it("no visitor IP: no secret is sent", async () => {
    await call("/quota-token", {});
    const sent = sentRequest();
    expect(sent.headers.get("x-qs-relay-secret")).toBeNull();
    expect(sent.headers.get("x-qs-client-ip")).toBeNull();
    expect(JSON.stringify([...sent.headers])).not.toContain(SECRET);
  });

  it("a Class E pseudo IPv4 is replaced by cf-connecting-ipv6 when present, kept when not", async () => {
    await call("/quota-token", { headers: { "cf-connecting-ip": "240.1.2.3", "cf-connecting-ipv6": "2001:db8::7" } });
    expect(sentRequest().headers.get("x-qs-client-ip")).toBe("2001:db8::7");

    upstream.mockClear();
    await call("/quota-token", { headers: { "cf-connecting-ip": "240.1.2.3" } });
    expect(sentRequest().headers.get("x-qs-client-ip")).toBe("240.1.2.3");

    upstream.mockClear();
    await call("/quota-token", { headers: { "cf-connecting-ip": "198.51.100.4", "cf-connecting-ipv6": "2001:db8::7" } });
    expect(sentRequest().headers.get("x-qs-client-ip")).toBe("198.51.100.4");
  });

  it("WebSocket upgrades are not decorated, even on a listed path", async () => {
    await call("/quota-token", { headers: { upgrade: "websocket", connection: "Upgrade", "cf-connecting-ip": "203.0.113.9" } });
    const sent = sentRequest();
    expect(sent.headers.get("x-qs-relay-secret")).toBeNull();
    expect(sent.headers.get("x-qs-client-ip")).toBeNull();
    expect(sent.headers.get("upgrade")).toBe("websocket");
    expect(sent.redirect).toBe("follow");
  });

  it("an unlisted path is not decorated and keeps the default redirect", async () => {
    await call("/api/query", { method: "POST", body: "{}", headers: { "cf-connecting-ip": "203.0.113.9" } });
    const sent = sentRequest();
    expect(sent.headers.get("x-qs-relay-secret")).toBeNull();
    expect(sent.headers.get("x-qs-client-ip")).toBeNull();
    expect(sent.redirect).toBe("follow");
  });

  it("REGRESSION: a host not in the map is forwarded as without the feature, secret nowhere", async () => {
    const init = { method: "POST", body: "{}", headers: { authorization: "Bearer t", "cf-connecting-ip": "203.0.113.9", "x-qs-client-ip": "6.6.6.6", "x-qs-relay-secret": "client-owned" } };
    const other = JSON.stringify({ "someone-else-123.convex.site": { secret: SECRET, paths: ["/quota-token"] } });
    const outbound: Array<{ url: string; method: string; redirect: string; headers: Array<[string, string]> }> = [];
    for (const raw of [null, "", other, cfg(["/something-else"])]) {
      upstream.mockClear();
      const res = await call("/quota-token", init, raw);
      const sent = sentRequest();
      outbound.push({ url: sent.url, method: sent.method, redirect: sent.redirect, headers: [...sent.headers].sort(([a], [b]) => a.localeCompare(b)) });
      expect(await res.text()).toBe("This Convex deployment is running");
      expect(JSON.stringify([...sent.headers])).not.toContain(SECRET);
      expect(sent.headers.get("x-qs-client-ip")).toBe("6.6.6.6"); // client-owned headers untouched for non-opted-in
      expect(sent.headers.get("x-qs-relay-secret")).toBe("client-owned");
    }
    for (const o of outbound) expect(o).toEqual(outbound[0]);
    expect(outbound[0]!.redirect).toBe("follow");
    expect(outbound[0]!.url).toBe("https://gallant-civet-568.convex.cloud/quota-token");
    expect(outbound[0]!.headers.map(([k]) => k)).toEqual(["authorization", "cf-connecting-ip", "content-type", "x-qs-client-ip", "x-qs-relay-secret"]);
  });

  it("invalid or unusable JSON turns the feature off", async () => {
    for (const raw of ["not json", "[]", "null", "42", '{"gallant-civet-568.convex.cloud":"x"}', JSON.stringify({ [UPSTREAM]: { secret: "", paths: ["/quota-token"] } }), JSON.stringify({ [UPSTREAM]: { secret: SECRET, paths: [] } }), JSON.stringify({ [UPSTREAM]: { secret: "has space", paths: ["/quota-token"] } })]) {
      upstream.mockClear();
      await call("/quota-token", { headers: { "cf-connecting-ip": "203.0.113.9" } }, raw);
      const sent = sentRequest();
      expect(sent.headers.get("x-qs-relay-secret")).toBeNull();
      expect(sent.redirect).toBe("follow");
    }
  });

  it("re-parses when the secret text changes (cached by raw string)", async () => {
    await call("/quota-token", { headers: { "cf-connecting-ip": "203.0.113.9" } }, cfg());
    expect(sentRequest().headers.get("x-qs-relay-secret")).toBe(SECRET);
    upstream.mockClear();
    await call("/quota-token", { headers: { "cf-connecting-ip": "203.0.113.9" } }, null);
    expect(sentRequest().headers.get("x-qs-relay-secret")).toBeNull();
  });
});
