import type { DeploymentDto, DeploymentHostnameDto, RouteCheckResponse, RouteDto } from "@convex-relay/shared";
import { CHECK_KEYS, EXTERNAL_CHECK_KEYS, type CheckView, type RouteView } from "./types";

/** Build the route views of one deployment: `isPrimary` and `lastSeenAt` come from the deployment, not the route. */
export function routeViewsOf(deployment: DeploymentDto): RouteView[] {
  const seen = deployment.lastSeen ?? {};
  const view = (route: RouteDto, entry: DeploymentHostnameDto | null): RouteView => ({
    ...route,
    isPrimary: entry?.primary === true,
    lastSeenAt: entry ? (seen[entry.hostname] ?? null) : null,
  });
  return [
    ...deployment.hostnames.flatMap((entry) => [view(entry.cloud, entry), ...(entry.site ? [view(entry.site, entry)] : [])]),
    ...deployment.unpaired.map((route) => view(route, null)),
  ];
}

/** Turns the API's check list into the checklist rows. `relay` failing while the certificate is still being issued is "waiting", not broken. */
export function toCheckViews(check: RouteCheckResponse | null, external = false): CheckView[] {
  if (!check) return (external ? EXTERNAL_CHECK_KEYS : CHECK_KEYS).map((key) => ({ key, state: "unknown", at: null, detail: null }));
  const waiting = check.status === "pending_cert" || check.status === "pending_dns" || check.status === "provisioning";
  return check.checks.map((item) => ({
    key: item.id,
    at: item.checkedAt,
    detail: item.detail,
    state:
      item.state === "pass"
        ? "ok"
        : item.state === "skipped"
          ? "unknown"
          : item.state === "fail" && waiting && item.id !== "registered"
            ? "pending"
            : "failed",
  }));
}
