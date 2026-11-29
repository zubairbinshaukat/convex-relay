/**
 * "Real visitor IP": the admin keeps every app's entry of the relay secret `CLIENT_IP_SECRETS` (apps/relay/src/index.ts,
 * `parseClientIpSecrets`) so the owner can copy the whole, merged value instead of keeping it by hand. The rules here are the relay's rules, so a value built or accepted here is one the
 * relay parses. The owner can paste the value into the relay by hand, or have the admin write that one secret
 * ("Apply to relay", `POST /api/client-ip/apply-relay`).
 */
import { z } from "zod";

/** Name of the relay Worker secret. */
export const CLIENT_IP_SECRETS_NAME = "CLIENT_IP_SECRETS";
/** Cloudflare's size limit for one Worker secret or variable value. */
export const WORKER_SECRET_MAX_BYTES = 5 * 1024;
export const CLIENT_IP_MAX_ENTRIES = 50;
export const CLIENT_IP_MAX_PATHS = 20;
export const CLIENT_IP_PATH_MAX_LENGTH = 200;
export const CLIENT_IP_SECRET_MAX_LENGTH = 256;

const SITE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.site$/;
const CLOUD_HOST = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.convex\.cloud$/;
/** The relay's header-value rule (`HEADER_VALUE`): printable ASCII, no spaces. */
const SECRET = /^[\x21-\x7e]+$/;
/**
 * The relay accepts any string that starts with `/` and compares it with the request's `url.pathname`. A pathname never
 * has spaces, non-ASCII characters, `?` or `#`, so such a path could never match: those are refused here.
 */
const PATH = /^\/[\x21\x22\x24-\x3e\x40-\x7e]*$/;

export const isClientIpSiteHost = (host: string): boolean => SITE_HOST.test(host);
export const isClientIpSecret = (secret: string): boolean => secret.length <= CLIENT_IP_SECRET_MAX_LENGTH && SECRET.test(secret);
export const isClientIpPath = (path: string): boolean => path.length <= CLIENT_IP_PATH_MAX_LENGTH && PATH.test(path);

export const clientIpSiteHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isClientIpSiteHost, { message: "Use the Convex site host, like happy-cat-123.convex.site." });

export const clientIpPathsSchema = z
  .array(z.string().refine(isClientIpPath, { message: "A path starts with / and has no spaces, ? or #." }))
  .min(1, { message: "Add at least one path." })
  .max(CLIENT_IP_MAX_PATHS, { message: `Use at most ${CLIENT_IP_MAX_PATHS} paths.` })
  .transform((paths) => [...new Set(paths)]);

export const clientIpIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, { message: "Not a valid Real visitor IP id." });

/** `POST /api/client-ip`: save a new entry. The server generates the secret. */
export const clientIpCreateRequestSchema = z.strictObject({
  siteHost: clientIpSiteHostSchema,
  paths: clientIpPathsSchema,
  /** The app (deployment group) it belongs to; `null` = not linked to an app. */
  deploymentGroup: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().default(null),
});
export type ClientIpCreateRequest = z.output<typeof clientIpCreateRequestSchema>;

/** `PATCH /api/client-ip/:id`: host and paths only. The secret is never edited, only rotated. */
export const clientIpPatchRequestSchema = z
  .strictObject({
    siteHost: clientIpSiteHostSchema.optional(),
    paths: clientIpPathsSchema.optional(),
    /** Link the entry to this app (a panel that found it by its host). */
    deploymentGroup: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    expectedUpdatedAt: z.string().min(1).max(64),
  })
  .refine((v) => v.siteHost !== undefined || v.paths !== undefined || v.deploymentGroup !== undefined, {
    message: "Send `siteHost`, `paths` or `deploymentGroup`.",
  });
export type ClientIpPatchRequest = z.output<typeof clientIpPatchRequestSchema>;

/** `POST /api/client-ip/:id/rotate`. */
export const clientIpRotateRequestSchema = z.strictObject({ expectedUpdatedAt: z.string().min(1).max(64) });

/** `POST /api/client-ip/import`: the current value of the relay secret, as pasted. */
export const clientIpImportRequestSchema = z.strictObject({ json: z.string().max(64 * 1024) });

/** `POST /api/client-ip/applied`: the owner pasted the combined value of this `version` into the relay. */
export const clientIpAppliedRequestSchema = z.strictObject({ version: z.string().min(1).max(64) });

/** `POST /api/client-ip/apply-relay`: write the combined value of this `version` into the relay Worker's secret. */
export const clientIpApplyRelayRequestSchema = z.strictObject({ version: z.string().min(1).max(64) });

export interface ClientIpEntryInput {
  siteHost: string;
  secret: string;
  paths: readonly string[];
}

/**
 * The whole relay secret, one line of JSON (`wrangler secret put` reads one line). Hosts are sorted so the same set of
 * entries always gives the same text. No entries gives `{}`, which the relay reads as "feature off".
 */
export function buildClientIpSecretsJson(entries: readonly ClientIpEntryInput[]): string {
  const sorted = [...entries].sort((a, b) => (a.siteHost < b.siteHost ? -1 : a.siteHost > b.siteHost ? 1 : 0));
  return JSON.stringify(Object.fromEntries(sorted.map((e) => [e.siteHost, { secret: e.secret, paths: [...e.paths] }])));
}

export type ClientIpImportParse = { ok: true; entries: ClientIpEntryInput[] } | { ok: false; message: string };

/**
 * Validate a pasted `CLIENT_IP_SECRETS` value. Stricter than the relay on purpose: the relay silently skips a bad
 * entry, an import names it so nothing is lost without the owner knowing.
 */
export function parseClientIpSecretsImport(text: string): ClientIpImportParse {
  const raw = text.trim();
  if (raw === "") return { ok: false, message: "Paste the current value of CLIENT_IP_SECRETS." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, message: "This is not valid JSON. Paste the whole line, starting with { and ending with }." };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, message: "CLIENT_IP_SECRETS is one JSON object: { \"<name>.convex.site\": { \"secret\": \"…\", \"paths\": [\"/…\"] } }." };
  }
  const items = Object.entries(parsed as Record<string, unknown>);
  if (items.length === 0) return { ok: false, message: "The JSON has no entries, so there is nothing to import." };
  if (items.length > CLIENT_IP_MAX_ENTRIES) return { ok: false, message: `Import at most ${CLIENT_IP_MAX_ENTRIES} entries at once.` };

  const entries: ClientIpEntryInput[] = [];
  const seen = new Set<string>();
  for (const [key, value] of items) {
    const host = key.trim().toLowerCase();
    const cloud = CLOUD_HOST.exec(host);
    if (cloud) return { ok: false, message: `${key}: HTTP actions live on .convex.site. Use ${cloud[1]}.convex.site.` };
    if (!SITE_HOST.test(host)) return { ok: false, message: `${key}: not a Convex site host. Use <name>.convex.site.` };
    if (seen.has(host)) return { ok: false, message: `${host} is in the JSON twice.` };
    seen.add(host);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, message: `${host}: the value must be an object with "secret" and "paths".` };
    }
    const { secret, paths } = value as { secret?: unknown; paths?: unknown };
    if (typeof secret !== "string" || secret === "") return { ok: false, message: `${host}: "secret" is missing.` };
    if (!isClientIpSecret(secret)) {
      return { ok: false, message: `${host}: the secret must be printable ASCII without spaces, at most ${CLIENT_IP_SECRET_MAX_LENGTH} characters.` };
    }
    if (!Array.isArray(paths) || paths.length === 0) return { ok: false, message: `${host}: "paths" must be a list with at least one path.` };
    if (paths.length > CLIENT_IP_MAX_PATHS) return { ok: false, message: `${host}: use at most ${CLIENT_IP_MAX_PATHS} paths.` };
    const bad = paths.find((p) => typeof p !== "string" || !isClientIpPath(p));
    if (bad !== undefined) return { ok: false, message: `${host}: ${JSON.stringify(bad)} is not a path (it must start with / and have no spaces, ? or #).` };
    entries.push({ siteHost: host, secret, paths: [...new Set(paths as string[])] });
  }
  return { ok: true, entries };
}

// -- responses --------------------------------------------------------------------------------

export interface ClientIpConfigDto {
  id: string;
  siteHost: string;
  paths: string[];
  /** `null` when the stored secret can no longer be decrypted (the admin's SESSION_SECRET changed): rotate it. */
  secret: string | null;
  /** The app it belongs to; `null` when it is not linked or that app was removed. */
  deploymentGroup: string | null;
  /** The app's label, or its primary address; `null` when unlinked. */
  appName: string | null;
  /** Last Generate, Rotate or Import of the secret. */
  secretSetAt: string;
  createdAt: string;
  /** Version token for PATCH and rotate (E14). */
  updatedAt: string;
}

export interface ClientIpCombined {
  /** The full value of CLIENT_IP_SECRETS, one line. */
  json: string;
  /** Opaque version of `json` (a keyed hash), for "I've updated the relay secret". */
  version: string;
  entries: number;
  bytes: number;
  /** Hosts left out because their secret cannot be read. */
  skipped: string[];
}

export interface ClientIpListResponse {
  configs: ClientIpConfigDto[];
  combined: ClientIpCombined;
  /** What the owner last marked as pasted into the relay. */
  applied: { version: string | null; at: string | null };
  /** Last change to any entry, deletes included. */
  changedAt: string | null;
  /** The combined value differs from the one marked as applied: the relay secret needs the new value. */
  pending: boolean;
}

export type ClientIpImportStatus = "created" | "updated" | "unchanged";

export interface ClientIpImportResult {
  siteHost: string;
  status: ClientIpImportStatus;
  deploymentGroup: string | null;
  appName: string | null;
}

export interface ClientIpImportResponse {
  results: ClientIpImportResult[];
  /** The import was everything saved here, so the combined value is what the relay has: it was marked applied. */
  markedApplied: boolean;
  state: ClientIpListResponse;
}

export const clientIpConfigSchema = z.object({
  id: z.string(),
  siteHost: z.string(),
  paths: z.array(z.string()),
  secret: z.string().nullable(),
  deploymentGroup: z.string().nullable(),
  appName: z.string().nullable(),
  secretSetAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const clientIpCombinedSchema = z.object({
  json: z.string(),
  version: z.string(),
  entries: z.number(),
  bytes: z.number(),
  skipped: z.array(z.string()),
});
export const clientIpListResponseSchema = z.object({
  configs: z.array(clientIpConfigSchema),
  combined: clientIpCombinedSchema,
  applied: z.object({ version: z.string().nullable(), at: z.string().nullable() }),
  changedAt: z.string().nullable(),
  pending: z.boolean(),
});
export const clientIpImportResultSchema = z.object({
  siteHost: z.string(),
  status: z.enum(["created", "updated", "unchanged"]),
  deploymentGroup: z.string().nullable(),
  appName: z.string().nullable(),
});
export const clientIpImportResponseSchema = z.object({
  results: z.array(clientIpImportResultSchema),
  markedApplied: z.boolean(),
  state: clientIpListResponseSchema,
});

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ClientIpSchemaChecks = [
  Assert<Same<z.output<typeof clientIpConfigSchema>, ClientIpConfigDto>>,
  Assert<Same<z.output<typeof clientIpCombinedSchema>, ClientIpCombined>>,
  Assert<Same<z.output<typeof clientIpListResponseSchema>, ClientIpListResponse>>,
  Assert<Same<z.output<typeof clientIpImportResultSchema>, ClientIpImportResult>>,
  Assert<Same<z.output<typeof clientIpImportResponseSchema>, ClientIpImportResponse>>,
];
