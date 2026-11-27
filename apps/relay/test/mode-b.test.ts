import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker, { zonePredicate } from "../src/index.js";

/*
 * Mode B (Cloudflare for SaaS): the relay receives requests whose Host is an EXTERNAL hostname (a customer-owned
 * name that CNAMEs to the host zone), through a Workers route on the host zone. The relay resolves by Host from KV
 * exactly as for Mode A, so these tests pin down that the Host of a custom hostname is all it needs, what happens
 * to unknown custom hostnames on a catch-all route, and the validation paths Cloudflare needs untouched.
 */

let n = 0;
const freshHost = () => `app${++n}.proxy.customer-example.dev`;
const seed = (host: string, target = "https://gallant-civet-568.convex.cloud") => env.RELAY_ROUTES.put(host, JSON.stringify({ target, v: 1 }));

let upstream: MockInstance<typeof fetch>;
beforeEach(() => {
  upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("upstream"));
});
afterEach(() => vi.restoreAllMocks());

describe("relay on a custom hostname (Mode B)", () => {
  it("routes a hostname outside the host zone by its Host, keeping path, query and method", async () => {
    const host = freshHost();
    await seed(host);
    const res = await worker.fetch(new Request(`https://${host}/api/1.0/query?x=1`, { method: "POST", body: "{}" }), env);
    expect(res.headers.get("x-relay")).toBe("1");
    const sent = upstream.mock.calls[0]![0] as Request;
    expect(sent.url).toBe("https://gallant-civet-568.convex.cloud/api/1.0/query?x=1");
    expect(sent.method).toBe("POST");
  });

  it("routes the .site hostname of an external domain to the .convex.site origin", async () => {
    const host = `app${++n}-site.proxy.customer-example.dev`;
    await seed(host, "https://gallant-civet-568.convex.site");
    await worker.fetch(new Request(`https://${host}/stripe/webhook`, { method: "POST", body: "x" }), env);
    expect((upstream.mock.calls[0]![0] as Request).url).toBe("https://gallant-civet-568.convex.site/stripe/webhook");
  });

  it("answers /_relay/health for a custom hostname (what the admin check fetches)", async () => {
    const host = freshHost();
    await seed(host);
    const res = await worker.fetch(new Request(`https://${host}/_relay/health`), env);
    expect(await res.json()).toEqual({ ok: true, host, routed: true });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reports routed:false for a custom hostname whose route is disabled (removed from KV)", async () => {
    const host = freshHost();
    const res = await worker.fetch(new Request(`https://${host}/_relay/health`), env);
    expect(await res.json()).toEqual({ ok: true, host, routed: false });
  });

  it("forwards a WebSocket upgrade arriving on a custom hostname", async () => {
    const host = freshHost();
    await seed(host);
    await worker.fetch(new Request(`https://${host}/api/sync`, { headers: { upgrade: "websocket", connection: "Upgrade" } }), env);
    const sent = upstream.mock.calls[0]![0] as Request;
    expect(sent.headers.get("upgrade")).toBe("websocket");
  });

  it("is case-insensitive about the Host of the custom hostname (URL parsing lower-cases it)", async () => {
    const host = freshHost();
    await seed(host);
    const res = await worker.fetch(new Request(`https://${host.toUpperCase()}/x`), env);
    expect(res.headers.get("x-relay")).toBe("1");
  });
});

describe("unknown hosts on a catch-all route (PASSTHROUGH_ZONE)", () => {
  const passthrough = { ...env, PASSTHROUGH_UNKNOWN: "true", PASSTHROUGH_ZONE: "host-zone-example.dev" };

  it("passes the host zone's own hosts through", async () => {
    const req = new Request("https://www.host-zone-example.dev/page");
    const res = await worker.fetch(req, passthrough);
    expect(await res.text()).toBe("upstream");
    expect(upstream.mock.calls[0]![0]).toBe(req);
  });

  it("passes the bare host zone through", async () => {
    await worker.fetch(new Request("https://host-zone-example.dev/"), passthrough);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("answers 404 unknown_host for an unknown CUSTOM hostname instead of sending it to the placeholder origin (E18)", async () => {
    const res = await worker.fetch(new Request(`https://${freshHost()}/`), passthrough);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_host" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not treat a lookalike as inside the zone", async () => {
    const res = await worker.fetch(new Request("https://evilhost-zone-example.dev/"), passthrough);
    expect(res.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("still routes known custom hostnames while passthrough is on", async () => {
    const host = freshHost();
    await seed(host);
    const res = await worker.fetch(new Request(`https://${host}/x`), passthrough);
    expect(res.headers.get("x-relay")).toBe("1");
  });

  it("without PASSTHROUGH_ZONE the old behaviour stays: every unknown host passes through", async () => {
    const res = await worker.fetch(new Request(`https://${freshHost()}/`), { ...env, PASSTHROUGH_UNKNOWN: "true", PASSTHROUGH_ZONE: "" });
    expect(await res.text()).toBe("upstream");
  });

  it("PASSTHROUGH_ZONE alone (passthrough off) passes nothing", async () => {
    const res = await worker.fetch(new Request("https://www.host-zone-example.dev/"), { ...env, PASSTHROUGH_UNKNOWN: "false", PASSTHROUGH_ZONE: "host-zone-example.dev" });
    expect(res.status).toBe(404);
  });
});

describe("certificate and hostname validation paths", () => {
  it.each([
    "/.well-known/pki-validation/ca3-0052344e54074d9693e89e27486692d6.txt",
    "/.well-known/acme-challenge/token123",
    "/.well-known/cf-custom-hostname-challenge/0d89c70d-ad9f-4843-b99f-6cc0252067e9",
  ])("passes %s through untouched, even for a hostname that is in KV", async (path) => {
    const host = freshHost();
    await seed(host);
    const req = new Request(`https://${host}${path}`);
    const res = await worker.fetch(req, env);
    expect(await res.text()).toBe("upstream");
    // The very same request object: nothing rewritten to Convex, nothing added.
    expect(upstream.mock.calls[0]![0]).toBe(req);
    expect(res.headers.get("x-relay")).toBeNull();
  });

  it("passes them through for unknown hosts too, with passthrough off", async () => {
    const req = new Request(`https://${freshHost()}/.well-known/pki-validation/x.txt`);
    await worker.fetch(req, env);
    expect(upstream.mock.calls[0]![0]).toBe(req);
  });

  it("does not pass other /.well-known paths through (Convex may serve them)", async () => {
    const host = freshHost();
    await seed(host);
    await worker.fetch(new Request(`https://${host}/.well-known/apple-app-site-association`), env);
    expect((upstream.mock.calls[0]![0] as Request).url).toBe("https://gallant-civet-568.convex.cloud/.well-known/apple-app-site-association");
  });
});

describe("zonePredicate", () => {
  it("is undefined for an empty or blank value", () => {
    expect(zonePredicate(undefined)).toBeUndefined();
    expect(zonePredicate("")).toBeUndefined();
    expect(zonePredicate(" , ")).toBeUndefined();
  });

  it("accepts several zones, ignores case, spaces and stray dots", () => {
    const inside = zonePredicate(" A.example , .B.example. ")!;
    expect(inside("a.example")).toBe(true);
    expect(inside("x.y.b.example")).toBe(true);
    expect(inside("xb.example")).toBe(false);
    expect(inside("c.example")).toBe(false);
  });
});
