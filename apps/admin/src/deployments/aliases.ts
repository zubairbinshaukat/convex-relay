import {
  MAX_ALIASES_PER_DEPLOYMENT,
  PROPAGATION_NOTE,
  groupIdSchema,
  hostnameAddRequestSchema,
  hostnameKeySchema,
  hostnameRemoveRequestSchema,
  parseDeploymentInput,
  type HostnameAddResponse,
  type HostnameRemoveResponse,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readOptionalJson, readJson, validate } from "../http.js";
import { nextTimestamp } from "../time.js";
import { detachRoute, markDeleteIncomplete } from "./delete.js";
import { buildHostnameDto, deploymentNotFound, echWarning, groupVersion, hostnameNotFound, pairRoutes, readEchByZone } from "./group-model.js";
import { dbError, errorLabel, loadGroup, type RouteRow } from "./model.js";
import { primarySwapStatements } from "./primary.js";
import { loadCreatableDomain, planRoutes, preflightRoutes, provisionRoutes, requireRelayService } from "./provision.js";
import { reminderFor } from "../external/custom-hostname.js";

export const aliasRoutes = new Hono<AppEnv>();

const groupParam = (c: Context<AppEnv>): string => validate(groupIdSchema, c.req.param("groupId"), "Use a deployment id from GET /api/deployments.");

const busy = () => new ApiError(409, "route_busy", "A route of this deployment is still being created.", "Wait for it to finish, or delete it if it is stuck.");

// ---------------------------------------------------------------------------
// POST /api/deployments/:groupId/hostnames  (add an alias, PRD 4.5.2, E24)
// ---------------------------------------------------------------------------

/**
 * Creates the new cloud (+ site) routes through the same pipeline as `POST /api/deployments` (E1-E5, E7,
 * rollback), pointing at the deployment's current targets. No probe: the targets are already in use.
 * An alias on a zone whose ECH is on is allowed with an `ech_on` warning (E24).
 *
 * Subrequests (measured by a test): 19 for a pair (11 D1, 6 Cloudflare, 2 KV) and 20 when the second route fails and\n * both routes are rolled back.
 */
aliasRoutes.post("/:groupId/hostnames", async (c) => {
  const group = groupParam(c);
  const body = await readJson(c, hostnameAddRequestSchema);
  const session = c.get("session");
  const db = c.env.DB;
  requireRelayService(c);
  const client = cf(c);

  let checked;
  try {
    const rows = (await loadGroup(db, group)).results;
    if (rows.length === 0) throw deploymentNotFound();
    if (rows.some((r) => r.status === "provisioning")) throw busy();
    const { aliases } = pairRoutes(rows);
    if (aliases.length >= MAX_ALIASES_PER_DEPLOYMENT) {
      throw new ApiError(
        409,
        "too_many_hostnames",
        `A deployment can have at most ${MAX_ALIASES_PER_DEPLOYMENT} hostnames.`,
        "Remove a hostname you no longer use, then add this one.",
        {},
        { max: MAX_ALIASES_PER_DEPLOYMENT },
      );
    }
    const lead = aliases.find((a) => a.cloud.is_primary === 1) ?? aliases[0];
    const deployment = lead ? parseDeploymentInput(lead.cloud.target_url) : null;
    if (!lead || deployment === null) {
      throw new ApiError(409, "deployment_incomplete", "This deployment has no cloud route with a valid target.", "Fix or delete the deployment's routes first.");
    }
    const domain = await loadCreatableDomain(db, body.domainId);
    const planned = planRoutes({ name: body.name, target: deployment, includeSite: body.includeSite ?? lead.site !== null }, domain.proxy_base);
    const warnings = await preflightRoutes(c, domain, planned, { probe: false });
    // E24: not an error, a warning. A failed read just means no warning.
    if ((await readEchByZone(client, [domain.zoneId])).get(domain.zoneId) === true) {
      const external = domain.mode === "external";
      warnings.push(echWarning(external ? (domain.host_zone_name ?? domain.name) : domain.name, domain.zoneId, external));
    }
    checked = { domain, planned, warnings, label: lead.cloud.project_label };
  } catch (error) {
    if (error instanceof ApiError) {
      await auditBestEffort(db, {
        actor: session.username,
        action: "deployment.hostname_add",
        subject: `${body.name} on ${body.domainId}`,
        result: "error",
        detail: `rejected: ${error.code} group=${group}`,
      });
    }
    throw error;
  }
  const { domain, planned, warnings, label } = checked;
  const hostnames = planned.map((p) => p.hostname);

  const routes = await provisionRoutes(c, { group, projectLabel: label, domain, planned, primaryHostname: null, action: "deployment.hostname_add" });

  await auditBestEffort(db, {
    actor: session.username,
    action: "deployment.hostname_add",
    subject: hostnames[0] ?? null,
    result: "ok",
    detail: `group=${group} hostnames=${hostnames.join(",")}`,
  });
  const cloud = routes.find((r) => r.kind === "cloud")!;
  const site = routes.find((r) => r.kind === "site") ?? null;
  const echOn = warnings.some((w) => w.code === "ech_on") ? true : null;
  const response: HostnameAddResponse = {
    group,
    hostname: buildHostnameDto(cloud, site, false, echOn),
    routes,
    warnings,
    note: PROPAGATION_NOTE,
  };
  return c.json(response, 201);
});

// ---------------------------------------------------------------------------
// DELETE /api/deployments/:groupId/hostnames/:name  (remove an alias, E21, E22)
// ---------------------------------------------------------------------------

/**
 * `:name` is the FULL hostname of the alias's CLOUD route (`quiz.proxy.rulebox.org`); the site route of the
 * pair goes with it. The last hostname cannot be removed (409 `last_hostname`: delete the deployment). The
 * primary needs `newPrimary` (JSON body or query string; the query wins), else 409 `primary_required`.
 *
 * Order: both routes are detached first (KV key, Custom Domain; idempotent, resumable). Only when both are
 * gone does ONE D1 batch move the primary flag and delete both rows, so the primary never points at a
 * removed hostname: if anything fails before that batch, the old primary is still the primary and the
 * alias rows stay as `error`; send the same DELETE again (with `newPrimary` again) to resume.
 *
 * Subrequests (measured): 9 for a pair with a primary move (5 D1, 2 KV, 2 Cloudflare).
 */
aliasRoutes.delete("/:groupId/hostnames/:name", async (c) => {
  const group = groupParam(c);
  const name = validate(hostnameKeySchema, c.req.param("name"), "Use the full cloud hostname of the alias.");
  const body = await readOptionalJson(c, hostnameRemoveRequestSchema);
  const queryPrimary = c.req.query("newPrimary");
  const newPrimaryInput = (queryPrimary === undefined ? body.newPrimary : validate(hostnameKeySchema, queryPrimary, "newPrimary must be a hostname")) ?? null;
  const session = c.get("session");
  const db = c.env.DB;
  const client = cf(c);

  const rows = (await loadGroup(db, group)).results;
  if (rows.length === 0) throw deploymentNotFound();
  const { aliases } = pairRoutes(rows);
  const reject = async (error: ApiError): Promise<never> => {
    await auditBestEffort(db, { actor: session.username, action: "deployment.hostname_remove", subject: name, result: "error", detail: `rejected: ${error.code} group=${group}` });
    throw error;
  };
  const target = aliases.find((a) => a.cloud.hostname === name);
  if (!target) return reject(hostnameNotFound(name, aliases.map((a) => a.cloud.hostname)));
  const others = aliases.filter((a) => a !== target);
  if (others.length === 0) {
    return reject(
      new ApiError(
        409,
        "last_hostname",
        "This is the last hostname of the deployment.",
        `Delete the deployment instead: DELETE /api/deployments/${group}.`,
        {},
        { group },
      ),
    );
  }
  const candidates = others.map((a) => a.cloud.hostname);
  const wasPrimary = target.cloud.is_primary === 1;
  let successor: (typeof others)[number] | null = null;
  if (wasPrimary) {
    if (newPrimaryInput === null) {
      return reject(
        new ApiError(409, "primary_required", `${name} is the primary hostname.`, "Choose which remaining hostname becomes the primary (send newPrimary) and repeat the request.", {}, { candidates }),
      );
    }
    successor = others.find((a) => a.cloud.hostname === newPrimaryInput) ?? null;
    if (successor === null) {
      return reject(new ApiError(400, "invalid_primary", `${newPrimaryInput} is not one of the remaining hostnames.`, "Pick one of details.candidates.", {}, { candidates }));
    }
  }

  const ctx = { db, kv: c.env.RELAY_ROUTES, client, service: c.env.RELAY_WORKER_NAME };
  const removing = [target.site, target.cloud].filter((r): r is RouteRow => r !== null);
  const resume = `DELETE /api/deployments/${group}/hostnames/${name}`;

  // 1. Stop serving and release Cloudflare, for both routes of the pair.
  const detached = [];
  for (const row of removing) detached.push({ row, outcome: await detachRoute(ctx, row) });
  const failure = detached.find((d) => !d.outcome.ok);
  if (failure && !failure.outcome.ok) {
    const results = [];
    for (const { row, outcome } of detached) {
      if (outcome.ok) {
        // Already detached; kept so the pair is removed together and the primary stays consistent.
        await db
          .prepare("UPDATE routes SET status = 'error', status_detail = ?2, updated_at = ?3 WHERE id = ?1")
          .bind(row.id, `Detached; waiting for the other route of ${name}. Send ${resume} again to resume.`, new Date().toISOString())
          .run()
          .catch(() => console.error("delete_mark_error_failed"));
        results.push({ hostname: row.hostname, stage: null });
      } else {
        await markDeleteIncomplete(db, row, outcome.stage, outcome.failure, resume);
        results.push({ hostname: row.hostname, stage: outcome.stage });
      }
    }
    const { failure: error, stage } = failure.outcome;
    await auditBestEffort(db, {
      actor: session.username,
      action: "deployment.hostname_remove",
      subject: name,
      result: "error",
      detail: `failed at ${stage}: ${errorLabel(error)}; rows kept as error; primary unchanged`,
    });
    throw new ApiError(error.status, error.code, error.message, `${error.hint} Nothing was removed from the database; send the same DELETE again to resume.`, error.headers, {
      ...error.details,
      stage,
      routes: results,
    });
  }

  // 2. One transaction: move the primary (if needed) and delete the rows.
  const statements: D1PreparedStatement[] = [];
  if (successor) {
    statements.push(...primarySwapStatements(db, { group, fromId: target.cloud.id, toId: successor.cloud.id, ts: nextTimestamp(groupVersion(rows)), expectedVersion: null }));
  }
  for (const row of removing) statements.push(db.prepare("DELETE FROM routes WHERE id = ?1").bind(row.id));
  try {
    await db.batch(statements);
  } catch {
    const error = dbError();
    for (const row of removing) await markDeleteIncomplete(db, row, "database", error, resume);
    await auditBestEffort(db, { actor: session.username, action: "deployment.hostname_remove", subject: name, result: "error", detail: `failed at database: ${error.code}; rows kept as error; primary unchanged` });
    throw new ApiError(error.status, error.code, error.message, `${error.hint} Nothing was removed from the database; send the same DELETE again to resume.`, error.headers, { stage: "database" });
  }

  const primary = (await db.prepare("SELECT hostname FROM routes WHERE deployment_group = ?1 AND is_primary = 1").bind(group).first<{ hostname: string }>())?.hostname ?? null;
  await auditBestEffort(db, {
    actor: session.username,
    action: "deployment.hostname_remove",
    subject: name,
    result: "ok",
    detail: `group=${group} removed=${removing.map((r) => r.hostname).join(",")} primary=${primary ?? "none"}`,
  });
  const response: HostnameRemoveResponse = {
    removed: true,
    group,
    hostname: name,
    routes: removing.map((r) => ({ id: r.id, hostname: r.hostname, kind: r.kind === "site" ? "site" : "cloud" })),
    primary,
    reminder: reminderFor(removing),
  };
  return c.json(response);
});
