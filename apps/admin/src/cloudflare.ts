import { CfApiError, CfClient, type CfClientOptions } from "@convex-relay/cf-client";
import type { Context } from "hono";
import type { AppEnv, Env } from "./env.js";
import { ApiError } from "./errors.js";

/** Things routes need from the outside world; tests swap them for fakes (see `createApp`). */
export interface Deps {
  /** Builds the Cloudflare client for one request. */
  cfClient: (env: Env) => CfClient;
  /** Used by the Convex probe. Never called with a user-supplied URL. */
  fetch: typeof fetch;
}

export function isConfigured(value: string | undefined): value is string {
  return typeof value === "string" && value.trim() !== "" && value !== "REPLACE_ME";
}

/**
 * The one place a `CfClient` is built from the Worker env (N4). Tests pass `options.fetch`
 * (and a no-op `sleep`) through the `cfClient` dependency; nothing else constructs a client.
 */
export function createCfClient(
  env: Pick<Env, "CF_API_TOKEN" | "CF_ACCOUNT_ID">,
  options: Partial<Omit<CfClientOptions, "apiToken" | "accountId">> = {},
): CfClient {
  const missing: string[] = [];
  if (!isConfigured(env.CF_API_TOKEN)) missing.push("CF_API_TOKEN");
  if (!isConfigured(env.CF_ACCOUNT_ID)) missing.push("CF_ACCOUNT_ID");
  if (missing.length > 0) {
    throw new ApiError(
      503,
      "server_misconfigured",
      `Cloudflare access is not configured: ${missing.join(", ")}.`,
      missing[0] === "CF_API_TOKEN"
        ? "Run `wrangler secret put CF_API_TOKEN` and set CF_ACCOUNT_ID in apps/admin/wrangler.toml."
        : "Set CF_ACCOUNT_ID in apps/admin/wrangler.toml and redeploy.",
    );
  }
  return new CfClient({ apiToken: env.CF_API_TOKEN, accountId: env.CF_ACCOUNT_ID, ...options });
}

export const defaultDeps: Deps = {
  cfClient: (env) => createCfClient(env),
  fetch: (input, init) => globalThis.fetch(input, init),
};

export const cf = (c: Context<AppEnv>): CfClient => c.get("deps").cfClient(c.env);

/** HTTP status the admin answers with for each Cloudflare failure. 401 is never used: it means "log in again" to the UI. */
const CF_STATUS: Record<CfApiError["code"], number> = {
  missing_permission: 403,
  rate_limited: 429,
  not_found: 404,
  conflict: 409,
  custom_hostnames_not_enabled: 409,
  custom_hostnames_quota: 409,
  hostname_rejected: 400,
  invalid_token: 502,
  cloudflare_unavailable: 502,
  cloudflare_unreachable: 502,
  cloudflare_error: 502,
  unexpected_response: 502,
};

/** Map a Cloudflare client failure to the standard API error. Other errors pass through unchanged. */
export function toApiError(error: unknown): unknown {
  if (!(error instanceof CfApiError)) return error;
  const body = error.toApiError();
  // `not_found` is reserved for "this path does not exist on the admin" (a feature of a later version: clients show
  // "not available yet"). A Cloudflare 404 that reaches the client is a different thing and must not look like that.
  const code = body.code === "not_found" ? "cloudflare_not_found" : body.code;
  return new ApiError(CF_STATUS[error.code], code, body.message, body.hint);
}
