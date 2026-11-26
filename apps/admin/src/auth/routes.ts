import {
  AUTH_MODE,
  loginRequestSchema,
  setupFinishRequestSchema,
  setupStartRequestSchema,
  type AuthStatusResponse,
  type LoginRequest,
  type LoginResponse,
  type SetupFinishResponse,
  type SetupStartResponse,
} from "@convex-relay/shared";
import { Hono, type Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { audit } from "../audit.js";
import { background, assertSecretsConfigured, clientIp, userAgent } from "../context.js";
import { hmacSha256Hex, safeEqual, sha256Hex } from "../crypto/bytes.js";
import { hashPassword, needsRehash, verifyPassword } from "../crypto/password.js";
import {
  RECOVERY_CODE_COUNT,
  generateRecoveryCode,
  generateSessionToken,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from "../crypto/recovery.js";
import { decryptString, encryptString } from "../crypto/secrets.js";
import { base32Decode, base32Encode, generateTotpSecret, otpauthUri, verifyTotp } from "../crypto/totp.js";
import type { AppEnv } from "../env.js";
import { ApiError, loginFailed } from "../errors.js";
import { readJson } from "../http.js";
import { SESSION_COOKIE } from "../middleware.js";
import { lockoutSeconds, purgeStale, recordAttempt } from "./rate-limit.js";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SETUP_TICKET_TTL_MS = 10 * 60 * 1000;
const ISSUER = "Convex Relay";
/** Fraction of auth requests that also run the stale-row cleanup. */
const PURGE_PROBABILITY = 0.1;

type Ctx = Context<AppEnv>;

interface AdminRow {
  id: string;
  username: string;
  password_hash: string;
  password_salt: string;
  totp_secret_enc: string;
  totp_last_step: number | null;
}

export const authRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

async function adminExists(db: D1Database): Promise<boolean> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM admin").first<{ n: number }>();
  return (row?.n ?? 0) > 0;
}

authRoutes.get("/status", async (c) => {
  const body: AuthStatusResponse = { setupRequired: !(await adminExists(c.env.DB)), authMode: AUTH_MODE };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// first-time setup
// ---------------------------------------------------------------------------

const setupUnavailable = () =>
  new ApiError(
    403,
    "setup_unavailable",
    "Setup is already complete.",
    "Setup only works while no admin exists. To start over, run `pnpm admin:reset` (see README).",
  );

/** Config, "no admin yet", IP lockout and constant-time SETUP_TOKEN check, shared by both setup steps. */
async function guardSetup(c: Ctx, setupToken: string, action: string): Promise<void> {
  assertSecretsConfigured(c.env);
  if (await adminExists(c.env.DB)) throw setupUnavailable();

  const ip = clientIp(c);
  const locked = await lockoutSeconds(c.env.DB, null, ip);
  if (locked > 0) {
    throw new ApiError(429, "too_many_attempts", "Too many failed attempts.", "Wait before trying again.", {
      "retry-after": String(locked),
    });
  }
  if (!(await safeEqual(setupToken, c.env.SETUP_TOKEN))) {
    await recordAttempt(c.env.DB, null, ip, false);
    await audit(c.env.DB, { actor: "anonymous", action, result: "error", detail: "invalid_setup_token" });
    throw new ApiError(403, "invalid_setup_token", "Invalid setup token.", "Use the SETUP_TOKEN secret you set with wrangler.");
  }
}

const ticketSchema = z.object({
  v: z.literal(1),
  username: z.string(),
  hash: z.string(),
  salt: z.string(),
  totpSecret: z.string(),
  exp: z.number(),
});

authRoutes.post("/setup/start", async (c) => {
  const body = await readJson(c, setupStartRequestSchema);
  await guardSetup(c, body.setupToken, "auth.setup_start");

  const password = await hashPassword(body.password);
  const secret = generateTotpSecret();
  const totpSecret = base32Encode(secret);
  const ticket = await encryptString(
    c.env.SESSION_SECRET,
    "setup-ticket",
    JSON.stringify({
      v: 1,
      username: body.username,
      hash: password.hash,
      salt: password.salt,
      totpSecret,
      exp: Date.now() + SETUP_TICKET_TTL_MS,
    } satisfies z.infer<typeof ticketSchema>),
  );
  await audit(c.env.DB, { actor: "anonymous", action: "auth.setup_start", subject: body.username, result: "ok" });
  const response: SetupStartResponse = {
    ticket,
    totpSecret,
    otpauthUri: otpauthUri({ secretBase32: totpSecret, username: body.username, issuer: ISSUER }),
    expiresInSeconds: SETUP_TICKET_TTL_MS / 1000,
  };
  return c.json(response);
});

authRoutes.post("/setup/finish", async (c) => {
  const body = await readJson(c, setupFinishRequestSchema);
  await guardSetup(c, body.setupToken, "auth.setup_finish");

  const invalidTicket = () =>
    new ApiError(400, "invalid_ticket", "Setup session is invalid or expired.", "Start setup again.");
  const plain = await decryptString(c.env.SESSION_SECRET, "setup-ticket", body.ticket);
  if (plain === null) throw invalidTicket();
  let ticket: z.infer<typeof ticketSchema>;
  try {
    ticket = ticketSchema.parse(JSON.parse(plain));
  } catch {
    throw invalidTicket();
  }
  if (ticket.exp <= Date.now()) throw invalidTicket();

  const ip = clientIp(c);
  const secret = base32Decode(ticket.totpSecret);
  const step = secret ? await verifyTotp(secret, body.code, Date.now(), null) : null;
  if (step === null) {
    await recordAttempt(c.env.DB, null, ip, false);
    await audit(c.env.DB, { actor: "anonymous", action: "auth.setup_finish", subject: ticket.username, result: "error", detail: "invalid_code" });
    throw new ApiError(400, "invalid_code", "That code is not valid.", "Check your authenticator app and try the current code.");
  }

  const adminId = crypto.randomUUID();
  const now = new Date().toISOString();
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
  const codeHashes = await Promise.all(codes.map((code) => hashRecoveryCode(normalizeRecoveryCode(code)!)));
  const totpSecretEnc = await encryptString(c.env.SESSION_SECRET, "totp-secret", ticket.totpSecret);

  // One atomic batch. `WHERE NOT EXISTS` makes two concurrent finishes race safely: only one admin row can exist.
  const db = c.env.DB;
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO admin (id, username, password_hash, password_salt, totp_secret_enc, created_at, updated_at, totp_last_step)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7 WHERE NOT EXISTS (SELECT 1 FROM admin)`,
      )
      .bind(adminId, ticket.username, ticket.hash, ticket.salt, totpSecretEnc, now, step),
    ...codeHashes.map((hash) =>
      db
        .prepare(
          "INSERT INTO recovery_codes (id, admin_id, code_hash, used_at) SELECT ?1, ?2, ?3, NULL WHERE EXISTS (SELECT 1 FROM admin WHERE id = ?2)",
        )
        .bind(crypto.randomUUID(), adminId, hash),
    ),
  ]);
  if (results[0]?.meta.changes !== 1) throw setupUnavailable();

  await audit(db, { actor: ticket.username, action: "auth.setup_finish", subject: ticket.username, result: "ok" });
  const response: SetupFinishResponse = { recoveryCodes: codes };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// login
// ---------------------------------------------------------------------------

function setSessionCookie(c: Ctx, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

// Dummy secret used when the user does not exist, so the TOTP check does the same work.
const DUMMY_TOTP_SECRET = new Uint8Array(20).fill(1);

type Factor = { kind: "totp"; step: number } | { kind: "recovery"; id: string };
type FactorResult = { factor: Factor } | { failure: "bad_code" | "undecryptable" };

async function checkSecondFactor(c: Ctx, body: LoginRequest, admin: AdminRow | null): Promise<FactorResult> {
  if (body.code !== undefined) {
    let secret: Uint8Array = DUMMY_TOTP_SECRET;
    let undecryptable = false;
    if (admin) {
      const plain = await decryptString(c.env.SESSION_SECRET, "totp-secret", admin.totp_secret_enc);
      const decoded = plain === null ? null : base32Decode(plain);
      if (decoded) secret = decoded;
      else undecryptable = true;
    }
    const step = await verifyTotp(secret, body.code, Date.now(), admin?.totp_last_step ?? null);
    if (admin && step !== null && !undecryptable) return { factor: { kind: "totp", step } };
    return { failure: undecryptable ? "undecryptable" : "bad_code" };
  }
  const normalized = normalizeRecoveryCode(body.recoveryCode ?? "");
  const hash = await hashRecoveryCode(normalized ?? "invalid");
  const row = await c.env.DB.prepare(
    "SELECT id FROM recovery_codes WHERE admin_id = ?1 AND code_hash = ?2 AND used_at IS NULL",
  )
    .bind(admin?.id ?? "", hash)
    .first<{ id: string }>();
  return row && normalized ? { factor: { kind: "recovery", id: row.id } } : { failure: "bad_code" };
}

/** Atomically consume the second factor. False means someone else got there first (replay / double use). */
async function consumeFactor(db: D1Database, adminId: string, factor: Factor): Promise<boolean> {
  const now = new Date().toISOString();
  const result =
    factor.kind === "totp"
      ? await db
          .prepare("UPDATE admin SET totp_last_step = ?1 WHERE id = ?2 AND (totp_last_step IS NULL OR totp_last_step < ?1)")
          .bind(factor.step, adminId)
          .run()
      : await db
          .prepare("UPDATE recovery_codes SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL")
          .bind(now, factor.id)
          .run();
  return result.meta.changes === 1;
}

authRoutes.post("/login", async (c) => {
  assertSecretsConfigured(c.env);
  const body = await readJson(c, loginRequestSchema);
  const db = c.env.DB;
  const ip = clientIp(c);

  const name = body.username.trim().toLowerCase();
  const admin = name
    ? await db
        .prepare(
          "SELECT id, username, password_hash, password_salt, totp_secret_enc, totp_last_step FROM admin WHERE username = ?1",
        )
        .bind(name)
        .first<AdminRow>()
    : null;

  // Rate-limit key. Unknown names are keyed by an HMAC so they lock out exactly like real
  // accounts, yet nothing the visitor typed (possibly a password) is ever stored or logged.
  const attemptKey = admin
    ? admin.username
    : `h:${(await hmacSha256Hex(c.env.SESSION_SECRET, `login-user:${name}`)).slice(0, 32)}`;

  if (Math.random() < PURGE_PROBABILITY) await background(c, purgeStale(db));

  const locked = await lockoutSeconds(db, attemptKey, ip);
  if (locked > 0) throw loginFailed(429, locked);
  // Always do the password work and the second-factor work, whether or not the user exists.
  const passwordOk = await verifyPassword(
    body.password,
    admin ? { hash: admin.password_hash, salt: admin.password_salt } : null,
  );
  const second = await checkSecondFactor(c, body, admin);

  let reason: string | null = null;
  if (!admin) reason = "unknown_user";
  else if (!passwordOk) reason = "bad_password";
  else if ("failure" in second) reason = second.failure;
  else if (!(await consumeFactor(db, admin.id, second.factor))) reason = "replayed_code";

  if (reason !== null || !admin || "failure" in second) {
    await recordAttempt(db, attemptKey, ip, false);
    await audit(db, { actor: "anonymous", action: "auth.login", subject: admin?.username ?? null, result: "error", detail: reason });
    if ((await lockoutSeconds(db, attemptKey, ip)) > 0) {
      await audit(db, { actor: "anonymous", action: "auth.lockout", subject: admin?.username ?? null, result: "error", detail: "user_or_ip_limit" });
    }
    throw loginFailed();
  }

  // Success.
  const token = generateSessionToken();
  const idHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  await db.batch([
    db
      .prepare("INSERT INTO sessions (id_hash, admin_id, created_at, expires_at, ip, user_agent) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(idHash, admin.id, new Date(now).toISOString(), expiresAt, ip === "unknown" ? null : ip, userAgent(c)),
    db
      .prepare("INSERT INTO auth_attempts (at, username, ip, ok) VALUES (?1, ?2, ?3, 1)")
      .bind(new Date(now).toISOString(), admin.username, ip),
  ]);

  if (needsRehash(admin.password_hash)) {
    const upgraded = await hashPassword(body.password);
    await db
      .prepare("UPDATE admin SET password_hash = ?1, password_salt = ?2, updated_at = ?3 WHERE id = ?4")
      .bind(upgraded.hash, upgraded.salt, new Date().toISOString(), admin.id)
      .run();
  }

  let recoveryCodesRemaining: number | null = null;
  if (second.factor.kind === "recovery") {
    const left = await db
      .prepare("SELECT COUNT(*) AS n FROM recovery_codes WHERE admin_id = ?1 AND used_at IS NULL")
      .bind(admin.id)
      .first<{ n: number }>();
    recoveryCodesRemaining = left?.n ?? 0;
    await audit(db, {
      actor: admin.username,
      action: "auth.recovery_code_used",
      subject: admin.username,
      result: "ok",
      detail: `remaining=${recoveryCodesRemaining}`,
    });
  }
  await audit(db, {
    actor: admin.username,
    action: "auth.login",
    subject: admin.username,
    result: "ok",
    detail: second.factor.kind,
  });

  setSessionCookie(c, token);
  const response: LoginResponse = { username: admin.username, sessionExpiresAt: expiresAt, recoveryCodesRemaining };
  return c.json(response);
});

// ---------------------------------------------------------------------------
// logout (session required: enforced by the global session middleware)
// ---------------------------------------------------------------------------

authRoutes.post("/logout", async (c) => {
  const session = c.get("session");
  await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?1").bind(session.idHash).run();
  await audit(c.env.DB, { actor: session.username, action: "auth.logout", subject: session.username, result: "ok" });
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
  return c.json({ ok: true });
});

authRoutes.post("/logout-all", async (c) => {
  const session = c.get("session");
  const result = await c.env.DB.prepare("DELETE FROM sessions WHERE admin_id = ?1").bind(session.adminId).run();
  await audit(c.env.DB, {
    actor: session.username,
    action: "auth.logout_all",
    subject: session.username,
    result: "ok",
    detail: `sessions=${result.meta.changes}`,
  });
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
  return c.json({ ok: true });
});

