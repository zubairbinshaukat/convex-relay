import { describe, expect, it } from "vitest";
import { handle, isValidationPath, VALIDATION_PATH_PREFIXES, type Resolve } from "../src/index.js";

const CLOUD = { origin: "https://gallant-civet-568.convex.cloud" };

function mockFetch() {
  const calls: Request[] = [];
  return { calls, fetch: async (req: Request) => (calls.push(req), new Response("edge")) };
}

const routed: Resolve = async (host) => (host === "app.proxy.customer-example.dev" ? CLOUD : null);

describe("custom hostname traffic (Mode B)", () => {
  it("resolves by the custom hostname the request was addressed to", async () => {
    const { calls, fetch } = mockFetch();
    await handle(new Request("https://app.proxy.customer-example.dev/api/sync"), routed, { fetch });
    expect(calls[0]!.url).toBe("https://gallant-civet-568.convex.cloud/api/sync");
  });

  it("limits passthrough to hosts accepted by passthroughHost", async () => {
    const { calls, fetch } = mockFetch();
    const options = { fetch, passthroughUnknown: true, passthroughHost: (h: string) => h.endsWith("host-zone-example.dev") };
    const own = new Request("https://www.host-zone-example.dev/");
    expect((await handle(own, routed, options)).status).toBe(200);
    expect(calls[0]).toBe(own);
    const custom = await handle(new Request("https://gone.proxy.customer-example.dev/"), routed, options);
    expect(custom.status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it("passthroughHost has no effect while passthroughUnknown is off", async () => {
    const { calls, fetch } = mockFetch();
    const res = await handle(new Request("https://www.host-zone-example.dev/"), routed, { fetch, passthroughHost: () => true });
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("validation paths", () => {
  it("lists exactly the three paths Cloudflare documents", () => {
    expect([...VALIDATION_PATH_PREFIXES]).toEqual([
      "/.well-known/pki-validation/",
      "/.well-known/acme-challenge/",
      "/.well-known/cf-custom-hostname-challenge/",
    ]);
  });

  it("matches the path prefix only", () => {
    expect(isValidationPath("/.well-known/pki-validation/abc.txt")).toBe(true);
    expect(isValidationPath("/.well-known/pki-validation")).toBe(false);
    expect(isValidationPath("/x/.well-known/pki-validation/abc.txt")).toBe(false);
    expect(isValidationPath("/.well-known/security.txt")).toBe(false);
  });

  it("hands the original request to fetch without resolving the host", async () => {
    const { calls, fetch } = mockFetch();
    let resolved = 0;
    const req = new Request("https://app.proxy.customer-example.dev/.well-known/acme-challenge/t");
    const res = await handle(req, async () => (resolved++, CLOUD), { fetch });
    expect(await res.text()).toBe("edge");
    expect(calls[0]).toBe(req);
    expect(resolved).toBe(0);
  });
});
