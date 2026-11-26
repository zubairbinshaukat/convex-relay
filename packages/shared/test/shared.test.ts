import { describe, expect, it } from "vitest";
import {
  buildHostnamePair,
  convexTargetSchema,
  hostnameSchema,
  isValidHostname,
  isValidLabel,
  loginRequestSchema,
  setupStartRequestSchema,
  subdomainSchema,
  usernameSchema,
} from "../src/index.js";

describe("isValidLabel", () => {
  it.each(["quiz", "a", "a-b", "9lives", "x".repeat(63)])("accepts %s", (v) => {
    expect(isValidLabel(v)).toBe(true);
  });
  it.each(["", "-a", "a-", "a_b", "A", "a.b", "a b", "x".repeat(64), "é"])("rejects %j", (v) => {
    expect(isValidLabel(v)).toBe(false);
  });
});

describe("isValidHostname / hostnameSchema", () => {
  it("accepts a normal hostname and rejects one-label names", () => {
    expect(isValidHostname("quiz.proxy.rulebox.org")).toBe(true);
    expect(isValidHostname("localhost")).toBe(false);
  });
  it("enforces 253 characters in total (E4)", () => {
    const label = "a".repeat(63);
    const ok = [label, label, label, "a".repeat(253 - 63 * 3 - 3)].join(".");
    expect(ok.length).toBe(253);
    expect(isValidHostname(ok)).toBe(true);
    expect(isValidHostname(`a${ok}`)).toBe(false);
    expect(hostnameSchema.safeParse(`a${ok}`).success).toBe(false);
  });
  it("rejects empty labels and trailing dots", () => {
    expect(isValidHostname("a..b")).toBe(false);
    expect(isValidHostname("a.b.")).toBe(false);
  });
  it("normalises case in the schema", () => {
    expect(hostnameSchema.parse("Quiz.Proxy.Example.org")).toBe("quiz.proxy.example.org");
  });
});

describe("subdomainSchema", () => {
  it("lower-cases and trims, then validates (E1)", () => {
    expect(subdomainSchema.parse("  Quiz ")).toBe("quiz");
    expect(subdomainSchema.safeParse("-quiz").success).toBe(false);
    expect(subdomainSchema.safeParse("a".repeat(64)).success).toBe(false);
  });
});

describe("buildHostnamePair", () => {
  it("builds the cloud and -site hostnames (PRD D1)", () => {
    expect(buildHostnamePair("quiz", "proxy.rulebox.org")).toEqual({
      ok: true,
      cloud: "quiz.proxy.rulebox.org",
      site: "quiz-site.proxy.rulebox.org",
    });
  });
  it("rejects a name whose -site label would exceed 63 characters", () => {
    expect(buildHostnamePair("a".repeat(58), "proxy.rulebox.org").ok).toBe(true);
    expect(buildHostnamePair("a".repeat(59), "proxy.rulebox.org")).toEqual({
      ok: false,
      reason: "invalid_label",
    });
  });
  it("rejects invalid labels and bases", () => {
    expect(buildHostnamePair("Bad_Name", "proxy.rulebox.org")).toEqual({ ok: false, reason: "invalid_label" });
    expect(buildHostnamePair("quiz", "nodots")).toEqual({ ok: false, reason: "invalid_base" });
  });
  it("rejects a pair whose site hostname exceeds 253 characters", () => {
    const label = "a".repeat(63);
    const base = [label, label, label, "a".repeat(58)].join(".");
    expect(base.length).toBe(250);
    expect(buildHostnamePair("quiz", base)).toEqual({ ok: false, reason: "too_long" });
  });
});

describe("convexTargetSchema (reuses the relay-core allow-list)", () => {
  it("accepts convex.cloud and convex.site origins", () => {
    expect(convexTargetSchema.parse("https://gallant-civet-568.convex.cloud")).toBe(
      "https://gallant-civet-568.convex.cloud",
    );
    expect(convexTargetSchema.parse("https://x1.convex.site")).toBe("https://x1.convex.site");
  });
  it.each([
    "http://x.convex.cloud",
    "https://evil.example.com",
    "https://x.convex.cloud.evil.com",
    "https://user@x.convex.cloud",
    "https://x.convex.cloud/path",
    "not a url",
  ])("rejects %s (E5)", (v) => {
    expect(convexTargetSchema.safeParse(v).success).toBe(false);
  });
});

describe("auth schemas", () => {
  it("normalises usernames and enforces the shape", () => {
    expect(usernameSchema.parse(" Zubair ")).toBe("zubair");
    expect(usernameSchema.safeParse("ab").success).toBe(false);
    expect(usernameSchema.safeParse("has space").success).toBe(false);
  });
  it("requires a password of at least 12 characters", () => {
    const base = { setupToken: "t", username: "owner" };
    expect(setupStartRequestSchema.safeParse({ ...base, password: "a".repeat(11) }).success).toBe(false);
    expect(setupStartRequestSchema.safeParse({ ...base, password: "a".repeat(12) }).success).toBe(true);
  });
  it("login needs exactly one of code / recoveryCode and rejects unknown keys", () => {
    const base = { username: "u", password: "p" };
    expect(loginRequestSchema.safeParse({ ...base, code: "123456" }).success).toBe(true);
    expect(loginRequestSchema.safeParse({ ...base, recoveryCode: "AAAA" }).success).toBe(true);
    expect(loginRequestSchema.safeParse(base).success).toBe(false);
    expect(loginRequestSchema.safeParse({ ...base, code: "1", recoveryCode: "A" }).success).toBe(false);
    expect(loginRequestSchema.safeParse({ ...base, code: "1", extra: 1 }).success).toBe(false);
  });
});


