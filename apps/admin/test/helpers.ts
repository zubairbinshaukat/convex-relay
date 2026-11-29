import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { sha256Hex } from "../src/crypto/bytes.js";
import { generateSessionToken } from "../src/crypto/recovery.js";
import { base32Decode, totp } from "../src/crypto/totp.js";
import worker, { createApp, type Deps, type Env } from "../src/index.js";

export const ORIGIN = `https://${env.ADMIN_HOST}`;
export const PASSWORD = "correct horse battery staple";
export const USERNAME = "owner";

export interface CallOptions {
  method?: string;
  body?: unknown;
  rawBody?: string;
  cookie?: string | null;
  origin?: string | null;
  contentType?: string | null;
  ip?: string;
  headers?: Record<string, string>;
  env?: Partial<Env>;
  /** Replace the Cloudflare client / fetch the app uses (see akeCloudflare). */
  deps?: Partial<Deps>;
}

/** Call the Worker's fetch handler like the runtime would. */
export async function call(path: string, options: CallOptions = {}): Promise<Response> {
  const method = options.method ?? (options.body !== undefined || options.rawBody !== undefined ? "POST" : "GET");
  const headers = new Headers(options.headers);
  const state = method !== "GET" && method !== "HEAD";
  if (options.origin !== null && state) headers.set("origin", options.origin ?? ORIGIN);
  if (options.contentType !== null && state) headers.set("content-type", options.contentType ?? "application/json");
  if (options.cookie) headers.set("cookie", options.cookie);
  headers.set("cf-connecting-ip", options.ip ?? "203.0.113.7");
  const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const ctx = createExecutionContext();
  const request = new Request(`https://admin.test.example${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  // The vitest config cannot override wrangler.toml vars, so tests set the account id here.
  const testEnv = { ...env, CF_ACCOUNT_ID: "acct-test", ...options.env } as Env;
  const response = options.deps ? await createApp(options.deps).fetch(request, testEnv, ctx) : await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export async function json<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.clone().json()) as T;
}

export async function resetDb(): Promise<void> {
  await env.DB.batch(
    ["sessions", "recovery_codes", "auth_attempts", "audit_log", "admin", "client_ip_configs", "client_ip_state", "routes", "domains"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The TOTP code for the 30 s step that contains `unixSeconds` (default: now, in fake time). */
export async function codeFor(secretBase32: string, unixSeconds = nowSeconds()): Promise<string> {
  return totp(base32Decode(secretBase32)!, unixSeconds);
}

/** Move fake time forward. Date only is faked, so D1/crypto I/O is untouched. */
export function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

export interface SetupResult {
  secret: string;
  recoveryCodes: string[];
}

/** Run /setup/start + /setup/finish. Leaves fake time 60 s ahead so the next TOTP code is a new step. */
export async function setupAdmin(username = USERNAME, password = PASSWORD): Promise<SetupResult> {
  const start = await call("/api/auth/setup/start", { body: { setupToken: env.SETUP_TOKEN, username, password } });
  expect(start.status).toBe(200);
  const { ticket, totpSecret } = await json<{ ticket: string; totpSecret: string }>(start);
  const finish = await call("/api/auth/setup/finish", {
    body: { setupToken: env.SETUP_TOKEN, ticket, code: await codeFor(totpSecret) },
  });
  expect(finish.status).toBe(200);
  const { recoveryCodes } = await json<{ recoveryCodes: string[] }>(finish);
  advance(60_000);
  return { secret: totpSecret, recoveryCodes };
}

/** Log in with a fresh TOTP code. Advances fake time by one step first so successive logins never replay a code. */
export async function loginTotp(
  secret: string,
  overrides: Partial<{ username: string; password: string; ip: string; skipAdvance: boolean }> = {},
): Promise<Response> {
  if (!overrides.skipAdvance) advance(31_000);
  return call("/api/auth/login", {
    ip: overrides.ip ?? "203.0.113.7",
    body: {
      username: overrides.username ?? USERNAME,
      password: overrides.password ?? PASSWORD,
      code: await codeFor(secret),
    },
  });
}

/** `name=value` of the session cookie from a login response, for the Cookie header. */
export function sessionCookie(response: Response): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const match = /^(__Host-session=[^;]+)/.exec(raw);
  if (!match) throw new Error(`no session cookie in: ${raw}`);
  return match[1]!;
}

export const rows = async <T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> =>
  (await env.DB.prepare(sql).bind(...binds).all<T>()).results;

/**
 * Insert an admin and a live session straight into D1 (no PBKDF2 / TOTP) and return the Cookie
 * header value. For tests that are about something other than login.
 */
export async function createSession(username = USERNAME): Promise<string> {
  const token = generateSessionToken();
  const now = new Date();
  const adminId = crypto.randomUUID();
  await env.DB.batch([
    env.DB
      .prepare("INSERT INTO admin (id, username, password_hash, password_salt, totp_secret_enc, created_at, updated_at) VALUES (?1, ?2, 'x', 'x', 'x', ?3, ?3)")
      .bind(adminId, username, now.toISOString()),
    env.DB
      .prepare("INSERT INTO sessions (id_hash, admin_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(await sha256Hex(token), adminId, now.toISOString(), new Date(now.getTime() + 3_600_000).toISOString()),
  ]);
  return `__Host-session=${token}`;
}
