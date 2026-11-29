import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDb, rows } from "./helpers.js";
import { insertDomain } from "./seed.js";

/**
 * Migration 0004 on top of data written by the code of steps 2a/2b, which knew no `is_primary` column.
 * The test database already has 0004 applied, so it is taken back to the 0003 shape first.
 */
const migration = () => {
  const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0004_"));
  if (!m) throw new Error("migration 0004 not found");
  return m;
};

async function backToVersion3(): Promise<void> {
  await env.DB.prepare("DROP TRIGGER trg_routes_promote_primary").run();
  await env.DB.prepare("DROP INDEX idx_routes_one_primary").run();
  await env.DB.prepare("ALTER TABLE routes DROP COLUMN is_primary").run();
}

async function apply0004(): Promise<void> {
  await env.DB.batch(migration().queries.map((q) => env.DB.prepare(q)));
}

/** An insert exactly as steps 2a/2b wrote it (no is_primary). */
async function legacyRoute(id: string, hostname: string, group: string, kind: "cloud" | "site", createdAt: string, status = "active"): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO routes (id, domain_id, deployment_group, project_label, hostname, kind, target_url, enabled, cf_resource_type, cf_resource_id, status, status_detail, last_checked_at, created_at, updated_at)
     VALUES (?1, 'dom-1', ?2, NULL, ?3, ?4, 'https://x.convex.cloud', 1, 'workers_domain', NULL, ?6, NULL, NULL, ?5, ?5)`,
  )
    .bind(id, group, hostname, kind, createdAt, status)
    .run();
}

beforeEach(async () => {
  await resetDb();
  await insertDomain("dom-1", "rulebox.org", "1".repeat(32));
});

describe("migration 0004 (primary hostname)", () => {
  it("backfills the oldest cloud route of every existing group, and leaves the schema consistent", async () => {
    await backToVersion3();
    expect((await rows<{ name: string }>("PRAGMA table_info(routes)")).map((c) => c.name)).not.toContain("is_primary");

    // g1: a pair created by step 2a/2b code. g2: two cloud routes, the older one created second in id order.
    await legacyRoute("r1", "quiz.proxy.rulebox.org", "g1", "cloud", "2026-02-01T00:00:00.000Z");
    await legacyRoute("r2", "quiz-site.proxy.rulebox.org", "g1", "site", "2026-02-01T00:00:00.000Z");
    await legacyRoute("r3", "late.proxy.rulebox.org", "g2", "cloud", "2026-03-01T00:00:00.000Z");
    await legacyRoute("r0", "early.proxy.rulebox.org", "g2", "cloud", "2026-01-01T00:00:00.000Z", "error");
    // g3: the same timestamp, the hostname breaks the tie. g4: only a site route (no cloud route to promote).
    await legacyRoute("r4", "b.proxy.rulebox.org", "g3", "cloud", "2026-04-01T00:00:00.000Z");
    await legacyRoute("r5", "a.proxy.rulebox.org", "g3", "cloud", "2026-04-01T00:00:00.000Z");
    await legacyRoute("r6", "lonely-site.proxy.rulebox.org", "g4", "site", "2026-05-01T00:00:00.000Z");
    await legacyRoute("r7", "gone.proxy.rulebox.org", "g5", "cloud", "2026-05-01T00:00:00.000Z", "disabled");

    await apply0004();

    expect(await rows("SELECT deployment_group AS g, hostname, kind, is_primary FROM routes ORDER BY deployment_group, hostname")).toEqual([
      { g: "g1", hostname: "quiz-site.proxy.rulebox.org", kind: "site", is_primary: 0 },
      { g: "g1", hostname: "quiz.proxy.rulebox.org", kind: "cloud", is_primary: 1 },
      { g: "g2", hostname: "early.proxy.rulebox.org", kind: "cloud", is_primary: 1 },
      { g: "g2", hostname: "late.proxy.rulebox.org", kind: "cloud", is_primary: 0 },
      { g: "g3", hostname: "a.proxy.rulebox.org", kind: "cloud", is_primary: 1 },
      { g: "g3", hostname: "b.proxy.rulebox.org", kind: "cloud", is_primary: 0 },
      { g: "g4", hostname: "lonely-site.proxy.rulebox.org", kind: "site", is_primary: 0 },
      { g: "g5", hostname: "gone.proxy.rulebox.org", kind: "cloud", is_primary: 1 },
    ]);
    // Exactly one primary per group that has a cloud route.
    expect(await rows("SELECT deployment_group, COUNT(*) AS n FROM routes WHERE is_primary = 1 GROUP BY deployment_group ORDER BY deployment_group")).toEqual([
      { deployment_group: "g1", n: 1 },
      { deployment_group: "g2", n: 1 },
      { deployment_group: "g3", n: 1 },
      { deployment_group: "g5", n: 1 },
    ]);

    // The constraints work on the migrated table, and the trigger is back.
    await expect(env.DB.prepare("UPDATE routes SET is_primary = 1 WHERE id = 'r3'").run()).rejects.toThrow(/UNIQUE/i);
    await expect(env.DB.prepare("UPDATE routes SET is_primary = 1 WHERE id = 'r2'").run()).rejects.toThrow();
    await env.DB.prepare("DELETE FROM routes WHERE id = 'r0'").run();
    expect(await rows("SELECT hostname FROM routes WHERE deployment_group = 'g2' AND is_primary = 1")).toEqual([{ hostname: "late.proxy.rulebox.org" }]);
  });

  it("is a no-op on an empty routes table and leaves the other tables alone", async () => {
    await backToVersion3();
    await apply0004();
    expect(await rows("SELECT id FROM routes")).toEqual([]);
    expect(await rows("SELECT id FROM domains")).toHaveLength(1);
    expect((await rows<{ name: string }>("PRAGMA table_info(routes)")).filter((c) => c.name === "is_primary")).toHaveLength(1);
  });

  it("adds only what it should: one column, one index, one trigger", async () => {
    const queries = migration().queries.join("\n");
    expect(queries).toMatch(/ALTER TABLE routes ADD COLUMN is_primary/);
    expect((queries.match(/CREATE (UNIQUE )?INDEX/g) ?? []).length).toBe(1);
    expect((queries.match(/CREATE TRIGGER/g) ?? []).length).toBe(1);
    expect(queries).not.toMatch(/DROP TABLE|DROP COLUMN/);
    // The earlier migrations are present and untouched (names only; their content is checked by git).
    expect(env.TEST_MIGRATIONS.map((m) => m.name).slice(0, 4)).toEqual(["0001_core.sql", "0002_auth.sql", "0003_totp_replay_and_indexes.sql", "0004_primary_hostname.sql"]);
  });
});

describe("migration 0005 (external domain route id)", () => {
  const m0005 = () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0005_"));
    if (!m) throw new Error("migration 0005 not found");
    return m;
  };

  it("adds a nullable route_id on top of existing domains and keeps their data", async () => {
    await env.DB.prepare("ALTER TABLE domains DROP COLUMN route_id").run();
    expect((await rows<{ name: string }>("PRAGMA table_info(domains)")).map((c) => c.name)).not.toContain("route_id");
    await insertDomain("ext-old", "customer-example.dev", null, { mode: "external", hostZoneId: "1".repeat(32) });
    await env.DB.batch(m0005().queries.map((q) => env.DB.prepare(q)));
    expect((await rows<{ name: string }>("PRAGMA table_info(domains)")).map((c) => c.name)).toContain("route_id");
    expect(await rows("SELECT id, name, mode, host_zone_id, route_id FROM domains ORDER BY id")).toEqual([
      { id: "dom-1", name: "rulebox.org", mode: "cloudflare", host_zone_id: null, route_id: null },
      { id: "ext-old", name: "customer-example.dev", mode: "external", host_zone_id: "1".repeat(32), route_id: null },
    ]);
    await env.DB.prepare("UPDATE domains SET route_id = 'r1' WHERE id = 'ext-old'").run();
    expect((await rows<{ route_id: string }>("SELECT route_id FROM domains WHERE id = 'ext-old'"))[0]!.route_id).toBe("r1");
  });
});

describe("migration 0006 (Real visitor IP)", () => {
  it("only creates its own two tables and index, and enforces one entry per host and per app", async () => {
    const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0006_"));
    if (!m) throw new Error("migration 0006 not found");
    const queries = m.queries.join("\n");
    expect((queries.match(/CREATE TABLE/g) ?? []).length).toBe(2);
    expect(queries).not.toMatch(/DROP |ALTER TABLE/);
    const insert = (id: string, host: string, group: string | null) =>
      env.DB.prepare("INSERT INTO client_ip_configs (id, site_host, deployment_group, paths, secret_enc, secret_set_at, created_at, updated_at) VALUES (?1, ?2, ?3, '[\"/a\"]', 'v1.x.y', 't', 't', 't')").bind(id, host, group).run();
    await insert("c1", "a.convex.site", "g1");
    await insert("c2", "b.convex.site", null);
    await insert("c3", "c.convex.site", null);
    await expect(insert("c4", "a.convex.site", null)).rejects.toThrow(/UNIQUE/i);
    await expect(insert("c5", "d.convex.site", "g1")).rejects.toThrow(/UNIQUE/i);
    await expect(env.DB.prepare("INSERT INTO client_ip_state (id) VALUES (2)").run()).rejects.toThrow(/CHECK/i);
  });
});
