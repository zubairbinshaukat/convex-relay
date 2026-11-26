import type { MiddlewareHandler } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import { sha256Hex } from "./crypto/bytes.js";
import type { AppEnv } from "./env.js";
import { ApiError, unauthenticated } from "./errors.js";

export const SESSION_COOKIE = "__Host-session";
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const CSP = "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

/** S7: security headers on every response, including errors. */
export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header("Content-Security-Policy", CSP);
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  if (new URL(c.req.url).pathname.startsWith("/api")) c.header("Cache-Control", "no-store");
};

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function allowedOrigins(adminHost: string): string[] {
  const origins = [`https://${adminHost}`];
  // Local `wrangler dev` serves plain http on localhost.
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(adminHost)) origins.push(`http://${adminHost}`);
  return origins;
}

/**
 * S6 (CSRF): every state-changing request must carry `Origin` equal to the admin host and a
 * JSON content type. A cross-site form or simple fetch can set neither.
 */
export const csrfGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!SAFE_METHODS.has(c.req.method)) {
    const host = c.env.ADMIN_HOST;
    const origin = c.req.header("origin");
    if (!host || host === "REPLACE_ME") {
      throw new ApiError(503, "server_misconfigured", "ADMIN_HOST is not configured.", "Set ADMIN_HOST in apps/admin/wrangler.toml and redeploy.");
    }
    if (!origin || !allowedOrigins(host).includes(origin)) {
      throw new ApiError(403, "bad_origin", "Request origin is not allowed.", `Send an Origin header equal to https://${host}.`);
    }
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? "")) {
      throw new ApiError(415, "unsupported_media_type", "Only application/json is accepted.", "Send Content-Type: application/json.");
    }
  }
  await next();
};

/** Requests that work without a session (S2). Everything else under /api needs one (E19). */
const PUBLIC_API = new Set([
  "GET /api/auth/status",
  "POST /api/auth/login",
  "POST /api/auth/setup/start",
  "POST /api/auth/setup/finish",
]);

/**
 * Validates the session cookie against D1 on every protected `/api` call. Missing, malformed,
 * unknown or expired sessions get 401; there is no unauthenticated fallback (E19).
 */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { pathname } = new URL(c.req.url);
  if (!pathname.startsWith("/api") || PUBLIC_API.has(`${c.req.method} ${pathname}`)) {
    await next();
    return;
  }
  const reject = () => {
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
    return unauthenticated();
  };

  const token = getCookie(c, SESSION_COOKIE);
  if (!token || !TOKEN_SHAPE.test(token)) throw reject();

  const idHash = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    "SELECT s.admin_id, s.expires_at, a.username FROM sessions s JOIN admin a ON a.id = s.admin_id WHERE s.id_hash = ?1",
  )
    .bind(idHash)
    .first<{ admin_id: string; expires_at: string; username: string }>();
  if (!row) throw reject();
  if (row.expires_at <= new Date().toISOString()) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?1").bind(idHash).run();
    throw reject();
  }
  c.set("session", { idHash, adminId: row.admin_id, username: row.username, expiresAt: row.expires_at });
  await next();
};
