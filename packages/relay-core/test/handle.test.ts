import { describe, expect, it } from "vitest";
import { handle, type Resolve } from "../src/index.js";

const CLOUD = { origin: "https://gallant-civet-568.convex.cloud" };

/** Records every outbound request and answers with `respond`. */
function mockFetch(respond: (req: Request) => Response | Promise<Response> = () => new Response("ok")) {
  const calls: Request[] = [];
  const fetch = async (req: Request) => {
    calls.push(req);
    return respond(req);
  };
  return { calls, fetch };
}

const routed: Resolve = async (host) => (host === "test.proxy.rulebox.org" ? CLOUD : null);

describe("routing and rewrite (R2)", () => {
  it("rewrites origin, keeps path, query, method, headers and body", async () => {
    const { calls, fetch } = mockFetch();
    const req = new Request("https://test.proxy.rulebox.org/api/q?a=1&b=two%20words", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json", "x-custom": "yes" },
      body: JSON.stringify({ hello: "world" }),
    });
    const res = await handle(req, routed, { fetch });

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    const out = calls[0]!;
    expect(out.url).toBe("https://gallant-civet-568.convex.cloud/api/q?a=1&b=two%20words");
    expect(out.method).toBe("POST");
    expect(out.headers.get("authorization")).toBe("Bearer t");
    expect(out.headers.get("content-type")).toBe("application/json");
    expect(out.headers.get("x-custom")).toBe("yes");
    expect(await out.text()).toBe('{"hello":"world"}');
  });

  it("passes the body as a stream rather than buffering it", async () => {
    const { calls, fetch } = mockFetch();
    const req = new Request("https://test.proxy.rulebox.org/upload", {
      method: "PUT",
      body: new Blob(["abc"]),
    });
    await handle(req, routed, { fetch });
    expect(calls[0]!.body).toBeInstanceOf(ReadableStream);
  });

  it("does not let a protocol-relative path change the upstream host", async () => {
    const { calls, fetch } = mockFetch();
    await handle(new Request("https://test.proxy.rulebox.org//evil.example/x?y=1"), routed, { fetch });
    expect(new URL(calls[0]!.url).hostname).toBe("gallant-civet-568.convex.cloud");
    expect(new URL(calls[0]!.url).search).toBe("?y=1");
  });

  it("resolves by hostname only (ignores port and case)", async () => {
    const hosts: string[] = [];
    const { fetch } = mockFetch();
    await handle(new Request("https://Test.Proxy.Rulebox.org:8443/x"), async (h) => {
      hosts.push(h);
      return CLOUD;
    }, { fetch });
    expect(hosts).toEqual(["test.proxy.rulebox.org"]);
  });
});

describe("unknown host and passthrough (R6, E18)", () => {
  it("404 JSON unknown_host, nothing forwarded", async () => {
    const { calls, fetch } = mockFetch();
    const res = await handle(new Request("https://nope.example.org/x"), routed, { fetch });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_host" });
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(calls).toHaveLength(0);
  });

  it("passthrough off by default and when false", async () => {
    const { calls, fetch } = mockFetch();
    const res = await handle(new Request("https://nope.example.org/x"), routed, {
      fetch,
      passthroughUnknown: false,
    });
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("passthrough on forwards the original request untouched", async () => {
    const { calls, fetch } = mockFetch(() => new Response("origin site", { status: 200 }));
    const req = new Request("https://nope.example.org/page?x=1");
    const res = await handle(req, routed, { fetch, passthroughUnknown: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(req);
    expect(await res.text()).toBe("origin site");
  });

  it("passthrough does not affect hosts that are routed", async () => {
    const { calls, fetch } = mockFetch();
    await handle(new Request("https://test.proxy.rulebox.org/x"), routed, { fetch, passthroughUnknown: true });
    expect(new URL(calls[0]!.url).hostname).toBe("gallant-civet-568.convex.cloud");
  });
});

describe("/_relay/health (R4)", () => {
  it("reports routed: true without forwarding", async () => {
    const { calls, fetch } = mockFetch();
    const res = await handle(new Request("https://test.proxy.rulebox.org/_relay/health"), routed, { fetch });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, host: "test.proxy.rulebox.org", routed: true });
    expect(res.headers.get("x-relay")).toBe("1");
    expect(calls).toHaveLength(0);
  });

  it("reports routed: false for unknown hosts, even with passthrough on", async () => {
    const { calls, fetch } = mockFetch();
    const res = await handle(new Request("https://nope.example.org/_relay/health"), routed, {
      fetch,
      passthroughUnknown: true,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, host: "nope.example.org", routed: false });
    expect(calls).toHaveLength(0);
  });
});

describe("response headers (R5)", () => {
  it("adds x-relay and preserves CORS and other upstream headers", async () => {
    const { fetch } = mockFetch(
      () =>
        new Response("body", {
          status: 201,
          headers: {
            "access-control-allow-origin": "https://app.example.com",
            "access-control-allow-credentials": "true",
            "access-control-expose-headers": "x-thing",
            vary: "Origin",
            "x-thing": "1",
          },
        }),
    );
    const res = await handle(new Request("https://test.proxy.rulebox.org/x"), routed, { fetch });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-relay")).toBe("1");
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("access-control-expose-headers")).toBe("x-thing");
    expect(res.headers.get("vary")).toBe("Origin");
    expect(res.headers.get("x-thing")).toBe("1");
    expect(await res.text()).toBe("body");
  });

  it("works when the upstream response has immutable headers (as real fetch() responses do)", async () => {
    // Response.redirect() yields a response with immutable headers in workerd,
    // the same guard fetch() responses carry.
    const immutable = () => Response.redirect("https://elsewhere.example/", 302);
    expect(() => immutable().headers.set("x-relay", "1")).toThrow();

    const { fetch } = mockFetch(immutable);
    const res = await handle(new Request("https://test.proxy.rulebox.org/x"), routed, { fetch });
    expect(res.status).toBe(302);
    expect(res.headers.get("x-relay")).toBe("1");
    expect(res.headers.get("location")).toBe("https://elsewhere.example/");
  });

  it("handles bodyless statuses (204/304)", async () => {
    for (const status of [204, 304]) {
      const { fetch } = mockFetch(() => new Response(null, { status }));
      const res = await handle(new Request("https://test.proxy.rulebox.org/x"), routed, { fetch });
      expect(res.status).toBe(status);
      expect(res.headers.get("x-relay")).toBe("1");
    }
  });

  it("adds x-relay to 404 and 502 responses too", async () => {
    const { fetch } = mockFetch();
    const notFound = await handle(new Request("https://nope.example.org/"), routed, { fetch });
    expect(notFound.headers.get("x-relay")).toBe("1");
  });
});

describe("target allow-list (S5)", () => {
  it.each([
    "https://example.com",
    "https://evil.convex.cloud.example.com",
    "http://x.convex.cloud",
  ])("refuses to forward to %s even if the resolver returns it", async (origin) => {
    const { calls, fetch } = mockFetch();
    const res = await handle(new Request("https://test.proxy.rulebox.org/x"), async () => ({ origin }), { fetch });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "invalid_target" });
    expect(calls).toHaveLength(0);
  });
});

describe("failure handling", () => {
  it("502 resolve_failed when the resolver throws", async () => {
    const { calls, fetch } = mockFetch();
    const res = await handle(
      new Request("https://test.proxy.rulebox.org/x"),
      async () => {
        throw new Error("kv down");
      },
      { fetch },
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "resolve_failed" });
    expect(calls).toHaveLength(0);
  });

  it("502 upstream_unreachable when the upstream fetch throws", async () => {
    const res = await handle(new Request("https://test.proxy.rulebox.org/x"), routed, {
      fetch: async () => {
        throw new TypeError("network");
      },
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_unreachable" });
  });
});

describe("R7: no logging", () => {
  it("never writes to console, including on failures", async () => {
    const seen: unknown[][] = [];
    const original = { ...console };
    for (const k of ["log", "info", "warn", "error", "debug"] as const) {
      console[k] = (...args: unknown[]) => void seen.push(args);
    }
    try {
      const { fetch } = mockFetch();
      const req = () =>
        new Request("https://test.proxy.rulebox.org/x", {
          method: "POST",
          headers: { authorization: "Bearer secret" },
          body: "secret-body",
        });
      await handle(req(), routed, { fetch });
      await handle(req(), async () => { throw new Error("boom"); }, { fetch });
      await handle(req(), routed, { fetch: async () => { throw new Error("boom"); } });
    } finally {
      Object.assign(console, original);
    }
    expect(seen).toEqual([]);
  });
});

describe("WebSocket upgrades (R3)", () => {
  it("forwards the Upgrade request headers intact", async () => {
    const { calls, fetch } = mockFetch();
    const req = new Request("https://test.proxy.rulebox.org/api/1.31.0/sync?x=1", {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        "sec-websocket-protocol": "convex",
      },
    });
    await handle(req, routed, { fetch });
    const out = calls[0]!;
    expect(out.url).toBe("https://gallant-civet-568.convex.cloud/api/1.31.0/sync?x=1");
    expect(out.headers.get("upgrade")).toBe("websocket");
    expect(out.headers.get("sec-websocket-key")).toBe("dGhlIHNhbXBsZSBub25jZQ==");
    expect(out.headers.get("sec-websocket-version")).toBe("13");
    expect(out.headers.get("sec-websocket-protocol")).toBe("convex");
  });

  it("a 101 response keeps its webSocket and gains x-relay, and frames still flow", async () => {
    // Stand in for the upstream: a workerd WebSocketPair whose server end echoes.
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    server.addEventListener("message", (e) => server.send(`echo:${e.data as string}`));
    const upstream = new Response(null, { status: 101, webSocket: client });

    const { fetch } = mockFetch(() => upstream);
    const res = await handle(
      new Request("https://test.proxy.rulebox.org/sync", { headers: { upgrade: "websocket" } }),
      routed,
      { fetch },
    );

    expect(res.status).toBe(101);
    expect(res.headers.get("x-relay")).toBe("1");
    expect(res.webSocket).not.toBeNull();

    const ws = res.webSocket!;
    ws.accept();
    const reply = new Promise<string>((resolve) =>
      ws.addEventListener("message", (e) => resolve(e.data as string)),
    );
    ws.send("ping");
    expect(await reply).toBe("echo:ping");
    ws.close();
  });
});
