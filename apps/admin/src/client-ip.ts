import {
  CLIENT_IP_SECRETS_NAME,
  WORKER_SECRET_MAX_BYTES,
  buildClientIpSecretsJson,
  clientIpApplyRelayRequestSchema,
  clientIpAppliedRequestSchema,
  clientIpCreateRequestSchema,
  clientIpIdSchema,
  clientIpImportRequestSchema,
  clientIpPatchRequestSchema,
  clientIpRotateRequestSchema,
  parseClientIpSecretsImport,
  parseDeploymentInput,
  type ClientIpConfigDto,
  type ClientIpEntryInput,
  type ClientIpImportResponse,
  type ClientIpImportResult,
  type ClientIpListResponse,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { auditBestEffort } from "./audit.js";
import { hmacSha256Hex, randomBytes, toHex, utf8 } from "./crypto/bytes.js";
import { decryptString, encryptString } from "./crypto/secrets.js";
import { cf, isConfigured, toApiError } from "./cloudflare.js";
import type { AppEnv } from "./env.js";
import { ApiError } from "./errors.js";
import { readJson, validate } from "./http.js";
import { nextTimestamp } from "./time.js";

/**
 * Real visitor IP (relay secret CLIENT_IP_SECRETS). Every app's host, paths and secret are saved here so the dashboard
 * can show the whole merged value to paste into the relay, or write it there with "Apply to relay" (the one place
 * that calls Cloudflare). Secrets are encrypted at rest with a key derived from SESSION_SECRET (like the TOTP secret) and never
 * go into the audit log.
 */
export const clientIpRoutes = new Hono<AppEnv>();

interface ConfigRow {
  id: string;
  site_host: string;
  deployment_group: string | null;
  paths: string;
  secret_enc: string;
  secret_set_at: string;
  created_at: string;
  updated_at: string;
}

interface StateRow {
  applied_version: string | null;
  applied_at: string | null;
  changed_at: string | null;
}

interface AppInfo {
  name: string;
  /** Convex deployment names the app's routes point at. */
  deployments: Set<string>;
}

const CONFIG_SELECT = "SELECT id, site_host, deployment_group, paths, secret_enc, secret_set_at, created_at, updated_at FROM client_ip_configs";

const notFound = () =>
  new ApiError(404, "client_ip_not_found", "No Real visitor IP setup with this id.", "Reload the page; it may have been removed.");
const stale = () =>
  new ApiError(409, "conflict", "This Real visitor IP setup was changed somewhere else.", "Reload it and apply your change again.");
const dbError = () =>
  new ApiError(500, "database_error", "The database rejected the change.", "Try again; check the Worker logs if it persists.");

const idParam = (c: Context<AppEnv>): string => validate(clientIpIdSchema, c.req.param("id"), "Use an id from GET /api/client-ip.");

/** 32 random bytes as 64 hex characters: a valid header value and safe to paste into a shell. */
const newSecret = (): string => toHex(randomBytes(32));

const parsePaths = (text: string): string[] => {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
};

async function loadApps(db: D1Database): Promise<Map<string, AppInfo>> {
  const { results } = await db
    .prepare("SELECT deployment_group, project_label, hostname, kind, is_primary, target_url FROM routes ORDER BY is_primary DESC, kind, hostname")
    .all<{ deployment_group: string; project_label: string | null; hostname: string; kind: string; is_primary: number; target_url: string }>();
  const apps = new Map<string, AppInfo>();
  for (const r of results) {
    let app = apps.get(r.deployment_group);
    if (!app) {
      // Rows come primary first, cloud before site, so the first one names the app when it has no label.
      app = { name: r.project_label ?? r.hostname, deployments: new Set() };
      apps.set(r.deployment_group, app);
    }
    const deployment = parseDeploymentInput(r.target_url);
    if (deployment !== null) app.deployments.add(deployment);
  }
  return apps;
}

/** The app whose routes point at the deployment of `siteHost` (oldest group id first for a stable pick), skipping `taken`. */
function appForHost(apps: Map<string, AppInfo>, siteHost: string, taken: ReadonlySet<string>): string | null {
  const deployment = siteHost.split(".")[0] ?? "";
  for (const [group, app] of [...apps].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!taken.has(group) && app.deployments.has(deployment)) return group;
  }
  return null;
}

async function readSecret(c: Context<AppEnv>, row: ConfigRow): Promise<string | null> {
  return decryptString(c.env.SESSION_SECRET, "client-ip-secret", row.secret_enc);
}

const encryptSecret = (c: Context<AppEnv>, secret: string): Promise<string> => encryptString(c.env.SESSION_SECRET, "client-ip-secret", secret);

const loadConfig = (db: D1Database, id: string): Promise<ConfigRow | null> => db.prepare(`${CONFIG_SELECT} WHERE id = ?1`).bind(id).first<ConfigRow>();

const touchState = (db: D1Database, at: string): D1PreparedStatement =>
  db.prepare("INSERT INTO client_ip_state (id, changed_at) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET changed_at = excluded.changed_at").bind(at);

/** Everything the dashboard shows: every entry with its secret, and the combined value with its version. */
export async function buildState(c: Context<AppEnv>): Promise<ClientIpListResponse> {
  const db = c.env.DB;
  const [{ results: rows }, state, apps] = await Promise.all([
    db.prepare(`${CONFIG_SELECT} ORDER BY site_host`).all<ConfigRow>(),
    db.prepare("SELECT applied_version, applied_at, changed_at FROM client_ip_state WHERE id = 1").first<StateRow>(),
    loadApps(db),
  ]);
  const configs: ClientIpConfigDto[] = [];
  const entries: ClientIpEntryInput[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    const secret = await readSecret(c, row);
    const paths = parsePaths(row.paths);
    const app = row.deployment_group === null ? undefined : apps.get(row.deployment_group);
    configs.push({
      id: row.id,
      siteHost: row.site_host,
      paths,
      secret,
      deploymentGroup: app ? row.deployment_group : null,
      appName: app?.name ?? null,
      secretSetAt: row.secret_set_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
    if (secret === null || paths.length === 0) skipped.push(row.site_host);
    else entries.push({ siteHost: row.site_host, secret, paths });
  }
  const json = buildClientIpSecretsJson(entries);
  const version = await versionOf(c, json);
  const appliedVersion = state?.applied_version ?? null;
  return {
    configs,
    combined: { json, version, entries: entries.length, bytes: utf8(json).length, skipped },
    applied: { version: appliedVersion, at: state?.applied_at ?? null },
    changedAt: state?.changed_at ?? null,
    pending: version !== appliedVersion && (entries.length > 0 || appliedVersion !== null),
  };
}

/** A keyed hash of the combined value: it changes whenever the value does, and reveals nothing about the secrets. */
async function versionOf(c: Context<AppEnv>, json: string): Promise<string> {
  return (await hmacSha256Hex(c.env.SESSION_SECRET, `client-ip-secrets-version:${json}`)).slice(0, 24);
}

const hostTaken = (id?: string) =>
  new ApiError(409, "client_ip_host_taken", "This Convex site host already has a Real visitor IP setup.", "Open that setup instead, or remove it first.", {}, id === undefined ? undefined : { id });

function uniqueViolation(error: unknown): "host" | "group" | null {
  const message = error instanceof Error ? error.message : "";
  if (!/UNIQUE/i.test(message)) return null;
  return /deployment_group/.test(message) ? "group" : "host";
}

const appTaken = () =>
  new ApiError(409, "client_ip_exists", "This app already has a Real visitor IP setup.", "Reload the app; its setup is shown there.");

// ---------------------------------------------------------------------------
// GET /api/client-ip
// ---------------------------------------------------------------------------

clientIpRoutes.get("/", async (c) => c.json(await buildState(c)));

// ---------------------------------------------------------------------------
// POST /api/client-ip  (Generate: the first secret is made here)
// ---------------------------------------------------------------------------

clientIpRoutes.post("/", async (c) => {
  const body = await readJson(c, clientIpCreateRequestSchema);
  const db = c.env.DB;
  const session = c.get("session");
  const existing = await db.prepare("SELECT id FROM client_ip_configs WHERE site_host = ?1").bind(body.siteHost).first<{ id: string }>();
  if (existing) throw hostTaken(existing.id);
  if (body.deploymentGroup !== null) {
    const group = await db.prepare("SELECT 1 AS x FROM routes WHERE deployment_group = ?1 LIMIT 1").bind(body.deploymentGroup).first();
    if (!group) throw new ApiError(404, "deployment_not_found", "No app with this id.", "Reload the app list; it may have been deleted.");
  }
  const now = nextTimestamp(null);
  const id = crypto.randomUUID();
  try {
    await db.batch([
      db
        .prepare("INSERT INTO client_ip_configs (id, site_host, deployment_group, paths, secret_enc, secret_set_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6)")
        .bind(id, body.siteHost, body.deploymentGroup, JSON.stringify(body.paths), await encryptSecret(c, newSecret()), now),
      touchState(db, now),
    ]);
  } catch (error) {
    const clash = uniqueViolation(error);
    if (clash === "group") throw appTaken();
    if (clash === "host") throw hostTaken();
    throw dbError();
  }
  await auditBestEffort(db, { actor: session.username, action: "client_ip.create", subject: body.siteHost, result: "ok", detail: `paths=${body.paths.length}` });
  return c.json(await buildState(c), 201);
});

// ---------------------------------------------------------------------------
// POST /api/client-ip/import  (one-time: what is live on the relay already)
// ---------------------------------------------------------------------------

clientIpRoutes.post("/import", async (c) => {
  const body = await readJson(c, clientIpImportRequestSchema, 80 * 1024);
  const parsed = parseClientIpSecretsImport(body.json);
  if (!parsed.ok) throw new ApiError(400, "invalid_client_ip_json", parsed.message, "Paste the whole CLIENT_IP_SECRETS line exactly as it is on the relay.");
  const db = c.env.DB;
  const session = c.get("session");
  const [{ results: rows }, apps] = await Promise.all([db.prepare(CONFIG_SELECT).all<ConfigRow>(), loadApps(db)]);
  const byHost = new Map(rows.map((r) => [r.site_host, r]));
  const taken = new Set(rows.flatMap((r) => (r.deployment_group !== null && apps.has(r.deployment_group) ? [r.deployment_group] : [])));
  const now = nextTimestamp(null);
  const statements: D1PreparedStatement[] = [];
  const results: ClientIpImportResult[] = [];

  for (const entry of parsed.entries) {
    const row = byHost.get(entry.siteHost);
    const pathsText = JSON.stringify(entry.paths);
    if (row) {
      const linked = row.deployment_group !== null && apps.has(row.deployment_group) ? row.deployment_group : null;
      const group = linked ?? appForHost(apps, entry.siteHost, taken);
      if (group !== null) taken.add(group);
      const sameSecret = (await readSecret(c, row)) === entry.secret;
      const same = sameSecret && row.paths === pathsText && group === row.deployment_group;
      if (!same) {
        statements.push(
          db
            .prepare("UPDATE client_ip_configs SET paths = ?2, secret_enc = ?3, secret_set_at = ?4, deployment_group = ?5, updated_at = ?6 WHERE id = ?1")
            .bind(row.id, pathsText, sameSecret ? row.secret_enc : await encryptSecret(c, entry.secret), sameSecret ? row.secret_set_at : now, group, nextTimestamp(row.updated_at)),
        );
      }
      results.push({ siteHost: entry.siteHost, status: same ? "unchanged" : "updated", deploymentGroup: group, appName: group === null ? null : (apps.get(group)?.name ?? null) });
    } else {
      const group = appForHost(apps, entry.siteHost, taken);
      if (group !== null) taken.add(group);
      statements.push(
        db
          .prepare("INSERT INTO client_ip_configs (id, site_host, deployment_group, paths, secret_enc, secret_set_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6)")
          .bind(crypto.randomUUID(), entry.siteHost, group, pathsText, await encryptSecret(c, entry.secret), now),
      );
      results.push({ siteHost: entry.siteHost, status: "created", deploymentGroup: group, appName: group === null ? null : (apps.get(group)?.name ?? null) });
    }
  }

  if (statements.length > 0) {
    try {
      // One transaction: the whole import lands, or none of it.
      await db.batch([...statements, touchState(db, now)]);
    } catch {
      throw dbError();
    }
  }

  // The pasted value is what the relay has. When it is also everything saved here, the combined value is live already.
  let state = await buildState(c);
  const importedJson = buildClientIpSecretsJson(parsed.entries);
  const markedApplied = importedJson === state.combined.json && state.applied.version !== state.combined.version;
  if (markedApplied) {
    await db
      .prepare("INSERT INTO client_ip_state (id, applied_version, applied_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET applied_version = excluded.applied_version, applied_at = excluded.applied_at")
      .bind(state.combined.version, now)
      .run();
    state = await buildState(c);
  }

  const count = (s: ClientIpImportResult["status"]) => results.filter((r) => r.status === s).length;
  await auditBestEffort(db, {
    actor: session.username,
    action: "client_ip.import",
    subject: null,
    result: "ok",
    detail: `created=${count("created")} updated=${count("updated")} unchanged=${count("unchanged")} linked=${results.filter((r) => r.deploymentGroup !== null).length}`,
  });
  const response: ClientIpImportResponse = { results, markedApplied, state };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// POST /api/client-ip/applied  ("I've updated the relay secret")
// ---------------------------------------------------------------------------

clientIpRoutes.post("/applied", async (c) => {
  const body = await readJson(c, clientIpAppliedRequestSchema);
  const db = c.env.DB;
  const current = await buildState(c);
  if (body.version !== current.combined.version) {
    throw new ApiError(
      409,
      "client_ip_changed",
      "The combined value changed after you copied it.",
      "Copy the new line, paste it into the relay secret, then mark it again.",
      {},
      { version: current.combined.version },
    );
  }
  await markApplied(db, body.version);
  await auditBestEffort(db, { actor: c.get("session").username, action: "client_ip.applied", subject: null, result: "ok", detail: `entries=${current.combined.entries}` });
  return c.json(await buildState(c));
});

const markApplied = (db: D1Database, version: string): Promise<unknown> =>
  db
    .prepare("INSERT INTO client_ip_state (id, applied_version, applied_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET applied_version = excluded.applied_version, applied_at = excluded.applied_at")
    .bind(version, nextTimestamp(null))
    .run();

// ---------------------------------------------------------------------------
// POST /api/client-ip/apply-relay  ("Apply to relay": the admin writes the relay Worker secret itself)
// ---------------------------------------------------------------------------

/**
 * Many live proxies share the relay Worker, so this only goes ahead when the line is exactly what the dashboard showed
 * and is complete: a stale version, an unreadable secret (the line would silently drop that app), an empty line (it
 * would switch the feature off for everyone) or a line over Cloudflare's 5 KB limit is refused before Cloudflare is called.
 * Only the one secret binding is written; the line and the secrets in it never reach the audit log or a response.
 */
clientIpRoutes.post("/apply-relay", async (c) => {
  const body = await readJson(c, clientIpApplyRelayRequestSchema);
  const db = c.env.DB;
  const actor = c.get("session").username;
  const refuse = async (error: ApiError): Promise<never> => {
    await auditBestEffort(db, { actor, action: "client_ip.apply_relay", subject: null, result: "error", detail: `rejected: ${error.code}` });
    throw error;
  };

  const current = await buildState(c);
  const { combined } = current;
  if (body.version !== combined.version) {
    return refuse(
      new ApiError(409, "client_ip_changed", "The combined value changed after you opened this.", "Review the new line, then apply it again.", {}, { version: combined.version }),
    );
  }
  if (current.configs.some((config) => config.secret === null)) {
    return refuse(
      new ApiError(
        409,
        "client_ip_unreadable",
        "A saved secret cannot be read, so its app would be dropped from the line.",
        "Rotate the secret of the app marked as unreadable, then apply again.",
        {},
        { hosts: combined.skipped },
      ),
    );
  }
  if (combined.skipped.length > 0) {
    return refuse(
      new ApiError(409, "client_ip_incomplete", "An app has no path, so it would be dropped from the line.", "Give it at least one path or remove it, then apply again.", {}, { hosts: combined.skipped }),
    );
  }
  if (combined.entries === 0) {
    return refuse(
      new ApiError(409, "client_ip_empty", "There is nothing to apply: the line has no apps, and applying it would turn Real visitor IP off for every app.", "Add an app first. To turn it off on purpose, change the relay secret by hand."),
    );
  }
  if (combined.bytes > WORKER_SECRET_MAX_BYTES) {
    return refuse(
      new ApiError(409, "client_ip_too_big", `The line is ${combined.bytes} bytes; Cloudflare allows ${WORKER_SECRET_MAX_BYTES} for one secret.`, "Remove an app or some paths, then apply again."),
    );
  }
  if (!isConfigured(c.env.RELAY_WORKER_NAME)) {
    return refuse(
      new ApiError(503, "server_misconfigured", "The relay Worker name is not configured: RELAY_WORKER_NAME.", "Set RELAY_WORKER_NAME in apps/admin/wrangler.toml and redeploy."),
    );
  }

  try {
    await cf(c).putWorkerSecret(c.env.RELAY_WORKER_NAME, { name: CLIENT_IP_SECRETS_NAME, text: combined.json });
  } catch (error) {
    const mapped = toApiError(error);
    // Nothing is marked applied. Only the error code is recorded: never the value.
    await auditBestEffort(db, { actor, action: "client_ip.apply_relay", subject: null, result: "error", detail: `cloudflare: ${mapped instanceof ApiError ? mapped.code : "unknown"}` });
    throw mapped;
  }

  // What was sent is `body.version`, even if an app changed while Cloudflare was answering: the state then shows it as pending.
  await markApplied(db, body.version);
  await auditBestEffort(db, { actor, action: "client_ip.apply_relay", subject: null, result: "ok", detail: `entries=${combined.entries}` });
  return c.json(await buildState(c));
});

// ---------------------------------------------------------------------------
// PATCH /api/client-ip/:id  (host and paths; never the secret)
// ---------------------------------------------------------------------------

clientIpRoutes.patch("/:id", async (c) => {
  const id = idParam(c);
  const body = await readJson(c, clientIpPatchRequestSchema);
  const db = c.env.DB;
  const row = await loadConfig(db, id);
  if (!row) throw notFound();
  if (body.expectedUpdatedAt !== row.updated_at) throw stale();
  const siteHost = body.siteHost ?? row.site_host;
  const pathsText = body.paths === undefined ? row.paths : JSON.stringify(body.paths);
  const group = body.deploymentGroup ?? row.deployment_group;
  const changed = [siteHost !== row.site_host ? "siteHost" : null, pathsText !== row.paths ? "paths" : null, group !== row.deployment_group ? "app" : null].filter(
    (f): f is string => f !== null,
  );
  if (changed.length > 0) {
    if (siteHost !== row.site_host) {
      const other = await db.prepare("SELECT id FROM client_ip_configs WHERE site_host = ?1").bind(siteHost).first<{ id: string }>();
      if (other) throw hostTaken(other.id);
    }
    if (group !== row.deployment_group && group !== null) {
      const exists = await db.prepare("SELECT 1 AS x FROM routes WHERE deployment_group = ?1 LIMIT 1").bind(group).first();
      if (!exists) throw new ApiError(404, "deployment_not_found", "No app with this id.", "Reload the app list; it may have been deleted.");
    }
    const updatedAt = nextTimestamp(row.updated_at);
    let wrote = false;
    try {
      const [result] = await db.batch([
        db
          .prepare("UPDATE client_ip_configs SET site_host = ?3, paths = ?4, deployment_group = ?5, updated_at = ?6 WHERE id = ?1 AND updated_at = ?2")
          .bind(id, row.updated_at, siteHost, pathsText, group, updatedAt),
        touchState(db, updatedAt),
      ]);
      wrote = (result?.meta.changes ?? 0) === 1;
    } catch (error) {
      const clash = uniqueViolation(error);
      if (clash === "group") throw appTaken();
      if (clash === "host") throw hostTaken();
      throw dbError();
    }
    if (!wrote) throw stale();
    await auditBestEffort(db, { actor: c.get("session").username, action: "client_ip.update", subject: siteHost, result: "ok", detail: `fields=${changed.join(",")}` });
  }
  return c.json(await buildState(c));
});

// ---------------------------------------------------------------------------
// POST /api/client-ip/:id/rotate  (a new secret; the old one stops working once both places have the new one)
// ---------------------------------------------------------------------------

clientIpRoutes.post("/:id/rotate", async (c) => {
  const id = idParam(c);
  const body = await readJson(c, clientIpRotateRequestSchema);
  const db = c.env.DB;
  const row = await loadConfig(db, id);
  if (!row) throw notFound();
  if (body.expectedUpdatedAt !== row.updated_at) throw stale();
  const updatedAt = nextTimestamp(row.updated_at);
  let wrote = false;
  try {
    const [result] = await db.batch([
      db
        .prepare("UPDATE client_ip_configs SET secret_enc = ?3, secret_set_at = ?4, updated_at = ?4 WHERE id = ?1 AND updated_at = ?2")
        .bind(id, row.updated_at, await encryptSecret(c, newSecret()), updatedAt),
      touchState(db, updatedAt),
    ]);
    wrote = (result?.meta.changes ?? 0) === 1;
  } catch {
    throw dbError();
  }
  if (!wrote) throw stale();
  await auditBestEffort(db, { actor: c.get("session").username, action: "client_ip.rotate", subject: row.site_host, result: "ok", detail: null });
  return c.json(await buildState(c));
});

// ---------------------------------------------------------------------------
// DELETE /api/client-ip/:id
// ---------------------------------------------------------------------------

clientIpRoutes.delete("/:id", async (c) => {
  const id = idParam(c);
  const db = c.env.DB;
  const row = await loadConfig(db, id);
  if (!row) throw notFound();
  const now = nextTimestamp(null);
  try {
    await db.batch([db.prepare("DELETE FROM client_ip_configs WHERE id = ?1").bind(id), touchState(db, now)]);
  } catch {
    throw dbError();
  }
  await auditBestEffort(db, { actor: c.get("session").username, action: "client_ip.delete", subject: row.site_host, result: "ok", detail: null });
  return c.json(await buildState(c));
});

