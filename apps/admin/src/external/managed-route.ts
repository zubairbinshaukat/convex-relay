import { CfApiError, type CfClient, type WorkersRoute } from "@convex-relay/cf-client";
import type { ExternalRouteDto } from "@convex-relay/shared";
import { toApiError } from "../cloudflare.js";
import { coverage, relayPatternFor } from "./setup.js";

/*
 * PRD 3.3.1: the Worker route `*.<proxy_base>/*` -> relay on the host zone is created when an external domain is added
 * and deleted when it is removed. Only this per-domain route is managed; the one-time host zone setup stays read-only.
 */

export type EnsureRoute =
  | { kind: "created"; id: string }
  /** The very same pattern already pointed at the relay: its id is stored, nothing is created. */
  | { kind: "adopted"; id: string }
  /** Cloudflare refused the pattern (or a route of this pattern belongs to something else). The caller reports it and offers the fallback. */
  | { kind: "rejected"; message: string };

/** The four failures of this call that are not about the pattern: nothing can be done about them here, so they are thrown. */
const isTransient = (error: CfApiError): boolean =>
  error.code === "missing_permission" || error.code === "rate_limited" || error.code === "invalid_token" || error.code === "cloudflare_unavailable" || error.code === "cloudflare_unreachable";

/**
 * Create the route, or adopt an identical one. A refused pattern is a result (`rejected`), a missing permission or an
 * unreachable Cloudflare is thrown as the standard API error.
 */
export async function ensureRoute(client: CfClient, args: { zoneId: string; proxyBase: string; service: string }): Promise<EnsureRoute> {
  const pattern = relayPatternFor(args.proxyBase);
  try {
    const created = await client.createWorkersRoute({ zoneId: args.zoneId, pattern, script: args.service });
    return { kind: "created", id: created.id };
  } catch (error) {
    if (!(error instanceof CfApiError) || isTransient(error)) throw toApiError(error);
    // Refused: maybe it is already there (created by hand, or by an earlier attempt whose answer was lost).
    try {
      const same = (await client.listWorkersRoutes(args.zoneId)).find((r) => r.pattern.toLowerCase() === pattern.toLowerCase());
      if (same && same.script === args.service) return { kind: "adopted", id: same.id };
      if (same) {
        return { kind: "rejected", message: `The host zone already has a route ${pattern}, but it ${same.script === null ? "has no Worker" : `sends traffic to "${same.script}"`}. ` };
      }
    } catch {
      // The list failed too: report the original refusal.
    }
    return { kind: "rejected", message: error.message ? `Cloudflare refused the route ${pattern}: ${error.message}` : `Cloudflare refused the route ${pattern}.` };
  }
}

/** Delete the stored route. "Already gone" is success. Returns false when there was nothing to delete. */
export async function removeRoute(client: CfClient, zoneId: string, routeId: string | null): Promise<boolean> {
  if (routeId === null) return false;
  try {
    await client.deleteWorkersRoute(zoneId, routeId);
    return true;
  } catch (error) {
    if (error instanceof CfApiError && error.code === "not_found") return false;
    throw toApiError(error);
  }
}

/** What the Domains screen shows for the route of one external domain, from the host zone's routes (`null` = could not be read). */
export function routeState(input: { proxyBase: string; routeId: string | null; routes: WorkersRoute[] | null; relayService: string | null }): ExternalRouteDto {
  const pattern = relayPatternFor(input.proxyBase);
  const base = { pattern, id: input.routeId };
  if (input.routes === null || input.relayService === null) {
    return { ...base, state: "unknown", detail: "Cloudflare could not be read just now, so the route could not be checked." };
  }
  const mine = input.routeId === null ? undefined : input.routes.find((r) => r.id === input.routeId);
  if (mine && mine.script === input.relayService) return { ...base, state: "present", detail: null };
  // Not our route (or it was changed): does anything else make the relay answer for this base?
  const sample = `relay-check.${input.proxyBase}`;
  const covered = coverage(input.routes, sample, input.relayService);
  if (covered.covered) {
    return { ...base, state: "manual", detail: `Covered by the route ${covered.pattern}, which this admin does not manage.` };
  }
  return {
    ...base,
    state: "missing",
    detail: mine
      ? `The route exists but sends traffic to ${mine.script === null ? "no Worker" : `"${mine.script}"`}, not to the relay.`
      : input.routeId === null
        ? `There is no route ${pattern} for the relay.`
        : `The route ${pattern} is no longer on the host zone (deleted in the dashboard?).`,
  };
}
