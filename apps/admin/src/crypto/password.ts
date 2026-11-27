import { fromBase64, randomBytes, toBase64, utf8 } from "./bytes.js";

/**
 * PBKDF2-SHA256 work factor for NEW hashes.
 *
 * 100 000 is the MAXIMUM the Cloudflare Workers runtime accepts for PBKDF2: a higher count makes
 * `deriveBits` throw `NotSupportedError` in production (the PRD's 210 000 fails on the real platform,
 * even though the local test runtime accepts it). The password is only the first factor; the TOTP
 * code and the login rate limits (PRD 6.1) carry the rest of the protection.
 *
 * The iteration count is stored inside every hash string, and verification always uses the
 * stored count, so this constant can be changed later: `needsRehash` flags old hashes and
 * login upgrades them.
 */
export const PBKDF2_ITERATIONS = 100_000;

const SCHEME = "pbkdf2-sha256";
const HASH_BYTES = 32;
const SALT_BYTES = 16;
const PARSE = /^pbkdf2-sha256\$(\d{1,8})\$([A-Za-z0-9+/]+={0,2})$/;

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, HASH_BYTES * 8);
  return new Uint8Array(bits);
}

export interface PasswordRecord {
  /** `pbkdf2-sha256$<iterations>$<base64 hash>`; stored in `admin.password_hash`. */
  hash: string;
  /** base64 per-user salt; stored in `admin.password_salt`. */
  salt: string;
}

export async function hashPassword(password: string): Promise<PasswordRecord> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, PBKDF2_ITERATIONS);
  return { hash: `${SCHEME}$${PBKDF2_ITERATIONS}$${toBase64(hash)}`, salt: toBase64(salt) };
}

// Used when the user does not exist so that an unknown username costs the same PBKDF2 work.
const DUMMY_SALT = new Uint8Array(SALT_BYTES).fill(7);

/**
 * Verify a password. `record === null` (unknown user) still performs a full PBKDF2 at the
 * current work factor and then returns false, so response time does not reveal whether the
 * username exists.
 */
export async function verifyPassword(password: string, record: PasswordRecord | null): Promise<boolean> {
  const parsed = record ? PARSE.exec(record.hash) : null;
  if (!record || !parsed) {
    await derive(password, DUMMY_SALT, PBKDF2_ITERATIONS);
    return false;
  }
  const expected = fromBase64(parsed[2]!);
  const actual = await derive(password, fromBase64(record.salt), Number(parsed[1]));
  return expected.length === actual.length && crypto.subtle.timingSafeEqual(expected, actual);
}

/** True when the stored hash was made with fewer iterations than the current constant. */
export function needsRehash(hash: string): boolean {
  const parsed = PARSE.exec(hash);
  return !parsed || Number(parsed[1]) < PBKDF2_ITERATIONS;
}
