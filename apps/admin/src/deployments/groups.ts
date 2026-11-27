import {
  PROPAGATION_NOTE,
  convexUrls,
  deploymentListQuerySchema,
  deploymentPatchQuerySchema,
  deploymentPatchRequestSchema,
  groupIdSchema,
  parseDeploymentInput,
  primaryPatchRequestSchema,
  type ApiWarning,
  type DeploymentAffectedRoute,
  type DeploymentDeleteResponse,
  type DeploymentDeleteRouteResult,
  type DeploymentDetailResponse,
  type DeploymentListResponse,
  type DeploymentPatchResponse,
  type PrimaryPatchResponse,
  type ProbeSide,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson, readQuery, validate } from "../http.js";
import { probeOrigin } from "../probe.js";
import { nextTimestamp } from "../time.js";
import { deleteRouteResumable } from "./delete.js";
import { deploymentNotFound, groupVersion, hostnameNotFound, pairRoutes, readEchByZone, splitGroups, staleDeployment, toDeploymentDto } from "./group-model.js";
import { kvWriteFailed, putRouteKv } from "./kv.js";
import { dbError, echZoneId, isExternal, kindOf, loadGroup, ROUTE_SELECT, type RouteRow } from "./model.js";
import { switchPrimary } from "./primary.js";
import { reminderFor } from "../external/custom-hostname.js";
import { describeProbe } from "./provision.js";

export const groupRoutes = new Hono<AppEnv>();

/** Upper bound for one list response, as for `GET /api/routes`. */
const MAX_LIST_ROWS = 500;

const groupParam = (c: Context<AppEnv>): string => validate(groupIdSchema, c.req.param("groupId"), "Use a deployment id from GET /api/deployments.");

const busy = () => new ApiError(409, "route_busy", "A route of this deployment is still being created.", "Wait for it to finish, or delete it if it is stuck.");

// ---------------------------------------------------------------------------
// GET /api/deployments  and  GET /api/deployments/:groupId
// ---------------------------------------------------------------------------

/**
 * ECH comes from at most one live read per distinct zone (capped at `MAX_ECH_ZONES`), never per hostname;
 * `?ech=0` skips the reads. There is no stored ECH state to reuse: `POST /api/routes/:id/check` reports it
 * but does not persist it.
 */
groupRoutes.get("/", async (c) => {
  const q = readQuery(c, deploymentListQuerySchema);
  const { results } = await c.env.DB.prepare(`${ROUTE_SELECT} ORDER BY r.created_at DESC, r.deployment_group, r.kind, r.hostname LIMIT ${MAX_LIST_ROWS}`).all<RouteRow>();
  // No deployments, nothing to read: the list also works before Cloudflare is configured (fresh install, local development).
  const ech = q.ech && results.length > 0 ? await readEchByZone(cf(c), results.map(echZoneId)) : new Map<string, boolean | null>();
  const body: DeploymentListResponse = { deployments: splitGroups(results).map((rows) => toDeploymentDto(rows, ech)) };
  return c.json(body);
});

groupRoutes.get("/:groupId", async (c) => {
  const q = readQuery(c, deploymentListQuerySchema);
  const rows = (await loadGroup(c.env.DB, groupParam(c))).results;
  if (rows.length === 0) throw deploymentNotFound();
  const ech = q.ech ? await readEchByZone(cf(c), rows.map(echZoneId)) : new Map<string, boolean | null>();
  const body: DeploymentDetailResponse = { deployment: toDeploymentDto(rows, ech) };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// PATCH /api/deployments/:groupId/primary  (E14)
// ---------------------------------------------------------------------------

/** One batch (see primary.ts) guarded by the group's version, so a concurrent change loses cleanly. */
groupRoutes.patch("/:groupId/primary", async (c) => {
  const group = groupParam(c);
  const body = await readJson(c, primaryPatchRequestSchema);
  const session = c.get("session");
  const db = c.env.DB;
  const fail = async (error: ApiError): Promise<never> => {
    await auditBestEffort(db, { actor: session.username, action: "deployment.primary", subject: body.hostname, result: "error", detail: `rejected: ${error.code} group=${group}` });
    throw error;
  };

  const rows = (await loadGroup(db, group)).results;
  if (rows.length === 0) throw deploymentNotFound();
  const version = groupVersion(rows);
  if (body.expectedUpdatedAt !== version) return fail(staleDeployment());
  const { aliases } = pairRoutes(rows);
  const target = aliases.find((a) => a.cloud.hostname === body.hostname);
  if (!target) return fail(hostnameNotFound(body.hostname, aliases.map((a) => a.cloud.hostname)));
  if (target.cloud.is_primary === 1) {
    const unchanged: PrimaryPatchResponse = { group, primary: target.cloud.hostname, changed: false, updatedAt: version };
    return c.json(unchanged);
  }
  if ([target.cloud, target.site].some((r) => r?.status === "provisioning")) return fail(busy());

  const ts = nextTimestamp(version);
  const current = aliases.find((a) => a.cloud.is_primary === 1)?.cloud.id ?? null;
  let moved: boolean;
  try {
    moved = await switchPrimary(db, { group, fromId: current, toId: target.cloud.id, ts, expectedVersion: version });
  } catch {
    return fail(dbError());
  }
  if (!moved) return fail(staleDeployment());
  await auditBestEffort(db, { actor: session.username, action: "deployment.primary", subject: target.cloud.hostname, result: "ok", detail: `group=${group} from=${aliases.find((a) => a.cloud.id === current)?.cloud.hostname ?? "none"}` });
  const response: PrimaryPatchResponse = { group, primary: target.cloud.hostname, changed: true, updatedAt: ts };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// PATCH /api/deployments/:groupId  (E23: target / label of the whole group)
// ---------------------------------------------------------------------------

const WRITE_ROUTE = "UPDATE routes SET target_url = ?3, project_label = ?4, updated_at = ?5 WHERE id = ?1 AND updated_at = ?2";

interface Change {
  row: RouteRow;
  to: string;
  label: string | null;
}

/** Put the rows back to what they were (conditional on the timestamp the write used). Returns false if that failed. */
async function revertRows(db: D1Database, applied: Change[], ts: string): Promise<boolean> {
  if (applied.length === 0) return true;
  try {
    await db.batch(applied.map((a) => db.prepare(WRITE_ROUTE).bind(a.row.id, ts, a.row.target_url, a.row.project_label, a.row.updated_at)));
    return true;
  } catch {
    return false;
  }
}

async function markError(db: D1Database, ids: string[], detail: string): Promise<void> {
  for (const id of ids) {
    await db.prepare("UPDATE routes SET status = 'error', status_detail = ?2 WHERE id = ?1").bind(id, detail).run().catch(() => console.error("patch_mark_error_failed"));
  }
}

/**
 * A new target applies to EVERY route of the group, or to none. The new deployment name is validated once and
 * both origins are derived from it. Sequence: probe (E6, `saveAnyway` as in create), one D1 batch that updates
 * all rows (conditional on each row's `updated_at`, so a concurrent edit loses, E14), then a KV put per
 * enabled route. If a KV put fails, the KV keys already written are put back to the old target and the D1
 * rows are restored in one batch, so the group is never half-switched. If a restore step itself fails the
 * affected routes are marked `error` with a detail, as in `PATCH /api/routes/:id`.
 *
 * `?dryRun=1` lists the affected hostnames and the derived URLs and writes nothing (also never fails on the
 * probe; the answer is a warning). Subrequests (measured, full group of 5 hostnames = 10 routes): 16 on success and\n * 27 when the last KV put fails and everything is put back; 2 probes included.
 */
groupRoutes.patch("/:groupId", async (c) => {
  const group = groupParam(c);
  const { dryRun } = readQuery(c, deploymentPatchQuerySchema);
  const body = await readJson(c, deploymentPatchRequestSchema);
  const session = c.get("session");
  const db = c.env.DB;

  const rows = (await loadGroup(db, group)).results;
  if (rows.length === 0) throw deploymentNotFound();
  if (rows.some((r) => r.status === "provisioning")) throw busy();
  const version = groupVersion(rows);
  if (body.expectedUpdatedAt !== version) throw staleDeployment();

  let urls: ReturnType<typeof convexUrls> | null = null;
  if (body.target !== undefined) {
    const deployment = parseDeploymentInput(body.target);
    if (deployment === null) {
      throw new ApiError(
        400,
        "invalid_target",
        "Target is not a Convex deployment.",
        "Paste a deployment name such as gallant-civet-568, or an https://<name>.convex.cloud or https://<name>.convex.site URL.",
      );
    }
    urls = convexUrls(deployment);
  }
  const labelGiven = body.projectLabel !== undefined;
  const changes: Change[] = rows
    .map((row) => ({ row, to: urls ? urls[kindOf(row)] : row.target_url, label: labelGiven ? (body.projectLabel ?? null) : row.project_label }))
    .filter((ch) => ch.to !== ch.row.target_url || ch.label !== ch.row.project_label);
  const affected: DeploymentAffectedRoute[] = changes.map(({ row, to }) => ({
    id: row.id,
    hostname: row.hostname,
    kind: kindOf(row),
    enabled: row.enabled === 1,
    from: row.target_url,
    to,
  }));
  const label = labelGiven ? (body.projectLabel ?? null) : (rows.find((r) => r.is_primary === 1) ?? rows[0])!.project_label;

  // E6: only origins that actually change are probed.
  const warnings: ApiWarning[] = [];
  const toProbe = [...new Set(changes.filter((ch) => ch.to !== ch.row.target_url).map((ch) => ch.to))];
  if (toProbe.length > 0) {
    const probes = await Promise.all(toProbe.map((url) => probeOrigin(url, c.get("deps").fetch)));
    const failed = probes.filter((p) => !p.ok);
    if (failed.length > 0) {
      const message = `The Convex deployment did not answer: ${failed.map(describeProbe).join("; ")}.`;
      if (!dryRun && !body.saveAnyway) {
        await auditBestEffort(db, { actor: session.username, action: "deployment.update", subject: group, result: "error", detail: "rejected: target_unreachable" });
        throw new ApiError(
          422,
          "target_unreachable",
          message,
          "Check the deployment name, or resend with saveAnyway: true to switch anyway.",
          {},
          { probes: toProbe.map((url, i) => ({ kind: url.endsWith(".convex.site") ? "site" : "cloud", ...(probes[i] as ProbeSide) })) },
        );
      }
      warnings.push({ code: "target_unreachable", message: dryRun ? message : `${message} The target was switched anyway.` });
    }
  }

  const response = (updatedAt: string, note: string | null): DeploymentPatchResponse => ({ group, dryRun, affected, projectLabel: label, updatedAt, warnings, note });
  if (dryRun || changes.length === 0) return c.json(response(version, null));

  // ---- apply: D1 (one batch), then KV ----
  const ts = nextTimestamp(version);
  let results: D1Result[];
  try {
    results = await db.batch(changes.map((ch) => db.prepare(WRITE_ROUTE).bind(ch.row.id, ch.row.updated_at, ch.to, ch.label, ts)));
  } catch {
    await auditBestEffort(db, { actor: session.username, action: "deployment.update", subject: group, result: "error", detail: "database write failed; nothing changed" });
    throw dbError();
  }
  const applied = changes.filter((_, i) => results[i]?.meta.changes === 1);
  if (applied.length !== changes.length) {
    // A route was edited between the read and the write: put back what did apply.
    const reverted = await revertRows(db, applied, ts);
    if (!reverted) await markError(db, applied.map((a) => a.row.id), "A concurrent edit interrupted a group change and it could not be reverted. Send the edit again.");
    await auditBestEffort(db, { actor: session.username, action: "deployment.update", subject: group, result: "error", detail: `conflict; ${reverted ? "reverted" : "NOT reverted, routes marked error"}` });
    throw staleDeployment();
  }

  const kvWrites = changes.filter((ch) => ch.row.enabled === 1 && ch.to !== ch.row.target_url);
  const touched: Change[] = [];
  try {
    for (const ch of kvWrites) {
      touched.push(ch); // a failed put may still have landed, so it is restored too
      await putRouteKv(c.env.RELAY_ROUTES, ch.row.hostname, ch.to);
    }
  } catch {
    const kvLeft: string[] = [];
    for (const ch of touched) {
      try {
        await putRouteKv(c.env.RELAY_ROUTES, ch.row.hostname, ch.row.target_url);
      } catch {
        kvLeft.push(ch.row.id);
      }
    }
    const reverted = await revertRows(db, changes, ts);
    if (!reverted) await markError(db, changes.map((a) => a.row.id), "A group change failed and could not be reverted; KV and the database may disagree. Send the edit again, or delete the deployment.");
    else if (kvLeft.length > 0) await markError(db, kvLeft, "KV may be out of sync after a failed group edit. Send the edit again, or delete the deployment.");
    await auditBestEffort(db, {
      actor: session.username,
      action: "deployment.update",
      subject: group,
      result: "error",
      detail: `kv put failed at ${touched[touched.length - 1]?.row.hostname}; ${reverted ? "database reverted" : "database NOT reverted"}; kv restore failed for ${kvLeft.length} route(s)`,
    });
    throw kvWriteFailed(
      reverted && kvLeft.length === 0
        ? "Every route was put back to the previous target; try again."
        : "The change could not be fully reverted; the affected routes are marked error. Send the edit again, or delete the deployment.",
    );
  }

  await auditBestEffort(db, {
    actor: session.username,
    action: "deployment.update",
    subject: group,
    result: "ok",
    detail: `routes=${changes.length}${urls ? ` target=${urls.cloud}` : ""}${labelGiven ? " projectLabel" : ""} hostnames=${changes.map((ch) => ch.row.hostname).join(",")}`,
  });
  return c.json(response(ts, PROPAGATION_NOTE));
});

// ---------------------------------------------------------------------------
// DELETE /api/deployments/:groupId
// ---------------------------------------------------------------------------

/**
 * Deletes every route of the group with the resumable delete of `DELETE /api/routes/:id` (KV key, Custom
 * Domain, row), one route after the other, and does not stop at the first failure. All gone: 200 with one
 * `deleted` entry per route. Otherwise 502 `deployment_delete_incomplete` whose `details.routes` holds the
 * per-route outcome; each failed route stays as `error` (with the stage it stopped at), and calling the same
 * DELETE again resumes (routes that are already gone are no longer in the group). Subrequests (measured):\n * 33 for the full group of 10 routes (3 per route plus session, group read and audit).
 */
groupRoutes.delete("/:groupId", async (c) => {
  const group = groupParam(c);
  const session = c.get("session");
  const db = c.env.DB;
  const rows = (await loadGroup(db, group)).results;
  if (rows.length === 0) throw deploymentNotFound();
  const ctx = { db, kv: c.env.RELAY_ROUTES, client: cf(c), service: c.env.RELAY_WORKER_NAME };

  // Aliases that are not primary first, so the primary flag moves as little as possible while this runs.
  const ordered = [...rows].sort((a, b) => a.is_primary - b.is_primary || a.kind.localeCompare(b.kind) || a.hostname.localeCompare(b.hostname));
  const results: DeploymentDeleteRouteResult[] = [];
  for (const row of ordered) {
    const outcome = await deleteRouteResumable(ctx, row);
    const base = { id: row.id, hostname: row.hostname, kind: kindOf(row) };
    results.push(
      outcome.ok
        ? { ...base, outcome: "deleted", stage: null, error: null }
        : { ...base, outcome: "error", stage: outcome.stage, error: { code: outcome.failure.code, message: outcome.failure.message } },
    );
  }

  const failed = results.filter((r) => r.outcome === "error");
  const hostnames = rows.map((r) => r.hostname).join(",");
  if (failed.length > 0) {
    await auditBestEffort(db, {
      actor: session.username,
      action: "deployment.delete",
      subject: group,
      result: "error",
      detail: `deleted ${results.length - failed.length} of ${results.length}; failed: ${failed.map((r) => `${r.hostname}@${r.stage}:${r.error?.code}`).join(", ")}`,
    });
    throw new ApiError(
      502,
      "deployment_delete_incomplete",
      `${failed.length} of ${results.length} routes could not be deleted.`,
      "The failed routes are kept with status error. Send the same DELETE again to resume; routes already deleted are not touched.",
      {},
      { group, routes: results },
    );
  }
  await auditBestEffort(db, { actor: session.username, action: "deployment.delete", subject: group, result: "ok", detail: `routes=${results.length} hostnames=${hostnames}` });
  const response: DeploymentDeleteResponse = { deleted: true, group, routes: results, reminder: reminderFor(rows) };
  return c.json(response);
});
