import { CfApiError } from "@convex-relay/cf-client";
import {
  defaultProxyBase,
  resolveProxyBase,
  zoneIdSchema,
  zonePatchRequestSchema,
  type EchOffResponse,
  type ErrorInfo,
  type ZoneListResponse,
  type ZonePatchResponse,
  type ZoneSummary,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { audit, auditBestEffort } from "../audit.js";
import { cf, toApiError } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson, validate } from "../http.js";

export const zoneRoutes = new Hono<AppEnv>();

/** Free-plan Workers allow 50 subrequests; leave room for the zone list pages and the rest. */
export const MAX_ECH_READS = 40;
const ECH_CONCURRENCY = 5;

interface DomainRow {
  id: string;
  name: string;
  mode: string;
  zone_id: string | null;
  proxy_base: string;
  enabled: number;
  updated_at: string;
}

const zoneIdParam = (c: Context<AppEnv>): string =>
  validate(zoneIdSchema, c.req.param("zoneId"), "Use a zone id from GET /api/zones.");

/** Run `fn` over `items` with at most `limit` in flight, keeping result order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof CfApiError) return error.toApiError();
  return { code: "unknown", message: "Could not read the ECH setting.", hint: "Try again; check the Worker logs if it persists." };
}

/** Strictly after `previous` even when two writes land in the same millisecond, so `updated_at` works as a version. */
function nextTimestamp(previous: string | null): string {
  const now = new Date().toISOString();
  return previous !== null && now <= previous ? new Date(Date.parse(previous) + 1).toISOString() : now;
}

const conflict = () =>
  new ApiError(409, "conflict", "This zone was changed by someone else.", "Reload the zone list and apply your change again.");

// ---------------------------------------------------------------------------
// GET /api/zones
// ---------------------------------------------------------------------------

zoneRoutes.get("/", async (c) => {
  const client = cf(c);
  let zones;
  try {
    zones = await client.listZones();
  } catch (error) {
    throw toApiError(error);
  }

  const [domainResult, countResult] = await Promise.all([
    c.env.DB.prepare(
      "SELECT id, name, mode, zone_id, proxy_base, enabled, updated_at FROM domains WHERE mode = 'cloudflare' AND zone_id IS NOT NULL",
    ).all<DomainRow>(),
    c.env.DB.prepare("SELECT domain_id, COUNT(*) AS n FROM routes GROUP BY domain_id").all<{ domain_id: string; n: number }>(),
  ]);
  const byZone = new Map(domainResult.results.map((row) => [row.zone_id as string, row]));
  const counts = new Map(countResult.results.map((row) => [row.domain_id, row.n]));

  // Enabled zones get their ECH read first when the subrequest budget cannot cover every zone.
  const ordered = [...zones].sort((a, b) => Number(byZone.get(b.id)?.enabled ?? 0) - Number(byZone.get(a.id)?.enabled ?? 0));
  const toRead = ordered.slice(0, MAX_ECH_READS);
  const echResults = new Map<string, { ech: "on" | "off" | null; echError: ErrorInfo | null }>();
  await mapLimit(toRead, ECH_CONCURRENCY, async (zone) => {
    try {
      echResults.set(zone.id, { ech: await client.getEch(zone.id), echError: null });
    } catch (error) {
      // One zone failing (for example no Zone Settings permission on it) must not fail the list.
      echResults.set(zone.id, { ech: null, echError: errorInfo(error) });
    }
  });
  const skipped: ErrorInfo = {
    code: "ech_not_read",
    message: `ECH was not read: only ${MAX_ECH_READS} zones are checked per request.`,
    hint: "Enable the zones you use; enabled zones are read first.",
  };

  const summary = (zone: { id: string; name: string; status: string | null }, row: DomainRow | undefined, missing: boolean): ZoneSummary => {
    const ech = echResults.get(zone.id) ?? { ech: null, echError: missing ? null : skipped };
    return {
      id: zone.id,
      name: zone.name,
      status: zone.status,
      configured: row !== undefined,
      enabled: row ? row.enabled === 1 : false,
      proxyBase: row?.proxy_base ?? defaultProxyBase(zone.name),
      defaultProxyBase: defaultProxyBase(zone.name),
      routeCount: row ? (counts.get(row.id) ?? 0) : 0,
      ech: ech.ech,
      echError: ech.echError,
      missing,
      updatedAt: row?.updated_at ?? null,
    };
  };

  const live = new Set(zones.map((z) => z.id));
  const body: ZoneListResponse = {
    zones: [
      ...[...zones].sort((a, b) => a.name.localeCompare(b.name)).map((z) => summary(z, byZone.get(z.id), false)),
      // E16: reported, never deleted.
      ...domainResult.results
        .filter((row) => !live.has(row.zone_id as string))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((row) => summary({ id: row.zone_id as string, name: row.name, status: null }, row, true)),
    ],
  };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// PATCH /api/zones/:zoneId
// ---------------------------------------------------------------------------

zoneRoutes.patch("/:zoneId", async (c) => {
  const zoneId = zoneIdParam(c);
  const body = await readJson(c, zonePatchRequestSchema);
  const session = c.get("session");

  let zone;
  try {
    zone = await cf(c).getZone(zoneId);
  } catch (error) {
    if (error instanceof CfApiError && error.code === "not_found") {
      throw new ApiError(404, "zone_not_found", "Cloudflare does not know this zone.", "Reload the zone list; zones removed from Cloudflare are shown as missing.");
    }
    throw toApiError(error);
  }

  let proxyBase: string | null = null;
  if (body.proxyBase !== undefined) {
    const resolved = resolveProxyBase(body.proxyBase, zone.name);
    if (!resolved.ok) {
      throw new ApiError(
        400,
        "invalid_proxy_base",
        resolved.reason === "outside_zone" ? `Proxy base must be ${zone.name} or a subdomain of it.` : "Proxy base is not a valid hostname.",
        `Use ${defaultProxyBase(zone.name)}, another subdomain of ${zone.name}, or leave it empty for ${zone.name} itself.`,
      );
    }
    proxyBase = resolved.proxyBase;
  }

  const db = c.env.DB;
  const rows = (
    await db
      .prepare("SELECT id, name, mode, zone_id, proxy_base, enabled, updated_at FROM domains WHERE zone_id = ?1 OR name = ?2")
      .bind(zoneId, zone.name)
      .all<DomainRow>()
  ).results;
  const existing = rows.find((r) => r.mode === "cloudflare" && r.zone_id === zoneId) ?? null;
  const clash = rows.find((r) => r !== existing);
  if (clash) {
    throw new ApiError(409, "domain_name_taken", `${zone.name} is already registered as another domain.`, "Remove the other entry first.");
  }
  if (body.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== (existing?.updated_at ?? null)) throw conflict();

  const enabled = body.enabled ?? (existing ? existing.enabled === 1 : false);
  const base = proxyBase ?? existing?.proxy_base ?? defaultProxyBase(zone.name);
  const updatedAt = nextTimestamp(existing?.updated_at ?? null);

  // Both writes are conditional, so a concurrent change loses cleanly instead of overwriting (E14).
  const result = existing
    ? await db
        .prepare("UPDATE domains SET enabled = ?1, proxy_base = ?2, updated_at = ?3 WHERE id = ?4 AND updated_at = ?5")
        .bind(enabled ? 1 : 0, base, updatedAt, existing.id, existing.updated_at)
        .run()
    : await db
        .prepare(
          `INSERT INTO domains (id, name, mode, zone_id, host_zone_id, proxy_base, enabled, created_at, updated_at)
           VALUES (?1, ?2, 'cloudflare', ?3, NULL, ?4, ?5, ?6, ?6) ON CONFLICT DO NOTHING`,
        )
        .bind(crypto.randomUUID(), zone.name, zoneId, base, enabled ? 1 : 0, updatedAt)
        .run();
  if (result.meta.changes !== 1) throw conflict();

  await audit(db, {
    actor: session.username,
    action: "zone.update",
    subject: zone.name,
    result: "ok",
    detail: `${existing ? "updated" : "created"} enabled=${enabled} proxy_base=${base}`,
  });
  const response: ZonePatchResponse = { zone: { id: zoneId, name: zone.name, enabled, proxyBase: base, updatedAt } };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// POST /api/zones/:zoneId/ech-off  (the only place the admin changes a zone setting)
// ---------------------------------------------------------------------------

zoneRoutes.post("/:zoneId/ech-off", async (c) => {
  const zoneId = zoneIdParam(c);
  const session = c.get("session");
  const client = cf(c);
  const known = await c.env.DB.prepare("SELECT name FROM domains WHERE zone_id = ?1").bind(zoneId).first<{ name: string }>();
  const subject = known?.name ?? zoneId;

  let ech: "on" | "off";
  try {
    ech = await client.setEch(zoneId, "off");
  } catch (error) {
    await auditBestEffort(c.env.DB, {
      actor: session.username,
      action: "zone.ech_off",
      subject,
      result: "error",
      detail: error instanceof CfApiError ? error.code : "unknown",
    });
    throw toApiError(error);
  }

  // Re-read so the answer is what Cloudflare reports now, not what the PATCH echoed.
  let verified = false;
  try {
    ech = await client.getEch(zoneId);
    verified = true;
  } catch {
    // Keep the PATCH result; `verified: false` tells the caller.
  }
  await auditBestEffort(c.env.DB, { actor: session.username, action: "zone.ech_off", subject, result: "ok", detail: `ech=${ech} verified=${verified}` });
  const response: EchOffResponse = { zoneId, ech, verified };
  return c.json(response);
});
