import { PROPAGATION_NOTE, deploymentCreateRequestSchema, type DeploymentCreateResponse } from "@convex-relay/shared";
import { Hono } from "hono";
import { auditBestEffort } from "../audit.js";
import { cf } from "../cloudflare.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { readJson } from "../http.js";
import { loadCreatableDomain, planRoutes, preflightRoutes, provisionRoutes, requireRelayService } from "./provision.js";

export const deploymentRoutes = new Hono<AppEnv>();

/**
 * POST /api/deployments (PRD 3.4, F2, E1-E7, E11). The pipeline itself lives in provision.ts, where aliases
 * and the import share it.
 *
 * Subrequest budget (free plan: 50 per request, counting D1, KV and fetch alike to be safe): 19 for a
 * pair on the happy path (D1: session, domain, duplicate check, 3 writes per route, audit = 10;
 * Cloudflare: zone, 2 DNS reads, 2 attaches = 5; probes 2; KV puts 2) and at most about 26 when the
 * second route fails and everything is rolled back (3 more calls per route plus the audit row).
 */
deploymentRoutes.post("/", async (c) => {
  const body = await readJson(c, deploymentCreateRequestSchema);
  const session = c.get("session");
  const db = c.env.DB;
  requireRelayService(c);
  cf(c); // answers 503 right away when the Cloudflare credentials are missing

  // Everything that can be refused without creating anything. Rejections are audited too.
  let checked;
  try {
    // The domain decides the proxy base, so it is loaded before the names are validated (E1, E4, E5).
    const domain = await loadCreatableDomain(db, body.domainId);
    const planned = planRoutes(body, domain.proxy_base);
    const warnings = await preflightRoutes(c, domain, planned, { saveAnyway: body.saveAnyway });
    checked = { domain, planned, warnings };
  } catch (error) {
    if (error instanceof ApiError) {
      await auditBestEffort(db, {
        actor: session.username,
        action: "deployment.create",
        subject: `${body.name} on ${body.domainId}`,
        result: "error",
        detail: `rejected: ${error.code}`,
      });
    }
    throw error;
  }
  const { domain, planned, warnings } = checked;
  const hostnames = planned.map((p) => p.hostname);

  const group = crypto.randomUUID();
  const routes = await provisionRoutes(c, {
    group,
    projectLabel: body.projectLabel ?? null,
    domain,
    planned,
    // The first hostname of a new deployment is its primary (PRD 4.5.1).
    primaryHostname: hostnames[0] ?? null,
    action: "deployment.create",
  });

  await auditBestEffort(db, {
    actor: session.username,
    action: "deployment.create",
    subject: hostnames[0] ?? null,
    result: "ok",
    detail: `group=${group} hostnames=${hostnames.join(",")} target=${planned[0]?.target}`,
  });
  const response: DeploymentCreateResponse = { group, routes, warnings, note: PROPAGATION_NOTE };
  return c.json(response, 201);
});
