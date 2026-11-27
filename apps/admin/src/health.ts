import { CfApiError, PERMISSIONS, type CfClient, type Zone } from "@convex-relay/cf-client";
import type { ErrorInfo, HealthResponse, PermissionCheck } from "@convex-relay/shared";
import { Hono } from "hono";
import { isConfigured } from "./cloudflare.js";
import type { AppEnv } from "./env.js";

export const healthRoutes = new Hono<AppEnv>();

interface SimpleCheck {
  ok: boolean;
  error: string | null;
}

/** Only fixed strings and the error class name: driver messages can echo bindings or data. */
async function binding(name: string, run: () => Promise<unknown>): Promise<SimpleCheck> {
  try {
    await run();
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: `${name} check failed (${error instanceof Error ? error.name : "unknown"}).` };
  }
}

function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof CfApiError) return error.toApiError();
  return { code: "unknown", message: "The check failed unexpectedly.", hint: "Check the Worker logs." };
}

interface Probe {
  name: string;
  required: boolean;
  /** `read` probes prove the permission; `edit` probes only prove read access, since edit cannot be tested without changing something. */
  kind: "read" | "edit";
  scope: "account" | "zone" | "none";
  run?: (client: CfClient, zone: Zone | undefined) => Promise<void>;
}

/** PRD section 9, step 3. Names match what the Cloudflare dashboard shows. */
const PROBES: Probe[] = [
  { name: PERMISSIONS.zoneRead, required: true, kind: "read", scope: "none" }, // run separately: it also finds the zone used below
  {
    name: PERMISSIONS.accountSettingsRead,
    required: true,
    kind: "read",
    scope: "account",
    run: async (client) => void (await client.getAccount()),
  },
  {
    name: PERMISSIONS.workersScriptsEdit,
    required: true,
    kind: "edit",
    scope: "account",
    run: async (client) => void (await client.listWorkersDomains()),
  },
  {
    name: PERMISSIONS.zoneSettingsEdit,
    required: true,
    kind: "edit",
    scope: "zone",
    run: async (client, zone) => void (await client.getEch(zone!.id)),
  },
  {
    name: PERMISSIONS.dnsEdit,
    required: true,
    kind: "edit",
    scope: "zone",
    run: (client, zone) => client.probeDnsAccess(zone!.id),
  },
  {
    name: PERMISSIONS.workersRoutesEdit,
    required: true,
    kind: "edit",
    scope: "zone",
    run: (client, zone) => client.probeWorkersRoutesAccess(zone!.id),
  },
  { name: PERMISSIONS.sslEdit, required: false, kind: "edit", scope: "none" },
];

const check = (probe: Probe, status: PermissionCheck["status"], detail: string | null): PermissionCheck => ({
  name: probe.name,
  required: probe.required,
  status,
  detail,
});

async function runProbe(probe: Probe, client: CfClient, zone: Zone | undefined): Promise<PermissionCheck> {
  if (!probe.run) return check(probe, "unverified", "Only needed for external domains; not checked.");
  try {
    await probe.run(client, zone);
    return probe.kind === "read"
      ? check(probe, "ok", null)
      : check(probe, "unverified", "Read access works; edit access cannot be tested without changing something.");
  } catch (error) {
    if (error instanceof CfApiError && error.isMissingPermission) {
      return check(probe, "missing", "Cloudflare refused the request (403). Add this permission to the token.");
    }
    return check(probe, "unverified", `The test call failed (${error instanceof CfApiError ? error.code : "unknown"}).`);
  }
}

/** Zone > Zone > Read, plus the zone the zone-scoped probes use. */
async function probeZones(client: CfClient): Promise<{ check: PermissionCheck; zone: Zone | undefined }> {
  const probe = PROBES[0] as Probe;
  try {
    const zones = await client.listZones();
    return { check: check(probe, "ok", zones.length === 0 ? "The token can see no zones." : null), zone: zones[0] };
  } catch (error) {
    if (error instanceof CfApiError && error.isMissingPermission) {
      return { check: check(probe, "missing", "Cloudflare refused the request (403). Add this permission to the token."), zone: undefined };
    }
    return { check: check(probe, "unverified", `The test call failed (${error instanceof CfApiError ? error.code : "unknown"}).`), zone: undefined };
  }
}

/** Mode B: the host zone the SSL probe runs against, and whether the permission is required (an external domain exists). */
export interface SslTarget {
  zoneId: string | null;
  required: boolean;
}

/**
 * "SSL and Certificates > Edit" cannot be tested without changing something, so the read side is probed with a one-item
 * list of custom hostnames on a host zone. Cloudflare answering "not enabled" (403 / 1404) proves the token is accepted.
 */
async function probeSsl(client: CfClient, target: SslTarget): Promise<PermissionCheck> {
  const probe: Probe = { name: PERMISSIONS.sslEdit, required: target.required, kind: "edit", scope: "none" };
  if (target.zoneId === null) return check(probe, "unverified", "Only needed for external domains; not checked until you add one.");
  try {
    await client.probeSslAccess(target.zoneId);
    return check(probe, "unverified", "Read access works; edit access cannot be tested without changing something.");
  } catch (error) {
    if (error instanceof CfApiError && error.isMissingPermission) {
      return check(probe, "missing", "Cloudflare refused the request (403). Add this permission to the token, with the host zone among its zone resources.");
    }
    if (error instanceof CfApiError && error.code === "custom_hostnames_not_enabled") {
      return check(probe, "unverified", "The token is accepted, but Custom Hostnames is not turned on for the host zone yet (SSL/TLS > Custom Hostnames > Enable).");
    }
    return check(probe, "unverified", `The test call failed (${error instanceof CfApiError ? error.code : "unknown"}).`);
  }
}

async function checkPermissions(client: CfClient, accountOk: boolean, ssl: SslTarget): Promise<PermissionCheck[]> {
  const accountProbes = PROBES.filter((p) => p.scope === "account");
  const [zones, accountResults, sslResult] = await Promise.all([
    probeZones(client),
    Promise.all(
      accountProbes.map((p) =>
        accountOk ? runProbe(p, client, undefined) : Promise.resolve(check(p, "unverified", "CF_ACCOUNT_ID is not set.")),
      ),
    ),
    probeSsl(client, ssl),
  ]);
  const zoneProbes = PROBES.filter((p) => p.scope === "zone");
  const zoneResults = await Promise.all(
    zoneProbes.map((p) =>
      zones.zone ? runProbe(p, client, zones.zone) : Promise.resolve(check(p, "unverified", "No zone is visible to the token to test against.")),
    ),
  );
  const results = new Map<string, PermissionCheck>(
    [zones.check, ...accountResults, ...zoneResults, sslResult].map((r) => [r.name, r]),
  );
  // Keep the PRD order; the optional, never-probed permissions are filled in below.
  return PROBES.map((p) => results.get(p.name) ?? check(p, "unverified", "Only needed for external domains; not checked."));
}

healthRoutes.get("/", async (c) => {
  // Is any external domain set up? Then the SSL permission is required and probed on its host zone.
  const sslTarget: SslTarget = await c.env.DB
    .prepare("SELECT host_zone_id FROM domains WHERE mode = 'external' AND host_zone_id IS NOT NULL ORDER BY created_at LIMIT 1")
    .first<{ host_zone_id: string }>()
    .then((row) => ({ zoneId: row?.host_zone_id ?? null, required: row !== null }))
    .catch(() => ({ zoneId: null, required: false }));
  const [db, kv] = await Promise.all([
    binding("D1", () => c.env.DB.prepare("SELECT 1").first()),
    binding("KV", () => c.env.RELAY_ROUTES.get("__relay_health__")),
  ]);

  const accountOk = isConfigured(c.env.CF_ACCOUNT_ID);
  const accountId: SimpleCheck = accountOk
    ? { ok: true, error: null }
    : { ok: false, error: "CF_ACCOUNT_ID is not set. Set it in apps/admin/wrangler.toml and redeploy." };

  let token: HealthResponse["checks"]["token"];
  let permissions: PermissionCheck[] = [];
  if (!isConfigured(c.env.CF_API_TOKEN)) {
    token = {
      ok: false,
      status: null,
      error: { code: "token_missing", message: "CF_API_TOKEN is not set.", hint: "Run `wrangler secret put CF_API_TOKEN` with a token from PRD section 9, step 3." },
    };
  } else {
    // Token verification needs no account id; give the client a placeholder so a missing one is reported, not thrown.
    const client = c.get("deps").cfClient({ ...c.env, CF_ACCOUNT_ID: accountOk ? c.env.CF_ACCOUNT_ID : "unset" });
    try {
      const verified = await client.verifyToken();
      token =
        verified.status === "active"
          ? { ok: true, status: verified.status, error: null }
          : {
              ok: false,
              status: verified.status,
              error: { code: "token_not_active", message: `The API token status is "${verified.status}".`, hint: "Create a new token and run `wrangler secret put CF_API_TOKEN`." },
            };
    } catch (error) {
      token = { ok: false, status: null, error: errorInfo(error) };
    }
    if (token.ok) permissions = await checkPermissions(client, accountOk, sslTarget);
  }

  if (permissions.length === 0) {
    // Token unusable: nothing could be tested.
    permissions = PROBES.map((p) => check(p.name === PERMISSIONS.sslEdit ? { ...p, required: sslTarget.required } : p, "unverified", "Not tested: the API token is not usable."));
  }
  const missing = permissions.filter((p) => p.status === "missing").map((p) => p.name);
  const permissionsOk = token.ok && !permissions.some((p) => p.required && p.status === "missing");

  const body: HealthResponse = {
    ok: db.ok && kv.ok && accountId.ok && token.ok && permissionsOk,
    checks: { db, kv, accountId, token, permissions: { ok: permissionsOk, items: permissions, missing } },
  };
  return c.json(body);
});
