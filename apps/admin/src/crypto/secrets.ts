import { fromBase64Url, randomBytes, toBase64Url, utf8 } from "./bytes.js";

/**
 * Authenticated encryption of small strings with a key derived from SESSION_SECRET.
 *
 * HKDF-SHA256 turns the secret into a separate AES-256-GCM key per `purpose`, so a ciphertext
 * made for one purpose (TOTP secret) cannot be decrypted as another (setup ticket). Every call
 * uses a fresh random 96-bit IV. Format: `v1.<iv>.<ciphertext+tag>` (base64url).
 */
export type KeyPurpose = "totp-secret" | "setup-ticket" | "client-ip-secret";

async function deriveKey(secret: string, purpose: KeyPurpose): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", utf8(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8("convex-relay/v1"), info: utf8(purpose) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptString(secret: string, purpose: KeyPurpose, plaintext: string): Promise<string> {
  const iv = randomBytes(12);
  const key = await deriveKey(secret, purpose);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, utf8(plaintext)));
  return `v1.${toBase64Url(iv)}.${toBase64Url(ciphertext)}`;
}

/** Returns null if the value is malformed, was tampered with, or the secret/purpose is wrong. */
export async function decryptString(secret: string, purpose: KeyPurpose, value: string): Promise<string | null> {
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  try {
    const key = await deriveKey(secret, purpose);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(parts[1]!) },
      key,
      fromBase64Url(parts[2]!),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
