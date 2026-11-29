/**
 * All TanStack Query keys, stale times, polling rules and invalidations live here, so the
 * "who refetches what" story is readable in one place.
 */
import { QueryClient, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { api } from "./endpoints";
import { isRetriable, isUnauthenticated } from "./client";
import { fetchRouteDetail, fetchRoutes } from "./loaders";
import type { RouteStatus } from "./types";
import { useRef } from "react";

export const qk = {
  authStatus: ["auth", "status"] as const,
  me: ["me"] as const,
  health: ["health"] as const,
  zones: ["zones"] as const,
  routes: ["routes"] as const,
  route: (id: string) => ["routes", id] as const,
  audit: (filters: { action: string; from: string; to: string }) => ["audit", filters] as const,
  externalDomains: ["external-domains"] as const,
  clientIp: ["client-ip"] as const,
  hostZoneSetup: (key: string) => ["host-zone-setup", key] as const,
};

/** Reads are cached briefly so switching sections does not hammer the API ("no query storms"). */
export const STALE = { status: 15_000, config: 60_000, log: 30_000 };

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: STALE.config,
        gcTime: 5 * 60_000,
        // Only idempotent GETs are ever retried, and only for network trouble or 5xx, at most twice.
        retry: (count, error) => count < 2 && isRetriable(error) && !isUnauthenticated(error),
        retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
        // Off by default; status data opts back in below.
        refetchOnWindowFocus: false,
      },
      // Writes are never retried automatically.
      mutations: { retry: false },
    },
  });
}

// ---------------------------------------------------------------------------
// polling (E8)
// ---------------------------------------------------------------------------

export const FAST_POLL_MS = 15_000;
export const SLOW_POLL_MS = 5 * 60_000;
export const FAST_POLL_WINDOW_MS = 10 * 60_000;

const PENDING: ReadonlySet<RouteStatus> = new Set(["provisioning", "pending_cert", "pending_dns"]);
export const isPending = (status: RouteStatus): boolean => PENDING.has(status);

/** Every 15 s during the first 10 minutes of waiting, then every 5 minutes. No timeout on pending_dns (E9). */
export function pollDelay(pendingSince: number, now: number): number {
  return now - pendingSince < FAST_POLL_WINDOW_MS ? FAST_POLL_MS : SLOW_POLL_MS;
}

/**
 * Returns a `refetchInterval` function for a list of routes. The 10-minute fast window restarts whenever a
 * route we have not seen waiting before appears. TanStack pauses interval refetches while the tab is hidden
 * (`refetchIntervalInBackground` stays false) and refetches on focus when the tab comes back.
 */
function usePendingInterval() {
  const since = useRef<number | null>(null);
  const known = useRef<Set<string>>(new Set());
  return (statuses: { id: string; status: RouteStatus }[] | undefined): number | false => {
    const pending = (statuses ?? []).filter((r) => isPending(r.status));
    if (pending.length === 0) {
      since.current = null;
      known.current = new Set();
      return false;
    }
    const fresh = pending.some((r) => !known.current.has(r.id));
    known.current = new Set(pending.map((r) => r.id));
    if (since.current === null || fresh) since.current = Date.now();
    return pollDelay(since.current, Date.now());
  };
}

// ---------------------------------------------------------------------------
// queries
// ---------------------------------------------------------------------------

export function useRoutes() {
  const interval = usePendingInterval();
  return useQuery({
    queryKey: qk.routes,
    queryFn: ({ signal }) => fetchRoutes(signal),
    staleTime: STALE.status,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => interval(query.state.data?.routes),
  });
}

export function useRouteDetail(id: string | null) {
  const interval = usePendingInterval();
  return useQuery({
    queryKey: qk.route(id ?? ""),
    queryFn: ({ signal }) => fetchRouteDetail(id ?? "", signal),
    enabled: id !== null,
    staleTime: STALE.status,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const data = query.state.data;
      return interval(data ? [data.route, ...data.siblings].map((r) => ({ id: r.id, status: r.status })) : undefined);
    },
  });
}

export function useZones() {
  return useQuery({
    queryKey: qk.zones,
    queryFn: ({ signal }) => api.zones.list(signal),
    staleTime: STALE.status,
    refetchOnWindowFocus: true, // ECH can be switched back on elsewhere (E10)
  });
}

export function useHealth(enabled = true) {
  return useQuery({
    queryKey: qk.health,
    queryFn: ({ signal }) => api.health(signal),
    staleTime: STALE.status,
    refetchOnWindowFocus: true,
    enabled,
  });
}

export function useExternalDomains() {
  return useQuery({
    queryKey: qk.externalDomains,
    queryFn: ({ signal }) => api.externalDomains.list(signal),
    staleTime: STALE.config,
    retry: false,
  });
}

/**
 * The host zone checklist (PRD F4). It reads five things from Cloudflare, so it only runs when asked for (`enabled`),
 * is cached for a minute and refreshed by the Check again button; it never polls.
 */
export function useHostZoneSetup(source: { domainId: string } | { hostZoneId: string; proxyBase: string } | null) {
  const key = source === null ? "" : "domainId" in source ? `d:${source.domainId}` : `z:${source.hostZoneId}:${source.proxyBase}`;
  return useQuery({
    queryKey: qk.hostZoneSetup(key),
    queryFn: ({ signal }) => (source !== null && "domainId" in source ? api.externalDomains.setup(source.domainId, signal) : api.externalDomains.setupFor((source as { hostZoneId: string }).hostZoneId, (source as { proxyBase: string }).proxyBase, signal)),
    enabled: source !== null,
    staleTime: STALE.config,
    retry: false,
  });
}

/** Real visitor IP: every saved entry and the combined CLIENT_IP_SECRETS value. Writes put their answer straight into the cache. */
export function useClientIp() {
  return useQuery({
    queryKey: qk.clientIp,
    queryFn: ({ signal }) => api.clientIp.list(signal),
    staleTime: STALE.config,
    retry: false,
  });
}

/** After anything that changes routes: refresh routes, zone route counts and the activity log. */
export function useInvalidateRoutes() {
  const qc = useQueryClient();
  return (extra: QueryKey[] = []) => {
    const keys: QueryKey[] = [qk.routes, qk.zones, ["audit"], ...extra];
    return Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
  };
}
