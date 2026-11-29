import type { MeResponse } from "@convex-relay/shared";
import { Hono } from "hono";
import { auditRoutes } from "./audit-routes.js";
import { authRoutes } from "./auth/routes.js";
import { clientIpRoutes } from "./client-ip.js";
import { defaultDeps, type Deps } from "./cloudflare.js";
import type { AppEnv, Env } from "./env.js";
import { ApiError } from "./errors.js";
import { healthRoutes } from "./health.js";
import { csrfGuard, requireSession, securityHeaders } from "./middleware.js";
import { aliasRoutes } from "./deployments/aliases.js";
import { deploymentRoutes } from "./deployments/create.js";
import { externalDomainRoutes } from "./external/routes.js";
import { groupRoutes } from "./deployments/groups.js";
import { routeRoutes } from "./deployments/routes.js";
import { probeRoutes } from "./probe.js";
import { transferRoutes } from "./transfer.js";
import { zoneRoutes } from "./zones/routes.js";

export type { Env } from "./env.js";
export type { Deps } from "./cloudflare.js";

/** Builds the app. Production uses `defaultDeps`; tests pass fakes for the Cloudflare client and `fetch`. */
export function createApp(overrides: Partial<Deps> = {}): Hono<AppEnv> {
  const deps: Deps = { ...defaultDeps, ...overrides };
  const app = new Hono<AppEnv>();

  // Order matters: headers wrap everything, CSRF checks run before the session lookup,
  // and the session check runs before any route handler (E19).
  app.use("*", securityHeaders);
  app.use("*", csrfGuard);
  app.use("*", requireSession);
  app.use("*", async (c, next) => {
    c.set("deps", deps);
    await next();
  });

  app.route("/api/auth", authRoutes);
  app.route("/api/zones", zoneRoutes);
  app.route("/api/external-domains", externalDomainRoutes);
  app.route("/api/health", healthRoutes);
  app.route("/api/probe", probeRoutes);
  app.route("/api/audit", auditRoutes);
  app.route("/api/deployments", deploymentRoutes);
  app.route("/api/deployments", groupRoutes);
  app.route("/api/deployments", aliasRoutes);
  app.route("/api", transferRoutes);
  app.route("/api/routes", routeRoutes);
  app.route("/api/client-ip", clientIpRoutes);

  app.get("/api/me", (c) => {
    const session = c.get("session");
    const body: MeResponse = { username: session.username, sessionExpiresAt: session.expiresAt };
    return c.json(body);
  });

  app.notFound(() => {
    throw new ApiError(404, "not_found", "Not found.", "Check the path. This Worker answers /api; every other path is the dashboard (built with `pnpm build:web`).");
  });

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json(error.toBody(), error.status as 400, error.headers);
    }
    // Log the error type only: messages from drivers can echo request data.
    console.error("unhandled_error", error instanceof Error ? error.name : "unknown");
    return c.json(
      { error: { code: "internal_error", message: "Something went wrong.", hint: "Try again; check the Worker logs if it persists." } },
      500,
    );
  });

  return app;
}

export const app = createApp();

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response =>
    app.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;
