import { z } from "zod";

/** Error body returned by every failing `/api` call (PRD 4.2). */
export const apiErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    hint: z.string(),
    /** Optional machine-readable extras, e.g. `{ existingRouteId }` for `hostname_taken`. */
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>;

export const AUTH_MODE = "password_totp" as const;
export type AuthMode = typeof AUTH_MODE;

export const MIN_PASSWORD_LENGTH = 12;

/** Stored lower-case: 3-64 chars of `a-z 0-9 . _ -`, starting with a letter or digit. */
export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]{2,63}$/, {
    message: "Username must be 3-64 characters: letters, digits, '.', '_' or '-'.",
  });

export const passwordSchema = z
  .string()
  .min(MIN_PASSWORD_LENGTH, { message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` })
  .max(1024, { message: "Password is too long." });

export const setupStartRequestSchema = z.strictObject({
  setupToken: z.string().min(1).max(512),
  username: usernameSchema,
  password: passwordSchema,
});

export const setupFinishRequestSchema = z.strictObject({
  setupToken: z.string().min(1).max(512),
  ticket: z.string().min(1).max(4096),
  code: z.string().regex(/^\d{6}$/, { message: "Enter the 6-digit code." }),
});

/**
 * Login. Field values are deliberately loose: a malformed username or code is a normal
 * (generic) login failure, not a distinct validation error. Exactly one of `code` /
 * `recoveryCode` must be present.
 */
export const loginRequestSchema = z
  .strictObject({
    username: z.string().max(256),
    password: z.string().max(1024),
    code: z.string().max(32).optional(),
    recoveryCode: z.string().max(64).optional(),
  })
  .refine((v) => (v.code === undefined) !== (v.recoveryCode === undefined), {
    message: "Send exactly one of `code` or `recoveryCode`.",
  });

export type SetupStartRequest = z.infer<typeof setupStartRequestSchema>;
export type SetupFinishRequest = z.infer<typeof setupFinishRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export interface AuthStatusResponse {
  setupRequired: boolean;
  authMode: AuthMode;
}

export interface SetupStartResponse {
  /** Opaque, short-lived; send it back unchanged to `/setup/finish`. */
  ticket: string;
  /** Base32 TOTP secret, for manual entry. */
  totpSecret: string;
  /** `otpauth://` URI to render as a QR code. */
  otpauthUri: string;
  expiresInSeconds: number;
}

export interface SetupFinishResponse {
  /** Shown exactly once. */
  recoveryCodes: string[];
}

export interface LoginResponse {
  username: string;
  sessionExpiresAt: string;
  /** Only when a recovery code was used: how many are left. `null` for a normal authenticator code. */
  recoveryCodesRemaining: number | null;
}

/** `POST /api/auth/logout` and `/logout-all`. */
export interface OkResponse {
  ok: true;
}

export interface MeResponse {
  username: string;
  sessionExpiresAt: string;
}
