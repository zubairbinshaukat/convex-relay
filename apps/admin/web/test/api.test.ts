import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, isConflict, isRateLimited, isUnauthenticated, isUnavailable, onUnauthenticated, request } from "../src/api/client";
import { api } from "../src/api/endpoints";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const err = (code: string) => ({ error: { code, message: `msg ${code}`, hint: `hint ${code}` } });

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("sends JSON content type on writes and parses with the schema", async () => {
    const fetchMock = vi.fn(async () => json(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await api.auth.logout();
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(init.credentials).toBe("same-origin");
  });

  it("maps the standard error body to ApiError with the hint", async () => {
    vi.stubGlobal("fetch", async () => json(409, err("hostname_taken")));
    const e = await request("/api/deployments").catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 409, code: "hostname_taken", message: "msg hostname_taken", hint: "hint hostname_taken" });
  });

  it("treats 404 not_found as 'feature unavailable', never a crash", async () => {
    vi.stubGlobal("fetch", async () => json(404, err("not_found")));
    const e = await api.externalDomains.list().catch((x) => x);
    expect(isUnavailable(e)).toBe(true);
    // A bare 404 (no JSON body) is also "not available".
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
    expect(isUnavailable(await api.transfer.export().catch((x) => x))).toBe(true);
  });

  it("tells every listener about a 401 on protected calls (E19) but not on login", async () => {
    const seen = vi.fn();
    const off = onUnauthenticated(seen);
    vi.stubGlobal("fetch", async () => json(401, err("unauthenticated")));
    expect(isUnauthenticated(await api.deployments.list().catch((x) => x))).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", async () => json(401, err("invalid_credentials")));
    await api.auth.login({ username: "a", password: "b", code: "123456" }).catch(() => undefined);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
  });

  it("exposes Retry-After on 429 (E13)", async () => {
    vi.stubGlobal("fetch", async () => json(429, err("rate_limited"), { "retry-after": "42" }));
    const e = await api.zones.list().catch((x) => x);
    expect(isRateLimited(e)).toBe(true);
    expect((e as ApiError).retryAfter).toBe(42);
  });

  it("flags 409 conflict (E14)", async () => {
    vi.stubGlobal("fetch", async () => json(409, err("conflict")));
    expect(isConflict(await api.routes.patch("x", { enabled: true, expectedUpdatedAt: "t" }).catch((x) => x))).toBe(true);
  });

  it("rejects an answer that does not match the schema instead of rendering garbage", async () => {
    vi.stubGlobal("fetch", async () => json(200, { deployments: [{ group: 1 }] }));
    const e = await api.deployments.list().catch((x) => x);
    expect(e).toMatchObject({ code: "bad_response" });
  });

  it("turns a network failure into a friendly error", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("Failed to fetch"); });
    const e = await api.me().catch((x) => x);
    expect(e).toMatchObject({ code: "network_error", status: 0 });
  });
});
