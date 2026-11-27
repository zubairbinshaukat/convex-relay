import { describe, expect, it } from "vitest";
import { fromBase64Url, safeEqual, toBase64Url } from "../src/crypto/bytes.js";
import { PBKDF2_ITERATIONS, hashPassword, needsRehash, verifyPassword } from "../src/crypto/password.js";
import {
  RECOVERY_CODE_COUNT,
  generateRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from "../src/crypto/recovery.js";
import { decryptString, encryptString } from "../src/crypto/secrets.js";
import { base32Decode, base32Encode, hotp, otpauthUri, totp, verifyTotp } from "../src/crypto/totp.js";

const ascii = (s: string) => new TextEncoder().encode(s);
const RFC_SECRET = ascii("12345678901234567890");

describe("base32 (RFC 4648 section 10 vectors, unpadded)", () => {
  const vectors: Array<[string, string]> = [
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ];
  it.each(vectors)("encodes %j", (plain, encoded) => {
    expect(base32Encode(ascii(plain))).toBe(encoded);
  });
  it.each(vectors)("decodes %j", (plain, encoded) => {
    expect(new TextDecoder().decode(base32Decode(encoded)!)).toBe(plain);
  });
  it("decodes padded, lower-case and spaced input; rejects invalid characters", () => {
    expect(new TextDecoder().decode(base32Decode("mzxw 6ytb-oi======")!)).toBe("foobar");
    expect(base32Decode("MZXW1")).toBeNull();
  });
  it("round-trips random bytes", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });
});

describe("HOTP (RFC 4226 appendix D vectors)", () => {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  it.each(expected.map((code, counter) => [counter, code] as const))("counter %i", async (counter, code) => {
    expect(await hotp(RFC_SECRET, counter)).toBe(code);
  });
});

describe("TOTP (RFC 6238 appendix B vectors, SHA-1, 8 digits)", () => {
  it.each([
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ] as const)("T=%i", async (time, code) => {
    expect(await totp(RFC_SECRET, time, 8)).toBe(code);
  });
  it("uses 6 digits by default (last 6 of the 8-digit vector)", async () => {
    expect(await totp(RFC_SECRET, 59)).toBe("287082");
  });
});

describe("verifyTotp window and replay protection", () => {
  const T = 1_700_000_010; // a moment inside step floor(T/30)
  const step = Math.floor(T / 30);
  const code = (s: number) => hotp(RFC_SECRET, s);
  const check = (c: string, last: number | null = null) => verifyTotp(RFC_SECRET, c, T * 1000, last);

  it("accepts the current step and returns it", async () => {
    expect(await check(await code(step))).toBe(step);
  });
  it("accepts one step either side (+/-1)", async () => {
    expect(await check(await code(step - 1))).toBe(step - 1);
    expect(await check(await code(step + 1))).toBe(step + 1);
  });
  it("rejects two steps either side", async () => {
    expect(await check(await code(step - 2))).toBeNull();
    expect(await check(await code(step + 2))).toBeNull();
  });
  it("rejects a step that is not newer than the last accepted one (replay)", async () => {
    const c = await code(step);
    expect(await check(c, step)).toBeNull();
    expect(await check(await code(step - 1), step)).toBeNull();
    expect(await check(await code(step + 1), step)).toBe(step + 1);
  });
  it("rejects malformed codes", async () => {
    for (const bad of ["", "12345", "1234567", "abcdef", "12 456", await code(step) + "0"]) {
      expect(await check(bad)).toBeNull();
    }
  });
});

describe("otpauth URI", () => {
  it("encodes issuer and account and fixes algorithm, digits, period", () => {
    expect(otpauthUri({ secretBase32: "ABC234", username: "o wner", issuer: "Convex Relay" })).toBe(
      "otpauth://totp/Convex%20Relay:o%20wner?secret=ABC234&issuer=Convex%20Relay&algorithm=SHA1&digits=6&period=30",
    );
  });
});

describe("password hashing (PBKDF2-SHA256)", () => {
  it("uses 100 000 iterations, the most the production Workers runtime accepts", async () => {
    // Production workerd throws NotSupportedError above 100 000 (found on the first real deploy); the local
    // test runtime does not enforce it, so this guard is the only thing that stops the constant creeping up.
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(100_000);
    expect(PBKDF2_ITERATIONS).toBe(100_000);
    const record = await hashPassword("pw-for-iteration-check");
    expect(record.hash.startsWith("pbkdf2-sha256$100000$")).toBe(true);
    expect(await verifyPassword("pw-for-iteration-check", record)).toBe(true);
  });
  it("uses a per-user random salt", async () => {
    const [a, b] = await Promise.all([hashPassword("same password"), hashPassword("same password")]);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
  });
  it("rejects a wrong password, a wrong salt, and a missing record", async () => {
    const record = await hashPassword("right password");
    expect(await verifyPassword("wrong password", record)).toBe(false);
    expect(await verifyPassword("right password", { ...record, salt: (await hashPassword("x")).salt })).toBe(false);
    expect(await verifyPassword("right password", null)).toBe(false);
    expect(await verifyPassword("right password", { hash: "garbage", salt: record.salt })).toBe(false);
  });
  it("verifies with the stored iteration count and flags older hashes for rehash", async () => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey("raw", ascii("old password"), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256),
    );
    const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const old = { hash: `pbkdf2-sha256$1000$${b64(bits)}`, salt: b64(salt) };
    expect(await verifyPassword("old password", old)).toBe(true);
    expect(needsRehash(old.hash)).toBe(true);
    expect(needsRehash((await hashPassword("new")).hash)).toBe(false);
  });
});

describe("AES-GCM secrets (key from SESSION_SECRET via HKDF)", () => {
  const SECRET = "a-session-secret-that-is-long-enough-0123";
  it("round-trips and never stores plaintext", async () => {
    const enc = await encryptString(SECRET, "totp-secret", "JBSWY3DPEHPK3PXP");
    expect(enc.startsWith("v1.")).toBe(true);
    expect(enc).not.toContain("JBSWY3DPEHPK3PXP");
    expect(await decryptString(SECRET, "totp-secret", enc)).toBe("JBSWY3DPEHPK3PXP");
  });
  it("uses a random IV per record", async () => {
    const [a, b] = await Promise.all([
      encryptString(SECRET, "totp-secret", "same"),
      encryptString(SECRET, "totp-secret", "same"),
    ]);
    expect(a).not.toBe(b);
    expect(a.split(".")[1]).not.toBe(b.split(".")[1]);
  });
  it("fails on a wrong secret, a different purpose, or tampering", async () => {
    const enc = await encryptString(SECRET, "totp-secret", "payload");
    expect(await decryptString(SECRET + "x", "totp-secret", enc)).toBeNull();
    expect(await decryptString(SECRET, "setup-ticket", enc)).toBeNull();
    const [v, iv, ct] = enc.split(".");
    const flipped = fromBase64Url(ct!);
    flipped[0] = flipped[0]! ^ 1;
    expect(await decryptString(SECRET, "totp-secret", `${v}.${iv}.${toBase64Url(flipped)}`)).toBeNull();
    expect(await decryptString(SECRET, "totp-secret", "nonsense")).toBeNull();
  });
});

describe("recovery codes and helpers", () => {
  it("generates 80-bit codes in XXXX-XXXX-XXXX-XXXX form", () => {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
  });
  it("normalises case, spaces and dashes; rejects junk", async () => {
    expect(normalizeRecoveryCode("abcd-efgh-2345-67ab")).toBe("ABCDEFGH234567AB");
    expect(normalizeRecoveryCode("ABCD EFGH 2345 67AB")).toBe("ABCDEFGH234567AB");
    expect(normalizeRecoveryCode("short")).toBeNull();
    expect(normalizeRecoveryCode("ABCDEFGH234567A1")).toBeNull();
    expect(await hashRecoveryCode("ABCDEFGH234567AB")).toMatch(/^[0-9a-f]{64}$/);
  });
  it("safeEqual compares strings of any length", async () => {
    expect(await safeEqual("abc", "abc")).toBe(true);
    expect(await safeEqual("abc", "abd")).toBe(false);
    expect(await safeEqual("abc", "abcd")).toBe(false);
    expect(await safeEqual("", "")).toBe(true);
  });
});
