import { CfApiError, type CfClient } from "@convex-relay/cf-client";
import { errorLabel } from "./model.js";
import { deleteRouteKv } from "./kv.js";

/** What a create attempt has done so far for one route, so the rollback knows what to undo (E7). */
export interface CreatedRoute {
  id: string;
  hostname: string;
  /** Set as soon as Cloudflare confirmed the Custom Domain (Mode A) or the custom hostname (Mode B). */
  cfResourceId: string | null;
  /** Set BEFORE the KV put is sent: a failed put may still have landed, so the key is always deleted. */
  kvAttempted: boolean;
  /**
   * Mode B: the custom hostname lives in this host zone. `lookupOrphan` is set when the create call ended without a
   * usable answer (timeout, 5xx): the hostname may exist without us knowing its id, so rollback looks it up by name.
   * It is never set after a definite refusal (for example "already exists"), so a hostname that was not ours is never deleted.
   */
  external?: { zoneId: string; lookupOrphan: boolean };
}

export interface Leftover {
  routeId: string;
  hostname: string;
  /** Human-readable list of what could not be removed. */
  items: string[];
}

export interface RollbackReport {
  complete: boolean;
  leftovers: Leftover[];
}

/** Remove the KV key. Returns `null` on success, otherwise a short description of what is left. */
export async function undoKv(kv: KVNamespace, hostname: string): Promise<string | null> {
  try {
    await deleteRouteKv(kv, hostname);
    return null;
  } catch (error) {
    return `KV key ${hostname} (${errorLabel(error)})`;
  }
}

/** Detach the Workers Custom Domain. "Already gone" (404) counts as success, so this is safe to repeat. */
export async function undoDomain(client: CfClient, cfResourceId: string): Promise<string | null> {
  try {
    await client.deleteWorkersDomain(cfResourceId);
    return null;
  } catch (error) {
    if (error instanceof CfApiError && error.code === "not_found") return null;
    return `Workers Custom Domain ${cfResourceId} (${errorLabel(error)})`;
  }
}

/** Delete the custom hostname (Mode B). "Already gone" counts as success; an orphan (create answered nothing) is found by name. */
export async function undoCustomHostname(client: CfClient, zoneId: string, route: CreatedRoute): Promise<string | null> {
  let id = route.cfResourceId;
  try {
    if (id === null && route.external?.lookupOrphan) id = (await client.findCustomHostname(zoneId, route.hostname))?.id ?? null;
    if (id !== null) await client.deleteCustomHostname(zoneId, id);
    return null;
  } catch (error) {
    if (error instanceof CfApiError && error.code === "not_found") return null;
    return `Cloudflare custom hostname ${id ?? route.hostname} (${errorLabel(error)})`;
  }
}

/**
 * Undo every route a failed create touched, in reverse order of creation. Per route the order is
 * KV delete, detach Custom Domain, delete the D1 row. The steps are independent: one failing does
 * not stop the others. A route whose cleanup is incomplete keeps its D1 row with status `error`
 * and a `status_detail` naming what is left, so the owner can finish with `DELETE /api/routes/:id`.
 */
export async function rollbackRoutes(
  ctx: { db: D1Database; kv: KVNamespace; client: CfClient },
  routes: CreatedRoute[],
): Promise<RollbackReport> {
  const leftovers: Leftover[] = [];
  for (const route of routes) {
    const items: string[] = [];
    if (route.kvAttempted) {
      const left = await undoKv(ctx.kv, route.hostname);
      if (left) items.push(left);
    }
    let remainingCfId = route.cfResourceId;
    if (route.external) {
      if (route.cfResourceId !== null || route.external.lookupOrphan) {
        const left = await undoCustomHostname(ctx.client, route.external.zoneId, route);
        if (left) items.push(left);
        else remainingCfId = null;
      }
    } else if (route.cfResourceId !== null) {
      const left = await undoDomain(ctx.client, route.cfResourceId);
      if (left) items.push(left);
      else remainingCfId = null;
    }
    if (items.length === 0) {
      try {
        await ctx.db.prepare("DELETE FROM routes WHERE id = ?1").bind(route.id).run();
      } catch (error) {
        items.push(`database row ${route.id} (${errorLabel(error)})`);
      }
    }
    if (items.length > 0) {
      const detail = `Rollback incomplete, still present: ${items.join("; ")}. Send DELETE /api/routes/${route.id} to finish the cleanup.`;
      try {
        await ctx.db
          .prepare("UPDATE routes SET status = 'error', status_detail = ?2, cf_resource_id = ?3, updated_at = ?4 WHERE id = ?1")
          .bind(route.id, detail, remainingCfId, new Date().toISOString())
          .run();
      } catch {
        // The database itself is failing; the leftovers are still reported to the caller and the audit log.
        console.error("rollback_mark_error_failed");
      }
      leftovers.push({ routeId: route.id, hostname: route.hostname, items });
    }
  }
  return { complete: leftovers.length === 0, leftovers };
}

export function describeLeftovers(report: RollbackReport): string {
  return report.leftovers.map((l) => `${l.hostname}: ${l.items.join(", ")}`).join("; ");
}
