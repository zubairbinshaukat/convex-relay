import { request } from "./client";
import {
  auditListSchema,
  authStatusSchema,
  deleteResponseSchema,
  deploymentCreateResponseSchema,
  echOffSchema,
  exportSchema,
  externalDomainCreateSchema,
  externalDomainListSchema,
  healthSchema,
  importPreviewSchema,
  loginResponseSchema,
  meSchema,
  okSchema,
  probeSchema,
  routeDetailSchema,
  routeListSchema,
  routePatchResponseSchema,
  setupFinishSchema,
  setupStartSchema,
  zoneListSchema,
  zonePatchSchema,
  type DeploymentCreateRequest,
  type RoutePatchRequest,
} from "./types";

/** Every endpoint the dashboard calls, typed and Zod-parsed. Nothing else in the app uses `fetch`. */
export const api = {
  auth: {
    status: (signal?: AbortSignal) => request("/api/auth/status", { schema: authStatusSchema, signal }),
    setupStart: (body: { setupToken: string; username: string; password: string }) =>
      request("/api/auth/setup/start", { method: "POST", body, schema: setupStartSchema }),
    setupFinish: (body: { setupToken: string; ticket: string; code: string }) =>
      request("/api/auth/setup/finish", { method: "POST", body, schema: setupFinishSchema }),
    login: (body: { username: string; password: string; code?: string; recoveryCode?: string }) =>
      request("/api/auth/login", { method: "POST", body, schema: loginResponseSchema }),
    logout: () => request("/api/auth/logout", { method: "POST", schema: okSchema }),
    logoutAll: () => request("/api/auth/logout-all", { method: "POST", schema: okSchema }),
  },
  me: (signal?: AbortSignal) => request("/api/me", { schema: meSchema, signal }),
  health: (signal?: AbortSignal) => request("/api/health", { schema: healthSchema, signal }),

  zones: {
    list: (signal?: AbortSignal) => request("/api/zones", { schema: zoneListSchema, signal }),
    patch: (zoneId: string, body: { enabled?: boolean; proxyBase?: string; expectedUpdatedAt?: string | null }) =>
      request(`/api/zones/${encodeURIComponent(zoneId)}`, { method: "PATCH", body, schema: zonePatchSchema }),
    echOff: (zoneId: string) =>
      request(`/api/zones/${encodeURIComponent(zoneId)}/ech-off`, { method: "POST", schema: echOffSchema }),
  },

  probe: (target: string, signal?: AbortSignal) =>
    request("/api/probe", { method: "POST", body: { target }, schema: probeSchema, signal }),

  routes: {
    list: (signal?: AbortSignal) => request("/api/routes", { schema: routeListSchema, signal }),
    get: (id: string, signal?: AbortSignal) =>
      request(`/api/routes/${encodeURIComponent(id)}`, { schema: routeDetailSchema, signal }),
    patch: (id: string, body: RoutePatchRequest) =>
      request(`/api/routes/${encodeURIComponent(id)}`, { method: "PATCH", body, schema: routePatchResponseSchema }),
    remove: (id: string) =>
      request(`/api/routes/${encodeURIComponent(id)}`, { method: "DELETE", schema: deleteResponseSchema }),
    check: (id: string) =>
      request(`/api/routes/${encodeURIComponent(id)}/check`, { method: "POST", schema: routeDetailSchema }),
  },

  deployments: {
    create: (body: DeploymentCreateRequest) =>
      request("/api/deployments", { method: "POST", body, schema: deploymentCreateResponseSchema }),
    // Aliases (PRD 4.5.2). May answer 404 not_found on older servers: callers use isUnavailable().
    addHostname: (groupId: string, body: { domainId: string; name: string }) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}/hostnames`, {
        method: "POST",
        body,
        schema: deploymentCreateResponseSchema,
      }),
    removeHostname: (groupId: string, hostname: string, body: { newPrimary?: string } = {}) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}/hostnames/${encodeURIComponent(hostname)}`, {
        method: "DELETE",
        body,
        schema: deleteResponseSchema,
      }),
    setPrimary: (groupId: string, hostname: string) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}/primary`, {
        method: "PATCH",
        body: { hostname },
        schema: okSchema,
      }),
  },

  externalDomains: {
    list: (signal?: AbortSignal) => request("/api/external-domains", { schema: externalDomainListSchema, signal }),
    create: (body: { name: string; hostZoneId: string }) =>
      request("/api/external-domains", { method: "POST", body, schema: externalDomainCreateSchema }),
    remove: (id: string) =>
      request(`/api/external-domains/${encodeURIComponent(id)}`, { method: "DELETE", schema: okSchema }),
  },

  audit: (
    query: { limit?: number; cursor?: string | null; action?: string; from?: string; to?: string },
    signal?: AbortSignal,
  ) => request("/api/audit", { query, schema: auditListSchema, signal }),

  export: (signal?: AbortSignal) => request("/api/export", { schema: exportSchema, signal }),
  importFile: (file: unknown, dryRun: boolean) =>
    request("/api/import", { method: "POST", body: file, query: dryRun ? { dryRun: 1 } : undefined, schema: importPreviewSchema }),
};
