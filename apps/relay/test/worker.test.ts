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
