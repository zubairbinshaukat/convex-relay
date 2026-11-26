import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { HealthResponse } from "@convex-relay/shared";
import { FAKE_TOKEN, fakeCloudflare } from "./cf-fake.js";
import type { Env } from "../src/index.js";
import { call, createSession, json, resetDb } from "./helpers.js";

const Z1 = "1".repeat(32);

let cookie: string;
beforeEach(async () => {
  await resetDb();
  cookie = await createSession();
});

const health = async (cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] }), env: Partial<Env> = {}) => {
  const res = await call("/api/health", { cookie, deps: cf.deps(), env });
  return { res, body: await json<HealthResponse>(res), text: await res.clone().text(), cf };
};

const NAMES = [
  "Zone > Zone > Read",
  "Account > Account Settings > Read",
  "Account > Workers Scripts > Edit",
  "Zone > Zone Settings > Edit",
  "Zone > DNS > Edit",
  "Zone > Workers Routes > Edit",
  "Zone > SSL and Certificates > Edit",
];

describe("GET /api/health", () => {
  it("reports every check ok when the token works", async () => {
    const { res, body } = await health();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.checks.db).toEqual({ ok: true, error: null });
    expect(body.checks.kv).toEqual({ ok: true, error: null });
    expect(body.checks.accountId).toEqual({ ok: true, error: null });
    expect(body.checks.token).toEqual({ ok: true, status: "active", error: null });
    expect(body.checks.permissions.ok).toBe(true);
    expect(body.checks.permissions.missing).toEqual([]);
    expect(body.checks.permissions.items.map((p) => p.name)).toEqual(NAMES);
    // Edit permissions cannot be tested without changing something; read works, so they are unverified, not ok.
    const status = Object.fromEntries(body.checks.permissions.items.map((p) => [p.name, p.status]));
    expect(status["Zone > Zone > Read"]).toBe("ok");
    expect(status["Account > Account Settings > Read"]).toBe("ok");
    expect(status["Zone > DNS > Edit"]).toBe("unverified");
    expect(body.checks.permissions.items.find((p) => p.name.includes("SSL"))).toMatchObject({ required: false, status: "unverified" });
  });

  it("makes no write calls to Cloudflare", async () => {
    const { cf } = await health();
    expect(cf.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("lists the exact missing permission names (E12) and fails overall", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    cf.failOn("GET", `/zones/${Z1}/dns_records`, 403, "Authentication error");
    cf.failOn("GET", `/zones/${Z1}/workers/routes`, 403, "Authentication error");
    cf.failOn("GET", "/accounts/acct-test", 403, "Authentication error");
    const { body } = await health(cf);
    expect(body.ok).toBe(false);
    expect(body.checks.permissions.ok).toBe(false);
    expect(body.checks.permissions.missing).toEqual([
      "Account > Account Settings > Read",
      "Zone > DNS > Edit",
      "Zone > Workers Routes > Edit",
    ]);
    expect(body.checks.permissions.items.find((p) => p.name === "Zone > DNS > Edit")).toMatchObject({ required: true, status: "missing" });
    expect(body.checks.token.ok).toBe(true);
  });

  it("reports Zone Read as missing when listing zones is refused, and leaves zone probes unverified", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    cf.failOn("GET", "/zones", 403, "Authentication error");
    const { body } = await health(cf);
    expect(body.checks.permissions.missing).toEqual(["Zone > Zone > Read"]);
    expect(body.checks.permissions.items.find((p) => p.name === "Zone > DNS > Edit")).toMatchObject({ status: "unverified" });
    expect(body.ok).toBe(false);
  });

  it("reports an invalid token and skips the permission tests", async () => {
    const cf = fakeCloudflare();
    cf.failOn("GET", "/user/tokens/verify", 401, "Invalid API Token");
    const { res, body } = await health(cf);
    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.checks.token).toMatchObject({ ok: false, status: null, error: { code: "invalid_token" } });
    expect(body.checks.permissions.ok).toBe(false);
    expect(body.checks.permissions.items.every((p) => p.status === "unverified")).toBe(true);
    expect(cf.calls).toHaveLength(1);
  });

  it("reports a token that is not active", async () => {
    const cf = fakeCloudflare();
    cf.setTokenStatus("expired");
    const { body } = await health(cf);
    expect(body.checks.token).toMatchObject({ ok: false, status: "expired", error: { code: "token_not_active" } });
    expect(body.ok).toBe(false);
  });

  it("flags a missing account id and still verifies the token", async () => {
    const { body, cf } = await health(undefined, { CF_ACCOUNT_ID: "REPLACE_ME" });
    expect(body.checks.accountId).toMatchObject({ ok: false, error: expect.stringContaining("CF_ACCOUNT_ID") });
    expect(body.checks.token.ok).toBe(true);
    expect(body.checks.permissions.items.find((p) => p.name === "Account > Account Settings > Read")).toMatchObject({ status: "unverified" });
    expect(cf.calls.some((c) => c.path.startsWith("/accounts"))).toBe(false);
    expect(body.ok).toBe(false);
  });

  it("flags a missing API token without calling Cloudflare", async () => {
    const { body, cf } = await health(undefined, { CF_API_TOKEN: "" });
    expect(body.checks.token).toMatchObject({ ok: false, error: { code: "token_missing" } });
    expect(cf.calls).toHaveLength(0);
    expect(body.ok).toBe(false);
  });

  it("flags a broken D1 or KV binding without leaking driver messages", async () => {
    // Sessions live in D1 too, so only the health query itself may fail.
    const broken = {
      prepare: (sql: string) => {
        if (sql === "SELECT 1") throw new Error("secret-internal-detail");
        return env.DB.prepare(sql);
      },
    };
    const brokenKv = {
      get() {
        return Promise.reject(new Error("secret-internal-detail"));
      },
    };
    const { body, text } = await health(undefined, { DB: broken as never, RELAY_ROUTES: brokenKv as never });
    expect(body.ok).toBe(false);
    expect(body.checks.db.ok).toBe(false);
    expect(body.checks.kv.ok).toBe(false);
    expect(text).not.toContain("secret-internal-detail");
  });

  it("never includes the token or any other secret", async () => {
    const cf = fakeCloudflare({ zones: [{ id: Z1, name: "a.org" }] });
    cf.failOn("GET", `/zones/${Z1}/settings/ech`, 403, "Authentication error");
    const { text } = await health(cf);
    for (const secret of [FAKE_TOKEN, "test-setup-token", "test-session-secret"]) expect(text).not.toContain(secret);
  });
});
