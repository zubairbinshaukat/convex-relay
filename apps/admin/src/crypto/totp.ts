import { randomBytes, safeEqual } from "./bytes.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32, no padding. */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** RFC 4648 base32 decode. Case-insensitive; spaces, `-` and `=` are ignored. Returns null on bad input. */
export function base32Decode(text: string): Uint8Array | null {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    const value = ALPHABET.indexOf(ch);
    if (value < 0) return null;
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
      buffer &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(out);
}

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;

/** HOTP (RFC 4226) with HMAC-SHA1, dynamic truncation, via Web Crypto. */
export async function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): Promise<string> {
  const message = new Uint8Array(8);
  new DataView(message.buffer).setBigUint64(0, BigInt(counter));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** TOTP (RFC 6238, SHA-1) for a Unix time in seconds. */
export function totp(secret: Uint8Array, unixSeconds: number, digits = TOTP_DIGITS): Promise<string> {
  return hotp(secret, Math.floor(unixSeconds / TOTP_STEP_SECONDS), digits);
}

export function generateTotpSecret(): Uint8Array {
  return randomBytes(20);
}

/**
 * Check a 6-digit code against steps t-1, t, t+1 (30 s each, RFC 6238 section 5.2 allows
 * a small window for clock drift). Returns the matching time-step counter, or null.
 *
 * Replay protection: a step is only accepted if it is greater than `lastAcceptedStep`;
 * the caller persists the returned step atomically, so a code (or any older one inside
 * the window) cannot be used twice.
 *
 * All three candidates are always computed and compared in constant time.
 */
export async function verifyTotp(
  secret: Uint8Array,
  code: string,
  nowMs: number,
  lastAcceptedStep: number | null,
): Promise<number | null> {
  const current = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  // A malformed code is compared against a value no 6-digit code equals, so work stays equal.
  const candidate = /^\d{6}$/.test(code) ? code : "------";
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    const expected = await hotp(secret, step);
    const equal = await safeEqual(expected, candidate);
    if (equal && (lastAcceptedStep === null || step > lastAcceptedStep)) matched = step;
  }
  return matched;
}

export function otpauthUri(options: { secretBase32: string; username: string; issuer: string }): string {
  const issuer = encodeURIComponent(options.issuer);
  const label = `${issuer}:${encodeURIComponent(options.username)}`;
  return `otpauth://totp/${label}?secret=${options.secretBase32}&issuer=${issuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}
