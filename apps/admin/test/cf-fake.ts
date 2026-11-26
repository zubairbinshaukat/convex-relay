import { vi } from "vitest";
import { createCfClient, type Deps } from "../src/cloudflare.js";

export interface FakeZone {
  id: string;
  name: string;
  status?: string;
}

export interface FakeCfConfig {
  zones?: FakeZone[];
  /** ECH value per zone id; zones not listed default to "on". */
  ech?: Record<string, "on" | "off">;
  tokenStatus?: string;
}

interface Failure {
  status: number;
  message?: string;
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  authorization: string | null;
}

const ok = (result: unknown): Response => Response.json({ success: true, errors: [], messages: [], result });
const fail = (status: number, message: string): Response =>
  Response.json({ success: false, errors: [{ code: 1000 + status, message }], messages: [], result: null }, { status });

export const FAKE_TOKEN = "test-cf-api-token-not-real";
export const FAKE_ACCOUNT = "acct-test";

/**
 * A fetch-level fake of the Cloudflare API. The real `CfClient` runs against it, so tests cover
 * request building, envelope parsing and error mapping. Nothing here touches the network.
 */
export function fakeCloudflare(config: FakeCfConfig = {}) {
  let zones = [...(config.zones ?? [])];
  const ech = new Map<string, "on" | "off">(Object.entries(config.ech ?? {}));
  const failures = new Map<string, Failure>();
  const calls: RecordedCall[] = [];
  let tokenStatus = config.tokenStatus ?? "active";

  const zoneBody = (z: FakeZone) => ({ id: z.id, name: z.name, status: z.status ?? "active", account: { id: FAKE_ACCOUNT } });

  const fetchFake = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/client\/v4/, "");
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      path,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: headers.get("authorization"),
    });

    const failure = failures.get(`${method} ${path}`);
    if (failure) return fail(failure.status, failure.message ?? "Forced failure");

    if (method === "GET" && path === "/user/tokens/verify") return ok({ id: "tok1", status: tokenStatus });
    if (method === "GET" && path === "/zones") return ok(zones.map(zoneBody));
    if (method === "GET" && path === `/accounts/${FAKE_ACCOUNT}`) return ok({ id: FAKE_ACCOUNT, name: "Test account" });
    if (method === "GET" && path === `/accounts/${FAKE_ACCOUNT}/workers/domains`) return ok([]);

    const zonePath = /^\/zones\/([^/]+)(\/.*)?$/.exec(path);
    if (zonePath) {
      const zone = zones.find((z) => z.id === zonePath[1]);
      if (!zone) return fail(404, "Zone not found");
      const rest = zonePath[2] ?? "";
      if (method === "GET" && rest === "") return ok(zoneBody(zone));
      if (rest === "/settings/ech" && method === "GET") return ok({ id: "ech", value: ech.get(zone.id) ?? "on", editable: true });
      if (rest === "/settings/ech" && method === "PATCH") {
        const value = (JSON.parse(String(init?.body)) as { value: "on" | "off" }).value;
        ech.set(zone.id, value);
        return ok({ id: "ech", value, editable: true });
      }
      if (method === "GET" && (rest === "/dns_records" || rest === "/workers/routes")) return ok([]);
    }
    return fail(404, `Unmocked Cloudflare call: ${method} ${path}`);
  });

  return {
    fetch: fetchFake,
    calls,
    /** Deps to pass to `call(..., { deps })`: the real client, backed by this fake. */
    deps(): Partial<Deps> {
      return { cfClient: (env) => createCfClient(env, { fetch: fetchFake, sleep: async () => {} }) };
    },
    /** Make one exact call fail, e.g. `failOn("GET", "/zones/abc/settings/ech", 403)`. */
    failOn(method: string, path: string, status: number, message?: string): void {
      failures.set(`${method} ${path}`, { status, ...(message === undefined ? {} : { message }) });
    },
    removeZone(id: string): void {
      zones = zones.filter((z) => z.id !== id);
    },
    setTokenStatus(status: string): void {
      tokenStatus = status;
    },
    echOf: (id: string) => ech.get(id) ?? "on",
    callsTo: (method: string, pathPrefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(pathPrefix)),
  };
}
