import { base32Encode } from "./totp.js";
import { randomBytes, sha256Hex, toBase64Url } from "./bytes.js";

export const RECOVERY_CODE_COUNT = 10;

/** 80 random bits as `XXXX-XXXX-XXXX-XXXX` (base32). */
export function generateRecoveryCode(): string {
  return base32Encode(randomBytes(10)).match(/.{4}/g)!.join("-");
}

const VALID = /^[A-Z2-7]{16}$/;

/** Upper-case and strip separators; returns null if the result cannot be a recovery code. */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input.toUpperCase().replace(/[\s-]/g, "");
  return VALID.test(clean) ? clean : null;
}

/**
 * Recovery codes are 80 random bits, so a plain SHA-256 is enough (not brute-forceable offline)
 * and, unlike a keyed hash, they keep working if SESSION_SECRET is rotated.
 */
export function hashRecoveryCode(normalized: string): Promise<string> {
  return sha256Hex(`recovery-code:${normalized}`);
}

/** Opaque 256-bit session token for the cookie. */
export function generateSessionToken(): string {
  return toBase64Url(randomBytes(32));
}
