import {
  auditListResponseSchema,
  clientIpImportResponseSchema,
  clientIpListResponseSchema,
  authStatusSchema,
  deploymentCreateResponseSchema,
  deploymentDeleteResponseSchema,
  deploymentDetailResponseSchema,
  deploymentListResponseSchema,
  deploymentPatchResponseSchema,
  echOffResponseSchema,
  exportDocumentSchema,
  externalDomainCreateResponseSchema,
  externalDomainDeleteResponseSchema,
  externalDomainListResponseSchema,
  externalDomainRouteResponseSchema,
  healthResponseSchema,
  hostZoneSetupResponseSchema,
  hostnameAddResponseSchema,
  hostnameRemoveResponseSchema,
  importResponseSchema,
  loginResponseSchema,
  meResponseSchema,
  okResponseSchema,
  primaryPatchResponseSchema,
  probeResponseSchema,
  routeCheckResponseSchema,
  routeDetailResponseSchema,
  routePatchResponseSchema,
  setupFinishResponseSchema,
  setupStartResponseSchema,
  zoneListResponseSchema,
  zonePatchResponseSchema,
} from "@convex-relay/shared";
import { request } from "./client";
import type { DeploymentCreateRequest } from "./types";

/** Every endpoint the dashboard calls, typed and Zod-parsed with the schemas of `@convex-relay/shared`. Nothing else in the app uses `fetch`. */
export const api = {
  auth: {
    status: (signal?: AbortSignal) => request("/api/auth/status", { schema: authStatusSchema, signal }),
    setupStart: (body: { setupToken: string; username: string; password: string }) =>
      request("/api/auth/setup/start", { method: "POST", body, schema: setupStartResponseSchema }),
    setupFinish: (body: { setupToken: string; ticket: string; code: string }) =>
      request("/api/auth/setup/finish", { method: "POST", body, schema: setupFinishResponseSchema }),
    login: (body: { username: string; password: string; code?: string; recoveryCode?: string }) =>
      request("/api/auth/login", { method: "POST", body, schema: loginResponseSchema }),
    logout: () => request("/api/auth/logout", { method: "POST", schema: okResponseSchema }),
    logoutAll: () => request("/api/auth/logout-all", { method: "POST", schema: okResponseSchema }),
  },
  me: (signal?: AbortSignal) => request("/api/me", { schema: meResponseSchema, signal }),
  health: (signal?: AbortSignal) => request("/api/health", { schema: healthResponseSchema, signal }),

  zones: {
    list: (signal?: AbortSignal) => request("/api/zones", { schema: zoneListResponseSchema, signal }),
    patch: (zoneId: string, body: { enabled?: boolean; proxyBase?: string; expectedUpdatedAt?: string | null }) =>
      request(`/api/zones/${encodeURIComponent(zoneId)}`, { method: "PATCH", body, schema: zonePatchResponseSchema }),
    echOff: (zoneId: string) =>
      request(`/api/zones/${encodeURIComponent(zoneId)}/ech-off`, { method: "POST", schema: echOffResponseSchema }),
  },

  probe: (target: string, signal?: AbortSignal) =>
    request("/api/probe", { method: "POST", body: { target }, schema: probeResponseSchema, signal }),

  routes: {
    /** Route, its domain and its deployment's other routes. Does not change anything. */
    get: (id: string, signal?: AbortSignal) =>
      request(`/api/routes/${encodeURIComponent(id)}`, { schema: routeDetailResponseSchema, signal }),
    /** Pause or resume one route (`enabled`). Changing the target or label of a whole deployment is `deployments.patch`. */
    patch: (id: string, body: { enabled: boolean; expectedUpdatedAt: string }) =>
      request(`/api/routes/${encodeURIComponent(id)}`, { method: "PATCH", body, schema: routePatchResponseSchema }),
    /**
     * Read-only against Cloudflare; the one call that moves a route from `pending_cert` / `pending_dns` to `active`.
     * `refresh` (the Re-check button) also asks Cloudflare to restart validating a pending external hostname.
     */
    check: (id: string, options: { signal?: AbortSignal | undefined; refresh?: boolean } = {}) =>
      request(`/api/routes/${encodeURIComponent(id)}/check`, {
        method: "POST",
        query: { refresh: options.refresh ? 1 : undefined },
        schema: routeCheckResponseSchema,
        signal: options.signal,
      }),
  },

  deployments: {
    /** `ech=0`: the zone list already has the ECH state, so skip the extra Cloudflare reads. */
    list: (signal?: AbortSignal) =>
      request("/api/deployments", { query: { ech: 0 }, schema: deploymentListResponseSchema, signal }),
    get: (groupId: string, signal?: AbortSignal) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}`, {
        query: { ech: 0 },
        schema: deploymentDetailResponseSchema,
        signal,
      }),
    create: (body: DeploymentCreateRequest) =>
      request("/api/deployments", { method: "POST", body, schema: deploymentCreateResponseSchema }),
    /** Target and/or label of every route of the deployment (E23). */
    patch: (
      groupId: string,
      body: { target?: string; projectLabel?: string | null; expectedUpdatedAt: string; saveAnyway?: boolean },
    ) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}`, {
        method: "PATCH",
        body,
        schema: deploymentPatchResponseSchema,
      }),
    /** Removes the deployment and all its routes. 502 `deployment_delete_incomplete` when some could not be removed; send it again. */
    remove: (groupId: string) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}`, { method: "DELETE", schema: deploymentDeleteResponseSchema }),
    addHostname: (groupId: string, body: { domainId: string; name: string; includeSite?: boolean }) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}/hostnames`, {
        method: "POST",
        body,
        schema: hostnameAddResponseSchema,
      }),
    removeHostname: (groupId: string, hostname: string, body: { newPrimary?: string } = {}) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}/hostnames/${encodeURIComponent(hostname)}`, {
        method: "DELETE",
        body,
        schema: hostnameRemoveResponseSchema,
      }),
    setPrimary: (groupId: string, body: { hostname: string; expectedUpdatedAt: string }) =>
      request(`/api/deployments/${encodeURIComponent(groupId)}/primary`, {
        method: "PATCH",
        body,
        schema: primaryPatchResponseSchema,
      }),
  },

  /** External domains (Mode B, Cloudflare for SaaS). */
  externalDomains: {
    list: (signal?: AbortSignal) => request("/api/external-domains", { schema: externalDomainListResponseSchema, signal }),
    create: (body: { name: string; hostZoneId: string; proxyBase?: string }) =>
      request("/api/external-domains", { method: "POST", body, schema: externalDomainCreateResponseSchema }),
    remove: (id: string) =>
      request(`/api/external-domains/${encodeURIComponent(id)}`, { method: "DELETE", schema: externalDomainDeleteResponseSchema }),
    /** Create the Worker route of the domain again (PRD 3.3.1) when it is missing. */
    recreateRoute: (id: string) =>
      request(`/api/external-domains/${encodeURIComponent(id)}/route`, { method: "POST", body: {}, schema: externalDomainRouteResponseSchema }),
    /** The host zone checklist of an existing external domain. Read-only; never changes anything at Cloudflare. */
    setup: (id: string, signal?: AbortSignal) =>
      request(`/api/external-domains/${encodeURIComponent(id)}/setup`, { schema: hostZoneSetupResponseSchema, signal }),
    /** The same checklist before the domain exists (the Add form). */
    setupFor: (hostZoneId: string, proxyBase: string, signal?: AbortSignal) =>
      request("/api/external-domains/setup", { query: { hostZoneId, proxyBase }, schema: hostZoneSetupResponseSchema, signal }),
  },

  /**
   * Real visitor IP (relay secret CLIENT_IP_SECRETS). Saved here so the dashboard can show the whole merged value; the
   * owner pastes it into the relay or lets the admin apply it (applyRelay). Every write answers with the full state again.
   */
  clientIp: {
    list: (signal?: AbortSignal) => request("/api/client-ip", { schema: clientIpListResponseSchema, signal }),
    /** Generate: saves host and paths and makes the first secret on the server. */
    create: (body: { siteHost: string; paths: string[]; deploymentGroup: string | null }) =>
      request("/api/client-ip", { method: "POST", body, schema: clientIpListResponseSchema }),
    /** Host and paths only (and linking to an app). The secret is never edited, only rotated. */
    patch: (id: string, body: { siteHost?: string; paths?: string[]; deploymentGroup?: string; expectedUpdatedAt: string }) =>
      request(`/api/client-ip/${encodeURIComponent(id)}`, { method: "PATCH", body, schema: clientIpListResponseSchema }),
    rotate: (id: string, body: { expectedUpdatedAt: string }) =>
      request(`/api/client-ip/${encodeURIComponent(id)}/rotate`, { method: "POST", body, schema: clientIpListResponseSchema }),
    remove: (id: string) => request(`/api/client-ip/${encodeURIComponent(id)}`, { method: "DELETE", schema: clientIpListResponseSchema }),
    /** One-time import of the value that is live on the relay. */
    importJson: (json: string) => request("/api/client-ip/import", { method: "POST", body: { json }, schema: clientIpImportResponseSchema }),
    /** "I've updated the relay secret": 409 `client_ip_changed` when the value changed after it was copied. */
    markApplied: (version: string) => request("/api/client-ip/applied", { method: "POST", body: { version }, schema: clientIpListResponseSchema }),
    /**
     * "Apply to relay": the admin writes the relay Worker's CLIENT_IP_SECRETS secret through Cloudflare (a new Worker
     * version is deployed). Refused before Cloudflare is called when `version` is stale, the line is empty, too big or
     * leaves an app out; on success the line is marked applied.
     */
    applyRelay: (version: string) => request("/api/client-ip/apply-relay", { method: "POST", body: { version }, schema: clientIpListResponseSchema }),
  },

  audit: (
    query: { limit?: number; cursor?: string | null; action?: string; from?: string; to?: string },
    signal?: AbortSignal,
  ) => request("/api/audit", { query, schema: auditListResponseSchema, signal }),

  transfer: {
    export: (signal?: AbortSignal) => request("/api/export", { schema: exportDocumentSchema, signal }),
    /** `dryRun` answers with the plan; otherwise with the per-item results. Both may be partial: see `nextCursor`. */
    import: (document: unknown, options: { dryRun: boolean; cursor?: number | null }) =>
      request("/api/import", {
        method: "POST",
        body: document,
        query: { dryRun: options.dryRun ? 1 : undefined, cursor: options.cursor ?? undefined },
        schema: importResponseSchema,
      }),
  },
};
