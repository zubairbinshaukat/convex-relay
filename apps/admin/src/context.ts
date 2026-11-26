import type { Context } from "hono";
import type { AppEnv, Env } from "./env.js";
import { ApiError } from "./errors.js";

/** Both secrets must be set (32+ chars) before any auth endpoint works. */
export function assertSecretsConfigured(env: Env): void {
  const missing: string[] = [];
  if (!env.SETUP_TOKEN || env.SETUP_TOKEN.length < 32) missing.push("SETUP_TOKEN");
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) missing.push("SESSION_SECRET");
  if (missing.length > 0) {
    throw new ApiError(
      503,
      "server_misconfigured",
      `Missing or too short secret: ${missing.join(", ")}.`,
      `Run \`wrangler secret put ${missing[0]}\` with a random value of 32+ characters.`,
    );
  }
}

export function clientIp(c: Context<AppEnv>): string {
  return c.req.header("cf-connecting-ip") ?? "unknown";
}

export function userAgent(c: Context<AppEnv>): string | null {
  return c.req.header("user-agent")?.slice(0, 256) ?? null;
}

/** Run background work after the response when possible; await it where there is no ExecutionContext (tests). */
export async function background(c: Context<AppEnv>, work: Promise<unknown>): Promise<void> {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
}
