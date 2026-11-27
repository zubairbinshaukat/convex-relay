import { CfApiError, type CfClient } from "@convex-relay/cf-client";
import { toApiError } from "../cloudflare.js";
import { ApiError } from "../errors.js";
import { deleteRouteKv, kvWriteFailed } from "./kv.js";
import { dbError, errorLabel, isExternal, type RouteRow } from "./model.js";

export type DeleteStage = "kv" | "custom_domain" | "custom_hostname" | "database";

export interface DeleteContext {
  db: D1Database;
  kv: KVNamespace;
  client: CfClient;
  /** The relay Worker's name; a Custom Domain found by hostname must be attached to it. */
  service: string;
}

export type DetachOutcome = { ok: true } | { ok: false; stage: "kv" | "custom_domain" | "custom_hostname"; failure: ApiError };
export type DeleteOutcome = { ok: true } | { ok: false; stage: DeleteStage; failure: ApiError; detail: string };

/** A row created before its Custom Domain id was stored: find the attachment by hostname (must be on our relay Worker). */
async function findDomainId(client: CfClient, row: RouteRow, service: string): Promise<string | null> {
  const domains = await client.listWorkersDomains();
  return domains.find((d) => d.hostname === row.hostname && d.service === service)?.id ?? null;
}

const asApiError = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError(500, "internal_error", "Something went wrong.", "Try again; check the Worker logs if it persists.");

/**
 * Stop serving a route and release its Cloudflare resource: KV key first, then the Custom Domain.
 * "Already gone" (a missing key, Cloudflare 404) is success, so this is safe to repeat. Stops at the
 * first failure and returns it; the D1 row is not touched.
 */
export async function detachRoute(ctx: DeleteContext, row: RouteRow): Promise<DetachOutcome> {
  try {
    await deleteRouteKv(ctx.kv, row.hostname);
  } catch {
    return { ok: false, stage: "kv", failure: kvWriteFailed("The route was kept with status error. Send DELETE again to resume.") };
  }
  if (isExternal(row)) {
    // Mode B: the Cloudflare resource is a custom hostname in the host zone. Deleting it also removes its certificates.
    try {
      if (row.host_zone_id === null) throw new ApiError(409, "domain_misconfigured", "The external domain has no host zone.", "Remove the domain and add it again.");
      const cfId = row.cf_resource_id ?? (await ctx.client.findCustomHostname(row.host_zone_id, row.hostname))?.id ?? null;
      if (cfId !== null) await ctx.client.deleteCustomHostname(row.host_zone_id, cfId);
    } catch (error) {
      if (!(error instanceof CfApiError && error.code === "not_found")) return { ok: false, stage: "custom_hostname", failure: asApiError(toApiError(error)) };
    }
    return { ok: true };
  }
  try {
    const cfId = row.cf_resource_id ?? (await findDomainId(ctx.client, row, ctx.service));
    if (cfId !== null) await ctx.client.deleteWorkersDomain(cfId);
  } catch (error) {
    // 404 means it is already gone, which is what we want.
    if (!(error instanceof CfApiError && error.code === "not_found")) return { ok: false, stage: "custom_domain", failure: asApiError(toApiError(error)) };
  }
  return { ok: true };
}

/** Keep the row, marked `error`, with a detail that tells the owner how to resume. Never throws. */
export async function markDeleteIncomplete(db: D1Database, row: RouteRow, stage: DeleteStage, failure: ApiError, resume = `DELETE /api/routes/${row.id}`): Promise<string> {
  const detail = `Delete incomplete at ${stage}: ${errorLabel(failure)}. Send ${resume} again to resume.`;
  await db
    .prepare("UPDATE routes SET status = 'error', status_detail = ?2, updated_at = ?3 WHERE id = ?1")
    .bind(row.id, detail, new Date().toISOString())
    .run()
    .catch(() => console.error("delete_mark_error_failed"));
  return detail;
}

/**
 * The resumable delete of step 2b: KV key (stops serving), Custom Domain, D1 row. On the first failure
 * the row stays with status `error`; calling again resumes. Used by DELETE /api/routes/:id and by the
 * group and alias deletes, so there is one implementation.
 */
export async function deleteRouteResumable(ctx: DeleteContext, row: RouteRow): Promise<DeleteOutcome> {
  const detached = await detachRoute(ctx, row);
  if (!detached.ok) {
    return { ...detached, detail: await markDeleteIncomplete(ctx.db, row, detached.stage, detached.failure) };
  }
  try {
    await ctx.db.prepare("DELETE FROM routes WHERE id = ?1").bind(row.id).run();
  } catch {
    const failure = dbError();
    return { ok: false, stage: "database", failure, detail: await markDeleteIncomplete(ctx.db, row, "database", failure) };
  }
  return { ok: true };
}
