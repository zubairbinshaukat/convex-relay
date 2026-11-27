/**
 * Multi-call reads and loops the screens depend on, kept free of React so the Worker's contract tests can run
 * the exact same code against the real handlers (see apps/admin/test/contract.test.ts).
 */
import { api } from "./endpoints";
import { ApiError } from "./client";
import { ERR } from "./codes";
import type { ImportApplyResponse, RouteDetailView, RoutesData, RouteStatus, RouteView } from "./types";
import { partnerHostname } from "../lib/hostnames";
import { routeViewsOf, toCheckViews } from "./views";

/**
 * A route only moves from `pending_cert` to `active` when `POST /api/routes/:id/check` runs (the server never
 * promotes it by itself). So every time the list is read, the routes that are still waiting are checked once;
 * the check only reads from Cloudflare. At most this many per read, to stay far below any request budget.
 */
export const MAX_AUTO_CHECKS = 6;
const CHECKABLE: ReadonlySet<RouteStatus> = new Set(["pending_cert", "pending_dns"]);

/** The apps list: `GET /api/deployments`, plus one check for each route that is still waiting. */
export async function fetchRoutes(signal?: AbortSignal): Promise<RoutesData> {
  let { deployments } = await api.deployments.list(signal);
  const waiting = deployments
    .flatMap(routeViewsOf)
    .filter((r) => CHECKABLE.has(r.status))
    .slice(0, MAX_AUTO_CHECKS);
  if (waiting.length > 0) {
    // A failing check (Cloudflare unreachable, token problem) must not hide the list: the next poll tries again.
    await Promise.allSettled(waiting.map((r) => api.routes.check(r.id, { signal })));
    if (!signal?.aborted) deployments = (await api.deployments.list(signal)).deployments;
  }
  return { deployments, routes: deployments.flatMap(routeViewsOf) };
}

/** What the route drawer needs: the route, its deployment and a fresh check. Three calls, one result. */
export async function fetchRouteDetail(id: string, signal?: AbortSignal, options: { refresh?: boolean } = {}): Promise<RouteDetailView> {
  const [detail, checked] = await Promise.all([
    api.routes.get(id, signal),
    api.routes.check(id, { signal, refresh: options.refresh === true }).then(
      (check) => ({ check, error: null as unknown }),
      (error: unknown) => ({ check: null, error }),
    ),
  ]);
  // Each route of an address has its own status and only its own check promotes it: check the partner too
  // (the `.site` route of a main route and the other way round), or the address would stay "waiting".
  const partnerHost = partnerHostname(detail.route.hostname, detail.route.kind);
  const partner = detail.siblings.find((s) => s.hostname === partnerHost);
  if (partner && CHECKABLE.has(partner.status)) await api.routes.check(partner.id, { signal, refresh: options.refresh === true }).catch(() => undefined);
  // The checks may have changed the statuses; read the deployment after them so every row shows the same answer.
  const { deployment } = await api.deployments.get(detail.route.deploymentGroup, signal);
  const all: RouteView[] = routeViewsOf(deployment);
  const route = all.find((r) => r.id === id);
  if (!route) throw new ApiError(404, ERR.routeNotFound, "This route no longer exists.", "It may have been deleted. Reload the list.");
  return {
    route,
    siblings: all.filter((r) => r.id !== id),
    domain: detail.domain,
    deployment,
    check: checked.check,
    checkError: checked.error,
    checks: toCheckViews(checked.check, detail.domain.mode === "external"),
    dnsRecords: detail.dnsRecords,
  };
}

/** A safety stop for the apply loop; the server needs at most `total / 4` calls (see `IMPORT_UNIT_BUDGET`). */
export const MAX_APPLY_CALLS = 120;

export interface ImportOutcome {
  counts: ImportApplyResponse["counts"];
  /** Items that were skipped (a conflict) or failed, with the server's reason. */
  problems: ImportApplyResponse["results"];
  total: number;
  /** Where the loop stopped early (the safety stop); `null` when everything was worked through. */
  stoppedAt: number | null;
  calls: number;
}

/**
 * Applies an import document. The server does a few hostnames per call (free-plan request limit) and answers with
 * `nextCursor` until it is done, so this keeps calling with the cursor it was given. Items that are already done
 * are no-ops, so running the same import again after an error is safe; the partial outcome travels with the error.
 */
export async function applyImport(
  document: unknown,
  onProgress?: (done: number, total: number) => void,
): Promise<ImportOutcome> {
  const outcome: ImportOutcome = { counts: { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 }, problems: [], total: 0, stoppedAt: null, calls: 0 };
  let cursor: number | null = null;
  try {
    for (let call = 0; call < MAX_APPLY_CALLS; call += 1) {
      const answer: Awaited<ReturnType<typeof api.transfer.import>> = await api.transfer.import(document, { dryRun: false, cursor });
      if (answer.dryRun) throw new Error("unexpected import answer");
      outcome.calls += 1;
      for (const key of Object.keys(outcome.counts) as (keyof ImportOutcome["counts"])[]) outcome.counts[key] += answer.counts[key];
      outcome.problems.push(...answer.results.filter((r) => r.status === "failed" || r.status === "skipped"));
      outcome.total = answer.total;
      onProgress?.(answer.total - answer.remaining.length, answer.total);
      cursor = answer.nextCursor;
      if (cursor === null) return outcome;
    }
    outcome.stoppedAt = cursor;
    return outcome;
  } catch (error) {
    (error as { outcome?: ImportOutcome }).outcome = outcome;
    throw error;
  }
}
