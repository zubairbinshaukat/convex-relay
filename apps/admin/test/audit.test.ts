import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuditListResponse } from "@convex-relay/shared";
import { call, createSession, json, resetDb } from "./helpers.js";

let cookie: string;

/** 30 rows: id 1..30, one per hour from 2026-11-01T00:00Z; every third is a `route.create`, the rest `zone.update`. */
async function seed(): Promise<void> {
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  await env.DB.batch(
    Array.from({ length: 30 }, (_, i) =>
      env.DB
        .prepare("INSERT INTO audit_log (id, at, actor, action, subject, result, detail) VALUES (?1, ?2, 'owner', ?3, ?4, ?5, ?6)")
        .bind(i + 1, new Date(base + i * 3_600_000).toISOString(), i % 3 === 0 ? "route.create" : "zone.update", `s${i + 1}`, i % 5 === 0 ? "error" : "ok", i % 2 === 0 ? `d${i + 1}` : null),
    ),
  );
}

beforeEach(async () => {
  await resetDb();
  cookie = await createSession();
  await seed();
});

const get = async (query = ""): Promise<{ res: Response; body: AuditListResponse }> => {
  const res = await call(`/api/audit${query}`, { cookie });
  return { res, body: await json<AuditListResponse>(res) };
};
const ids = (b: AuditListResponse) => b.entries.map((e) => e.id);
const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

describe("GET /api/audit", () => {
  it("returns the newest entries first with the full entry shape", async () => {
    // The session fixture does not write audit rows, so the 30 seeded rows are all there is.
    const { res, body } = await get("?limit=2");
    expect(res.status).toBe(200);
    expect(body.entries[0]).toEqual({
      id: 30,
      at: "2026-11-02T05:00:00.000Z",
      actor: "owner",
      action: "zone.update",
      subject: "s30",
      result: "ok",
      detail: null,
    });
    expect(ids(body)).toEqual([30, 29]);
  });

  it("defaults to 50 entries and pages by cursor without gaps or duplicates", async () => {
    const all = await get();
    expect(ids(all.body)).toEqual(range(30, 1));
    expect(all.body.nextCursor).toBeNull();

    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const { body }: { body: AuditListResponse } = await get(`?limit=7${cursor ? `&cursor=${cursor}` : ""}`);
      expect(body.entries.length).toBeLessThanOrEqual(7);
      seen.push(...ids(body));
      cursor = body.nextCursor;
      pages++;
    } while (cursor !== null);
    expect(seen).toEqual(range(30, 1));
    expect(pages).toBe(5);
  });

  it("sets nextCursor only when more rows exist, and the cursor is the last returned id", async () => {
    expect((await get("?limit=30")).body.nextCursor).toBeNull();
    const { body } = await get("?limit=29");
    expect(body.nextCursor).toBe("2");
    expect(ids((await get(`?limit=29&cursor=${body.nextCursor}`)).body)).toEqual([1]);
  });

  it("keeps pages stable when new rows arrive between requests", async () => {
    const first = await get("?limit=10");
    await env.DB.prepare("INSERT INTO audit_log (at, actor, action, result) VALUES ('2026-12-01T00:00:00.000Z', 'owner', 'zone.update', 'ok')").run();
    const second = await get(`?limit=10&cursor=${first.body.nextCursor}`);
    expect(ids(second.body)).toEqual(range(20, 11));
  });

  it("enforces limit bounds: default 50, max 200", async () => {
    expect((await get("?limit=200")).res.status).toBe(200);
    for (const bad of ["0", "201", "-1", "abc", "1.5", "", "99999"]) {
      const { res, body } = await get(`?limit=${bad}`);
      expect(res.status, `limit=${bad}`).toBe(400);
      expect((body as unknown as { error: { code: string } }).error.code).toBe("invalid_request");
    }
  });

  it("filters by action (exact match)", async () => {
    const { body } = await get("?action=route.create");
    expect(ids(body)).toEqual([28, 25, 22, 19, 16, 13, 10, 7, 4, 1]);
    expect((await get("?action=route")).body.entries).toEqual([]);
    expect((await get("?action=nothing.here")).body.entries).toEqual([]);
  });

  it("filters by from (inclusive) and to", async () => {
    expect(ids((await get("?from=2026-11-02T03:00:00Z")).body)).toEqual(range(30, 28));
    expect(ids((await get("?to=2026-11-01T02:00:00Z")).body)).toEqual([3, 2, 1]);
    expect(ids((await get("?from=2026-11-01T05:00:00Z&to=2026-11-01T07:00:00Z")).body)).toEqual([8, 7, 6]);
  });

  it("treats a date-only `to` as the whole day and a date-only `from` as its start", async () => {
    expect(ids((await get("?from=2026-11-02&to=2026-11-02")).body)).toEqual(range(30, 25));
    expect(ids((await get("?to=2026-11-01")).body)).toEqual(range(24, 1));
    expect((await get("?from=2026-11-03")).body.entries).toEqual([]);
  });

  it("accepts time zone offsets (percent-encoded +)", async () => {
    // 2026-11-01T05:00+05:00 is 2026-11-01T00:00Z, i.e. exactly row 1.
    expect(ids((await get("?from=2026-11-01T05:00:00%2B05:00&to=2026-11-01T05:00:00%2B05:00")).body)).toEqual([1]);
  });

  it("combines filters with the cursor", async () => {
    const first = await get("?action=route.create&limit=4");
    expect(ids(first.body)).toEqual([28, 25, 22, 19]);
    const second = await get(`?action=route.create&limit=4&cursor=${first.body.nextCursor}&to=2026-11-02`);
    expect(ids(second.body)).toEqual([16, 13, 10, 7]);
  });

  it.each([
    ["from=yesterday"],
    ["from=2026-02-30"],
    ["to=2026-13-01"],
    ["from=2026-11-01T10:00:00"], // no zone
    ["from=2026-11-02&to=2026-11-01"],
    ["cursor=0"],
    ["cursor=abc"],
    ["cursor=1;DROP TABLE audit_log"],
    ["action=a b"],
    ["action=%27%20OR%201%3D1"],
    ["unknown=1"],
  ])("rejects bad query %s with 400 invalid_request", async (query) => {
    const { res, body } = await get(`?${query}`);
    expect(res.status).toBe(400);
    expect((body as unknown as { error: { code: string } }).error.code).toBe("invalid_request");
  });

  it("is not affected by SQL in filter values", async () => {
    await get("?cursor=1%20OR%201=1");
    expect(ids((await get()).body)).toHaveLength(30);
  });
});
