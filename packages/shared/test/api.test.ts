import { describe, expect, it } from "vitest";
import {
  auditQuerySchema,
  convexUrls,
  defaultProxyBase,
  isHostnameWithinZone,
  parseDeploymentInput,
  parseIsoInput,
  resolveProxyBase,
  zonePatchRequestSchema,
} from "../src/index.js";

describe("isHostnameWithinZone / resolveProxyBase", () => {
  it("accepts the zone and its subdomains only", () => {
    expect(isHostnameWithinZone("rulebox.org", "rulebox.org")).toBe(true);
    expect(isHostnameWithinZone("a.b.rulebox.org", "rulebox.org")).toBe(true);
    expect(isHostnameWithinZone("notrulebox.org", "rulebox.org")).toBe(false);
    expect(isHostnameWithinZone("rulebox.org.evil.com", "rulebox.org")).toBe(false);
    expect(isHostnameWithinZone("org", "rulebox.org")).toBe(false);
  });

  it("defaults to proxy.<zone> (D2)", () => {
    expect(defaultProxyBase("rulebox.org")).toBe("proxy.rulebox.org");
  });

  it("maps the empty string to the bare zone and normalises case and spaces", () => {
    expect(resolveProxyBase("", "rulebox.org")).toEqual({ ok: true, proxyBase: "rulebox.org" });
    expect(resolveProxyBase(" Proxy.RuleBox.org ", "rulebox.org")).toEqual({ ok: true, proxyBase: "proxy.rulebox.org" });
    expect(resolveProxyBase("proxy.evil.com", "rulebox.org")).toEqual({ ok: false, reason: "outside_zone" });
    expect(resolveProxyBase("bad_name.rulebox.org", "rulebox.org")).toEqual({ ok: false, reason: "invalid_hostname" });
  });
});

describe("parseDeploymentInput / convexUrls (E5)", () => {
  it.each([
    ["gallant-civet-568", "gallant-civet-568"],
    [" Gallant-Civet-568 ", "gallant-civet-568"],
    ["https://gallant-civet-568.convex.cloud", "gallant-civet-568"],
    ["https://gallant-civet-568.convex.site/", "gallant-civet-568"],
  ])("accepts %j", (input, name) => {
    expect(parseDeploymentInput(input)).toBe(name);
  });

  it.each([
    "",
    "http://x.convex.cloud",
    "https://x.convex.cloud.evil.com",
    "https://evil.com/x.convex.cloud",
    "https://x.convex.cloud:444",
    "https://x.convex.cloud/version",
    "x.convex.cloud",
    "bad_name",
    "a/b",
  ])("rejects %j", (input) => {
    expect(parseDeploymentInput(input)).toBeNull();
  });

  it("builds both origins from a validated name and refuses anything else", () => {
    expect(convexUrls("x-1")).toEqual({ cloud: "https://x-1.convex.cloud", site: "https://x-1.convex.site" });
    expect(() => convexUrls("evil.com/")).toThrow();
  });
});

describe("zonePatchRequestSchema", () => {
  it("needs enabled or proxyBase, rejects unknown keys and bad hostnames", () => {
    expect(zonePatchRequestSchema.safeParse({}).success).toBe(false);
    expect(zonePatchRequestSchema.safeParse({ expectedUpdatedAt: null }).success).toBe(false);
    expect(zonePatchRequestSchema.safeParse({ enabled: true, other: 1 }).success).toBe(false);
    expect(zonePatchRequestSchema.safeParse({ proxyBase: "not a host" }).success).toBe(false);
    expect(zonePatchRequestSchema.safeParse({ proxyBase: "" }).success).toBe(true);
    expect(zonePatchRequestSchema.parse({ proxyBase: " A.org ", expectedUpdatedAt: null })).toEqual({ proxyBase: "a.org", expectedUpdatedAt: null });
  });
});

describe("parseIsoInput / auditQuerySchema", () => {
  it("parses dates and instants, rejects calendar-invalid and zone-less values", () => {
    expect(parseIsoInput("2026-11-27")).toEqual({ iso: "2026-11-27T00:00:00.000Z", dateOnly: true });
    expect(parseIsoInput("2026-11-27T10:00:00+05:00")).toEqual({ iso: "2026-11-27T05:00:00.000Z", dateOnly: false });
    expect(parseIsoInput("2026-02-30")).toBeNull();
    expect(parseIsoInput("2026-11-27T10:00:00")).toBeNull();
    expect(parseIsoInput("27/11/2026")).toBeNull();
  });

  it("applies defaults and normalises the range", () => {
    expect(auditQuerySchema.parse({})).toEqual({ limit: 50, cursor: null, action: null, fromIso: null, toBefore: null });
    expect(auditQuerySchema.parse({ limit: "200", cursor: "9", action: "zone.update", from: "2026-11-01", to: "2026-11-02" })).toEqual({
      limit: 200,
      cursor: 9,
      action: "zone.update",
      fromIso: "2026-11-01T00:00:00.000Z",
      toBefore: "2026-11-03T00:00:00.000Z",
    });
    expect(auditQuerySchema.safeParse({ limit: "201" }).success).toBe(false);
    expect(auditQuerySchema.safeParse({ from: "2026-11-02", to: "2026-11-01" }).success).toBe(false);
  });
});
