import {
  PROPAGATION_NOTE,
  buildEnvLines,
  convexUrls,
  parseDeploymentInput,
  routeIdSchema,
  routeListQuerySchema,
  routePatchRequestSchema,
  type RouteDeleteResponse,
  type RouteDetailResponse,
  type RouteKind,
  type RouteListResponse,
  type RoutePatchResponse,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson, readQuery, validate } from "../http.js";
import { nextTimestamp } from "../time.js";
import { runRouteCheck } from "./check.js";
import { buildDnsRecordsCard, reminderFor } from "../external/custom-hostname.js";
import { readCustomHostname } from "../external/check.js";
import { CfApiError } from "@convex-relay/cf-client";
import { deleteRouteKv, kvWriteFailed, putRouteKv } from "./kv.js";
import { deleteRouteResumable } from "./delete.js";
import { dbError, isExternal, kindOf, loadGroup, loadRoute, routeNotFound, ROUTE_SELECT, staleRoute, toDto, type RouteRow } from "./model.js";

export const routeRoutes = new Hono<AppEnv>();

/** Upper bound for one list response; a free-plan install has a handful of routes. */
const MAX_LIST_ROWS = 500;

const routeIdParam = (c: Context<AppEnv>): string => validate(routeIdSchema, c.req.param("id"), "Use a route id from GET /api/routes.");

// ---------------------------------------------------------------------------
// GET /api/routes
// ---------------------------------------------------------------------------

routeRoutes.get("/", async (c) => {
  const q = readQuery(c, routeListQuerySchema);
  const where: string[] = [];
  const binds: unknown[] = [];
  const add = (clause: string, value: unknown) => {
    binds.push(value);
    where.push(clause.replace("?", `?${binds.length}`));
  };
  if (q.domainId !== null) add("r.domain_id = ?", q.domainId);
  if (q.status !== null) add("r.status = ?", q.status);
  // instr(), not LIKE: the search text needs no wildcard escaping. Hostnames are stored lower-case.
  if (q.q !== null) add("instr(r.hostname, ?) > 0", q.q);
  const sql = `${ROUTE_SELECT}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY r.created_at DESC, r.deployment_group, r.kind, r.hostname LIMIT ${MAX_LIST_ROWS}`;
  const { results } = await c.env.DB.prepare(sql)
    .bind(...binds)
    .all<RouteRow>();
  const body: RouteListResponse = { routes: results.map(toDto) };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// GET /api/routes/:id
// ---------------------------------------------------------------------------

routeRoutes.get("/:id", async (c) => {
  const row = await loadRoute(c.env.DB, routeIdParam(c));
  if (!row) throw routeNotFound();
  const group = (await loadGroup(c.env.DB, row.deployment_group)).results;
  const hostnameOf = (kind: RouteKind) => group.find((r) => kindOf(r) === kind)?.hostname ?? null;
  const dnsRecords = isExternal(row) ? await loadDnsRecords(c, row) : null;
  const body: RouteDetailResponse = {
    route: toDto(row),
    domain: { id: row.domain_id, name: row.domain_name, mode: row.domain_mode, proxyBase: row.proxy_base, enabled: row.domain_enabled === 1 },
    siblings: group.filter((r) => r.id !== row.id).map(toDto),
    url: `https://${row.hostname}`,
    env: buildEnvLines(hostnameOf("cloud"), hostnameOf("site")),
    dnsRecords,
  };
  return c.json(body);
});

/**
 * Mode B: the records card, live from Cloudflare (custom hostname + the host zone's fallback origin). A Cloudflare
 * failure never fails the route detail: the card then carries the error and the CNAME with an unknown state.
 */
async function loadDnsRecords(c: Context<AppEnv>, row: RouteRow) {
  const client = cf(c);
  try {
    const [host, fallback] = await Promise.all([
      readCustomHostname(client, row),
      row.host_zone_id === null ? Promise.resolve(null) : client.getFallbackOrigin(row.host_zone_id).catch(() => null),
    ]);
    return buildDnsRecordsCard({ row, host, fallbackOrigin: fallback?.origin ?? null });
  } catch (error) {
    const code = error instanceof ApiError ? error.code : error instanceof CfApiError ? error.code : "unknown";
    return buildDnsRecordsCard({ row, host: null, fallbackOrigin: null, readError: `Cloudflare could not be read right now (${code}). Try again in a moment.` });
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/routes/:id
// ---------------------------------------------------------------------------

/** A pasted URL fixes the kind; a bare name takes the kind of the route being edited. */
export function resolveRouteTarget(input: string, kind: RouteKind): string {
  const value = input.trim().toLowerCase();
  const deployment = parseDeploymentInput(value);
  if (deployment === null) {
    throw new ApiError(
      400,
      "invalid_target",
      "Target is not a Convex deployment.",
      "Paste a deployment name such as gallant-civet-568, or an https://<name>.convex.cloud or https://<name>.convex.site URL.",
    );
  }
  if (/[./:]/.test(value)) {
    const pastedKind: RouteKind = new URL(value).hostname.endsWith(".convex.site") ? "site" : "cloud";
    if (pastedKind !== kind) {
      throw new ApiError(
        400,
        "target_kind_mismatch",
        `This is a .convex.${kind === "cloud" ? "cloud" : "site"} route, but the target is a .convex.${pastedKind === "cloud" ? "cloud" : "site"} URL.`,
        "Paste the deployment name or a URL of the same kind; the other route of the deployment is edited on its own.",
      );
    }
  }
  return convexUrls(deployment)[kind];
}

interface Editable {
  target_url: string;
  project_label: string | null;
  enabled: number;
  status: string;
  status_detail: string | null;
}

/** Conditional write: succeeds only while `updated_at` still equals `expected` (E14). */
async function writeEditable(db: D1Database, id: string, expected: string, nextUpdatedAt: string, v: Editable): Promise<boolean> {
  const result = await db
    .prepare("UPDATE routes SET target_url = ?3, project_label = ?4, enabled = ?5, status = ?6, status_detail = ?7, updated_at = ?8 WHERE id = ?1 AND updated_at = ?2")
    .bind(id, expected, v.target_url, v.project_label, v.enabled, v.status, v.status_detail, nextUpdatedAt)
    .run();
  return result.meta.changes === 1;
}

/** What a re-enabled route goes back to: `active` if it was active when disabled, otherwise it is checked again. */
const statusBeforeDisable = (detail: string | null): "active" | "pending_cert" => (/\(was active\)/.test(detail ?? "") ? "active" : "pending_cert");

routeRoutes.patch("/:id", async (c) => {
  const id = routeIdParam(c);
  const body = await readJson(c, routePatchRequestSchema);

  const row = await loadRoute(c.env.DB, id);
  if (!row) throw routeNotFound();
  if (body.expectedUpdatedAt !== row.updated_at) throw staleRoute();
  return c.json(await patchRoute(c, row, body));
});

/**
 * Apply an edit to one route: D1 first (conditional on `updated_at`, E14), then KV, reverting D1 if KV
 * fails. Shared by `PATCH /api/routes/:id` and the import (which passes `audit: false` and writes one
 * summary entry instead). The caller has already checked `expectedUpdatedAt`.
 */
export async function patchRoute(
  c: Context<AppEnv>,
  row: RouteRow,
  body: { target?: string | undefined; projectLabel?: string | null | undefined; enabled?: boolean | undefined },
  options: { audit?: boolean } = {},
): Promise<RoutePatchResponse> {
  const id = row.id;
  const session = c.get("session");
  const db = c.env.DB;
  const auditOn = options.audit !== false;
  if (row.status === "provisioning") {
    throw new ApiError(409, "route_busy", "This route is still being created.", "Wait for it to finish, or delete it if it is stuck.");
  }

  const kind = kindOf(row);
  const wasEnabled = row.enabled === 1;
  const enabled = body.enabled ?? wasEnabled;
  const target = body.target === undefined ? row.target_url : resolveRouteTarget(body.target, kind);
  const label = body.projectLabel === undefined ? row.project_label : body.projectLabel;

  let status = row.status;
  let statusDetail = row.status_detail;
  if (wasEnabled && !enabled) {
    status = "disabled";
    statusDetail = `Disabled by the owner (was ${row.status}).`;
  } else if (!wasEnabled && enabled) {
    status = statusBeforeDisable(row.status_detail);
    statusDetail = null;
  }

  const before: Editable = { target_url: row.target_url, project_label: row.project_label, enabled: row.enabled, status: row.status, status_detail: row.status_detail };
  const after: Editable = { target_url: target, project_label: label, enabled: enabled ? 1 : 0, status, status_detail: statusDetail };
  const changed = [
    target !== row.target_url ? "target" : null,
    label !== row.project_label ? "projectLabel" : null,
    enabled !== wasEnabled ? "enabled" : null,
  ].filter((f): f is string => f !== null);

  // Keep the D1 write first, so a concurrent edit loses cleanly (E14) before KV is touched.
  const updatedAt = nextTimestamp(row.updated_at);
  let wrote: boolean;
  try {
    wrote = await writeEditable(db, id, row.updated_at, updatedAt, after);
  } catch {
    throw dbError();
  }
  if (!wrote) throw staleRoute();

  // KV follows D1: serving routes are written, disabled ones removed. A label-only edit needs no KV call.
  const kvAction = enabled ? (target !== row.target_url || !wasEnabled ? "put" : null) : wasEnabled ? "delete" : null;
  if (kvAction !== null) {
    try {
      if (kvAction === "put") await putRouteKv(c.env.RELAY_ROUTES, row.hostname, target);
      else await deleteRouteKv(c.env.RELAY_ROUTES, row.hostname);
    } catch {
      let reverted = false;
      try {
        reverted = await writeEditable(db, id, updatedAt, row.updated_at, before);
      } catch {
        reverted = false;
      }
      if (!reverted) {
        await db
          .prepare("UPDATE routes SET status = 'error', status_detail = ?2 WHERE id = ?1")
          .bind(id, "KV may be out of sync after a failed edit. Send PATCH again to retry, or DELETE to remove the route.")
          .run()
          .catch(() => console.error("patch_mark_error_failed"));
      }
      if (auditOn) await auditBestEffort(db, {
        actor: session.username,
        action: "route.update",
        subject: row.hostname,
        result: "error",
        detail: `kv ${kvAction} failed; ${reverted ? "reverted" : "NOT reverted, route marked error"}; fields=${changed.join(",")}`,
      });
      throw kvWriteFailed(reverted ? "Your change was reverted; try again." : "The change could not be reverted, so the route is marked error. Send the edit again or delete the route.");
    }
  }

  if (auditOn) await auditBestEffort(db, {
    actor: session.username,
    action: "route.update",
    subject: row.hostname,
    result: "ok",
    detail: `fields=${changed.join(",") || "none"}${changed.includes("target") ? ` target=${target}` : ""}${changed.includes("enabled") ? ` enabled=${enabled}` : ""}`,
  });
  const updated = (await loadRoute(db, id)) ?? row;
  return { route: toDto(updated), note: PROPAGATION_NOTE };
}

// ---------------------------------------------------------------------------
// DELETE /api/routes/:id
// ---------------------------------------------------------------------------

/**
 * Order: KV key (stops serving), detach the Custom Domain, delete the D1 row. Stops at the first
 * failure and keeps the row with status `error`; calling DELETE again resumes. "Already gone" is success.
 */
routeRoutes.delete("/:id", async (c) => {
  const id = routeIdParam(c);
  const session = c.get("session");
  const db = c.env.DB;
  const row = await loadRoute(db, id);
  if (!row) throw routeNotFound();
  const client = cf(c);

  const outcome = await deleteRouteResumable({ db, kv: c.env.RELAY_ROUTES, client, service: c.env.RELAY_WORKER_NAME }, row);
  if (!outcome.ok) {
    const { failure, stage, detail } = outcome;
    await auditBestEffort(db, { actor: session.username, action: "route.delete", subject: row.hostname, result: "error", detail });
    throw new ApiError(failure.status, failure.code, failure.message, `${failure.hint} The route is kept; send DELETE again to resume.`, failure.headers, {
      ...failure.details,
      stage,
    });
  }

  await auditBestEffort(db, { actor: session.username, action: "route.delete", subject: row.hostname, result: "ok", detail: `group=${row.deployment_group} kind=${row.kind}` });
  const response: RouteDeleteResponse = { deleted: true, id, hostname: row.hostname, reminder: reminderFor([row]) };
  return c.json(response);
});
// ---------------------------------------------------------------------------
// POST /api/routes/:id/check
// ---------------------------------------------------------------------------

/** `?refresh=1` (the Re-check button) also restarts Cloudflare's validation of a pending Mode B hostname. */
routeRoutes.post("/:id/check", async (c) => {
  const refresh = ["1", "true"].includes(c.req.query("refresh") ?? "");
  return c.json(await runRouteCheck(c, routeIdParam(c), { refresh }));
});
