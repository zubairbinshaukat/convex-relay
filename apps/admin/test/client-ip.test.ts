import { env } from "cloudflare:workers";
import { parseClientIpSecretsImport, parseExact, clientIpImportResponseSchema, clientIpListResponseSchema, type ClientIpImportResponse, type ClientIpListResponse } from "@convex-relay/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { parseClientIpSecrets } from "../../relay/src/index.js";
import { call, createSession, json, resetDb, rows } from "./helpers.js";
import { insertDomain, insertRoute } from "./seed.js";

const DEV = "zany-octopus-197.convex.site";
const PROD = "gallant-civet-568.convex.site";
const LIVE = JSON.stringify({
  [PROD]: { secret: "prod-secret-0123456789abcdef0123456789", paths: ["/quota-token", "/contact", "/csp-report"] },
  [DEV]: { secret: "dev-secret-0123456789abcdef0123456789ab", paths: ["/quota-token", "/contact", "/csp-report", "/ip-debug"] },
});

let cookie: string;
beforeEach(async () => {
  await resetDb();
  cookie = await createSession();
  await insertDomain("dom-1", "rulebox.org", "1".repeat(32));
  // qs-dev points at the dev deployment, qs at prod; "other" at a deployment nobody imports.
  await insertRoute({ id: "r-dev", hostname: "qs-dev.proxy.rulebox.org", group: "g-dev", target: "https://zany-octopus-197.convex.cloud", label: "qs-dev" });
  await insertRoute({ id: "r-dev-site", hostname: "qs-dev-site.proxy.rulebox.org", group: "g-dev", kind: "site", target: "https://zany-octopus-197.convex.site", label: "qs-dev" });
  await insertRoute({ id: "r-prod", hostname: "qs.proxy.rulebox.org", group: "g-prod", target: "https://gallant-civet-568.convex.cloud" });
  await insertRoute({ id: "r-other", hostname: "other.proxy.rulebox.org", group: "g-other", target: "https://brave-fox-042.convex.cloud" });
});

const list = async (): Promise<ClientIpListResponse> => {
  const res = await call("/api/client-ip", { cookie });
  expect(res.status).toBe(200);
  return parseExact(clientIpListResponseSchema, await json(res));
};

async function create(body: Record<string, unknown>): Promise<Response> {
  return call("/api/client-ip", { cookie, body });
}

async function importLive(text = LIVE): Promise<Response> {
  return call("/api/client-ip/import", { cookie, body: { json: text } });
}

const errorCode = async (res: Response) => (await json<{ error: { code: string; message: string } }>(res)).error;

describe("GET /api/client-ip", () => {
  it("starts empty: combined value {}, nothing pending", async () => {
    const state = await list();
    expect(state.configs).toEqual([]);
    expect(state.combined).toMatchObject({ json: "{}", entries: 0, bytes: 2, skipped: [] });
    expect(state.pending).toBe(false);
    expect(state.applied).toEqual({ version: null, at: null });
  });

  it("needs a session (the same guard as every other /api route)", async () => {
    expect((await call("/api/client-ip")).status).toBe(401);
    expect((await call("/api/client-ip/import", { body: { json: LIVE } })).status).toBe(401);
    expect((await call("/api/client-ip/applied", { body: { version: "x" } })).status).toBe(401);
    expect(await rows("SELECT id FROM client_ip_configs")).toEqual([]);
  });
});

describe("POST /api/client-ip (Generate)", () => {
  it("saves host and paths for an app, generates the secret and builds the combined value", async () => {
    const res = await create({ siteHost: " Zany-Octopus-197.convex.site ", paths: ["/quota-token", "/ip-debug", "/quota-token"], deploymentGroup: "g-dev" });
    expect(res.status).toBe(201);
    const state = parseExact(clientIpListResponseSchema, await json(res));
    expect(state.configs).toHaveLength(1);
    const config = state.configs[0]!;
    expect(config).toMatchObject({ siteHost: DEV, paths: ["/quota-token", "/ip-debug"], deploymentGroup: "g-dev", appName: "qs-dev" });
    expect(config.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(state.combined.json)).toEqual({ [DEV]: { secret: config.secret, paths: ["/quota-token", "/ip-debug"] } });
    expect(state.combined.json).not.toContain("\n");
    expect(state.pending).toBe(true);

    // At rest the secret is encrypted, never in clear.
    const [row] = await rows<{ secret_enc: string }>("SELECT secret_enc FROM client_ip_configs");
    expect(row!.secret_enc).toMatch(/^v1\./);
    expect(row!.secret_enc).not.toContain(config.secret!);
    // The audit log never has the secret.
    const audit = await rows<{ action: string; detail: string | null; subject: string | null }>("SELECT action, subject, detail FROM audit_log");
    expect(audit).toEqual([{ action: "client_ip.create", subject: DEV, detail: "paths=2" }]);
    expect(JSON.stringify(audit)).not.toContain(config.secret!);
  });

  it("validates host, paths and app", async () => {
    for (const [body, fragment] of [
      [{ siteHost: "zany-octopus-197.convex.cloud", paths: ["/a"] }, "siteHost"],
      [{ siteHost: "evil.example.com", paths: ["/a"] }, "siteHost"],
      [{ siteHost: DEV, paths: [] }, "paths"],
      [{ siteHost: DEV, paths: ["quota"] }, "paths"],
      [{ siteHost: DEV, paths: ["/a?b=1"] }, "paths"],
      [{ siteHost: DEV, paths: ["/a b"] }, "paths"],
      [{ siteHost: DEV, paths: ["/a"], secret: "mine" }, ""],
    ] as const) {
      const res = await create(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const error = await errorCode(res);
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(fragment);
    }
    const missingApp = await create({ siteHost: DEV, paths: ["/a"], deploymentGroup: "g-nope" });
    expect(missingApp.status).toBe(404);
    expect((await errorCode(missingApp)).code).toBe("deployment_not_found");
  });

  it("refuses a second setup for the same host or the same app", async () => {
    expect((await create({ siteHost: DEV, paths: ["/a"], deploymentGroup: "g-dev" })).status).toBe(201);
    const sameHost = await create({ siteHost: DEV, paths: ["/b"] });
    expect(sameHost.status).toBe(409);
    expect((await errorCode(sameHost)).code).toBe("client_ip_host_taken");
    const sameApp = await create({ siteHost: PROD, paths: ["/b"], deploymentGroup: "g-dev" });
    expect(sameApp.status).toBe(409);
    expect((await errorCode(sameApp)).code).toBe("client_ip_exists");
  });
});

describe("PATCH /api/client-ip/:id (host and paths, never the secret)", () => {
  it("edits paths and host with the version token; the secret stays", async () => {
    const created = parseExact(clientIpListResponseSchema, await json(await create({ siteHost: DEV, paths: ["/a"], deploymentGroup: "g-dev" })));
    const config = created.configs[0]!;
    const res = await call(`/api/client-ip/${config.id}`, { cookie, method: "PATCH", body: { paths: ["/quota-token", "/ip-debug"], expectedUpdatedAt: config.updatedAt } });
    expect(res.status).toBe(200);
    const after = parseExact(clientIpListResponseSchema, await json(res)).configs[0]!;
    expect(after.paths).toEqual(["/quota-token", "/ip-debug"]);
    expect(after.secret).toBe(config.secret);
    expect(after.updatedAt > config.updatedAt).toBe(true);

    // The old token is stale now.
    const stale = await call(`/api/client-ip/${config.id}`, { cookie, method: "PATCH", body: { paths: ["/x"], expectedUpdatedAt: config.updatedAt } });
    expect(stale.status).toBe(409);
    expect((await errorCode(stale)).code).toBe("conflict");

    // A secret in the body is refused (strict schema).
    const withSecret = await call(`/api/client-ip/${config.id}`, { cookie, method: "PATCH", body: { secret: "abc", expectedUpdatedAt: after.updatedAt } });
    expect(withSecret.status).toBe(400);
  });

  it("404 for an unknown id, 409 when the new host is taken", async () => {
    const a = parseExact(clientIpListResponseSchema, await json(await create({ siteHost: DEV, paths: ["/a"] }))).configs[0]!;
    await create({ siteHost: PROD, paths: ["/a"] });
    const taken = await call(`/api/client-ip/${a.id}`, { cookie, method: "PATCH", body: { siteHost: PROD, expectedUpdatedAt: a.updatedAt } });
    expect(taken.status).toBe(409);
    expect((await errorCode(taken)).code).toBe("client_ip_host_taken");
    const missing = await call("/api/client-ip/nope", { cookie, method: "PATCH", body: { paths: ["/a"], expectedUpdatedAt: "x" } });
    expect(missing.status).toBe(404);
    expect((await errorCode(missing)).code).toBe("client_ip_not_found");
  });
});

describe("POST /api/client-ip/:id/rotate", () => {
  it("makes a new secret, changes the combined value and marks it pending again", async () => {
    const created = parseExact(clientIpListResponseSchema, await json(await create({ siteHost: DEV, paths: ["/a"], deploymentGroup: "g-dev" })));
    const config = created.configs[0]!;
    const applied = await call("/api/client-ip/applied", { cookie, body: { version: created.combined.version } });
    expect(applied.status).toBe(200);
    expect(parseExact(clientIpListResponseSchema, await json(applied)).pending).toBe(false);

    const res = await call(`/api/client-ip/${config.id}/rotate`, { cookie, body: { expectedUpdatedAt: config.updatedAt } });
    expect(res.status).toBe(200);
    const state = parseExact(clientIpListResponseSchema, await json(res));
    const rotated = state.configs[0]!;
    expect(rotated.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(rotated.secret).not.toBe(config.secret);
    expect(rotated.secretSetAt > config.secretSetAt).toBe(true);
    expect(state.combined.version).not.toBe(created.combined.version);
    expect(state.pending).toBe(true);
    expect(state.combined.json).toContain(rotated.secret!);
    expect(state.combined.json).not.toContain(config.secret!);

    const stale = await call(`/api/client-ip/${config.id}/rotate`, { cookie, body: { expectedUpdatedAt: config.updatedAt } });
    expect(stale.status).toBe(409);
    expect((await rows<{ action: string }>("SELECT action FROM audit_log ORDER BY id")).map((r) => r.action)).toEqual(["client_ip.create", "client_ip.applied", "client_ip.rotate"]);
  });
});

describe("POST /api/client-ip/import", () => {
  it("imports the live value, links entries to apps by their target host, and marks it applied", async () => {
    const res = await importLive();
    expect(res.status).toBe(200);
    const body = parseExact(clientIpImportResponseSchema, await json(res)) as ClientIpImportResponse;
    expect(body.results).toEqual([
      { siteHost: PROD, status: "created", deploymentGroup: "g-prod", appName: "qs.proxy.rulebox.org" },
      { siteHost: DEV, status: "created", deploymentGroup: "g-dev", appName: "qs-dev" },
    ]);
    expect(body.markedApplied).toBe(true);
    expect(body.state.pending).toBe(false);
    // Same entries as the live line (key order is sorted, the relay does not care).
    expect(JSON.parse(body.state.combined.json)).toEqual(JSON.parse(LIVE));
    const relay = parseClientIpSecrets(body.state.combined.json);
    expect([...relay.keys()].sort()).toEqual([PROD, DEV].sort());
    expect([...relay.get(DEV)!.paths]).toEqual(["/quota-token", "/contact", "/csp-report", "/ip-debug"]);

    // Opening qs-dev now shows its saved entry.
    const state = await list();
    expect(state.configs.find((c) => c.deploymentGroup === "g-dev")).toMatchObject({ siteHost: DEV, secret: "dev-secret-0123456789abcdef0123456789ab" });

    // Importing the same line again changes nothing.
    const again = parseExact(clientIpImportResponseSchema, await json(await importLive()));
    expect(again.results.map((r) => r.status)).toEqual(["unchanged", "unchanged"]);
    expect(again.markedApplied).toBe(false);
    expect(again.state.combined.version).toBe(body.state.combined.version);
  });

  it("keeps an entry without a matching app as unlinked, and it is still in the combined value", async () => {
    const orphan = "lonely-heron-111.convex.site";
    const text = JSON.stringify({ [orphan]: { secret: "s3cr3t!#", paths: ["/x"] } });
    const body = parseExact(clientIpImportResponseSchema, await json(await importLive(text)));
    expect(body.results).toEqual([{ siteHost: orphan, status: "created", deploymentGroup: null, appName: null }]);
    expect(JSON.parse(body.state.combined.json)).toEqual({ [orphan]: { secret: "s3cr3t!#", paths: ["/x"] } });
  });

  it("updates a saved entry from the live value, and does not mark applied while other saved entries are not in it", async () => {
    await create({ siteHost: "brave-fox-042.convex.site", paths: ["/a"], deploymentGroup: "g-other" });
    await create({ siteHost: DEV, paths: ["/old"], deploymentGroup: "g-dev" });
    const body = parseExact(clientIpImportResponseSchema, await json(await importLive()));
    expect(body.results.find((r) => r.siteHost === DEV)).toMatchObject({ status: "updated", deploymentGroup: "g-dev" });
    expect(body.markedApplied).toBe(false);
    expect(body.state.pending).toBe(true);
    expect(body.state.combined.entries).toBe(3);
    expect(body.state.configs.find((c) => c.siteHost === DEV)).toMatchObject({ paths: ["/quota-token", "/contact", "/csp-report", "/ip-debug"], secret: "dev-secret-0123456789abcdef0123456789ab" });
  });

  it("refuses an invalid value and saves nothing (same rules as the relay, but loud)", async () => {
    const cases: [string, RegExp][] = [
      ["not json", /not valid JSON/],
      ["[]", /one JSON object/],
      ["{}", /no entries/],
      [JSON.stringify({ "zany-octopus-197.convex.cloud": { secret: "a", paths: ["/a"] } }), /Use zany-octopus-197\.convex\.site/],
      [JSON.stringify({ "example.com": { secret: "a", paths: ["/a"] } }), /not a Convex site host/],
      [JSON.stringify({ [DEV]: { secret: "has space", paths: ["/a"] } }), /printable ASCII/],
      [JSON.stringify({ [DEV]: { secret: "é", paths: ["/a"] } }), /printable ASCII/],
      [JSON.stringify({ [DEV]: { paths: ["/a"] } }), /"secret" is missing/],
      [JSON.stringify({ [DEV]: { secret: "a", paths: [] } }), /at least one path/],
      [JSON.stringify({ [DEV]: { secret: "a", paths: ["quota"] } }), /"quota" is not a path/],
      [JSON.stringify({ [DEV]: { secret: "a", paths: [42] } }), /42 is not a path/],
      [`{"${DEV}":{"secret":"a","paths":["/a"]},"${DEV.toUpperCase()}":{"secret":"b","paths":["/b"]}}`, /twice/],
    ];
    for (const [text, message] of cases) {
      const res = await importLive(text);
      expect(res.status, text).toBe(400);
      const error = await errorCode(res);
      expect(error.code).toBe("invalid_client_ip_json");
      expect(error.message).toMatch(message);
    }
    expect(await rows("SELECT id FROM client_ip_configs")).toEqual([]);
  });

  it("accepts exactly what the relay accepts for a good line", () => {
    const parsed = parseClientIpSecretsImport(LIVE);
    expect(parsed.ok).toBe(true);
    const relay = parseClientIpSecrets(LIVE);
    if (parsed.ok) expect(parsed.entries.map((e) => e.siteHost).sort()).toEqual([...relay.keys()].sort());
  });
});

describe("POST /api/client-ip/applied", () => {
  it("marks the current version applied; a stale version is 409 client_ip_changed", async () => {
    const first = parseExact(clientIpListResponseSchema, await json(await create({ siteHost: DEV, paths: ["/a"], deploymentGroup: "g-dev" })));
    const config = first.configs[0]!;
    await call(`/api/client-ip/${config.id}`, { cookie, method: "PATCH", body: { paths: ["/b"], expectedUpdatedAt: config.updatedAt } });
    const stale = await call("/api/client-ip/applied", { cookie, body: { version: first.combined.version } });
    expect(stale.status).toBe(409);
    const error = await json<{ error: { code: string; details: { version: string } } }>(stale);
    expect(error.error.code).toBe("client_ip_changed");
    const now = await list();
    expect(error.error.details.version).toBe(now.combined.version);
    const ok = parseExact(clientIpListResponseSchema, await json(await call("/api/client-ip/applied", { cookie, body: { version: now.combined.version } })));
    expect(ok.pending).toBe(false);
    expect(ok.applied.version).toBe(now.combined.version);
    expect(ok.applied.at).toEqual(expect.any(String));
  });
});

describe("DELETE /api/client-ip/:id and removed apps", () => {
  it("removes the entry; the combined value changes and asks for a relay update", async () => {
    await importLive();
    const before = await list();
    const dev = before.configs.find((c) => c.siteHost === DEV)!;
    const res = await call(`/api/client-ip/${dev.id}`, { cookie, method: "DELETE" });
    expect(res.status).toBe(200);
    const after = parseExact(clientIpListResponseSchema, await json(res));
    expect(after.configs.map((c) => c.siteHost)).toEqual([PROD]);
    expect(JSON.parse(after.combined.json)).toEqual({ [PROD]: JSON.parse(LIVE)[PROD] });
    expect(after.pending).toBe(true);
    expect((await call(`/api/client-ip/${dev.id}`, { cookie, method: "DELETE" })).status).toBe(404);
  });

  it("removing every entry after one was applied still asks for a relay update ({} turns it off)", async () => {
    await importLive(JSON.stringify({ [DEV]: { secret: "abc", paths: ["/a"] } }));
    const state = await list();
    const after = parseExact(clientIpListResponseSchema, await json(await call(`/api/client-ip/${state.configs[0]!.id}`, { cookie, method: "DELETE" })));
    expect(after.combined.json).toBe("{}");
    expect(after.pending).toBe(true);
  });

  it("an entry whose app was removed shows as unlinked and stays in the combined value", async () => {
    await importLive();
    await env.DB.prepare("DELETE FROM routes WHERE deployment_group = 'g-dev'").run();
    const state = await list();
    expect(state.configs.find((c) => c.siteHost === DEV)).toMatchObject({ deploymentGroup: null, appName: null });
    expect(state.combined.entries).toBe(2);
  });

  it("an entry whose secret cannot be decrypted (SESSION_SECRET changed) is left out and named", async () => {
    await importLive();
    const res = await call("/api/client-ip", { cookie, env: { SESSION_SECRET: "a-different-session-secret-0123456789abcdef" } });
    const state = parseExact(clientIpListResponseSchema, await json(res));
    expect(state.configs.every((c) => c.secret === null)).toBe(true);
    expect(state.combined).toMatchObject({ json: "{}", entries: 0, skipped: [PROD, DEV].sort() });
  });
});
