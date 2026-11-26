import { describe, expect, it } from "vitest";
import type { RouteView } from "../src/api/types";
import { envLines, groupHostnames, previewHostnames, relativeHost, worstStatus } from "../src/lib/hostnames";

const route = (over: Partial<RouteView>): RouteView => ({
  id: "r", domainId: "d", domainName: "example.com", deploymentGroup: "g", projectLabel: null,
  hostname: "shop.proxy.example.com", kind: "cloud", target: "https://a.convex.cloud", enabled: true, status: "active",
  statusDetail: null, lastCheckedAt: null, cfResourceType: "workers_domain", cfResourceId: null, isPrimary: false, lastSeenAt: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over,
});

describe("previewHostnames (E1, E4)", () => {
  it("builds both hostnames from the name and proxy base", () => {
    expect(previewHostnames("Shop", "proxy.example.com", true)).toEqual({ ok: true, cloud: "shop.proxy.example.com", site: "shop-site.proxy.example.com" });
  });
  it("omits the site hostname when the site route is off", () => {
    expect(previewHostnames("shop", "proxy.example.com", false)).toEqual({ ok: true, cloud: "shop.proxy.example.com", site: null });
  });
  it("reports an empty name", () => {
    expect(previewHostnames("  ", "proxy.example.com", true)).toEqual({ ok: false, problem: "empty" });
  });
  it.each(["-shop", "shop-", "sh op", "sh_op", "shop.app", "a".repeat(64)])("rejects the invalid label %j", (name) => {
    expect(previewHostnames(name, "proxy.example.com", false)).toEqual({ ok: false, problem: "invalid_label" });
  });
  it("rejects a name whose -site partner label would exceed 63 characters (same rule as the API)", () => {
    const name = "a".repeat(60);
    expect(previewHostnames(name, "proxy.example.com", true)).toEqual({ ok: false, problem: "invalid_label" });
    expect(previewHostnames("a".repeat(58), "proxy.example.com", true).ok).toBe(true);
  });
  it("rejects a hostname longer than 253 characters", () => {
    const base = `${"b".repeat(61)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}`; // 244 chars: valid, but the -site name no longer fits
    expect(previewHostnames("shop", base, true)).toEqual({ ok: false, problem: "too_long" });
  });
  it("needs a valid base", () => {
    expect(previewHostnames("shop", null, true)).toEqual({ ok: false, problem: "invalid_base" });
  });
});

describe("groupHostnames (aliases)", () => {
  const all = [
    route({ id: "1", hostname: "shop.proxy.example.com", isPrimary: true }),
    route({ id: "2", hostname: "shop-site.proxy.example.com", kind: "site" }),
    route({ id: "3", hostname: "shop.alias.example.dev", createdAt: "2026-02-01T00:00:00Z" }),
    route({ id: "4", hostname: "shop-site.alias.example.dev", kind: "site", createdAt: "2026-02-01T00:00:00Z" }),
  ];
  it("pairs cloud and site routes and puts the primary first", () => {
    const entries = groupHostnames([...all].reverse());
    expect(entries.map((e) => e.cloud.id)).toEqual(["1", "3"]);
    expect(entries[0]?.site?.id).toBe("2");
    expect(entries[0]?.isPrimary).toBe(true);
    expect(entries[1]?.isPrimary).toBe(false);
  });
  it("treats the oldest address as primary when the API marks none", () => {
    const entries = groupHostnames(all.map((r) => ({ ...r, isPrimary: false })));
    expect(entries[0]?.cloud.id).toBe("1");
    expect(entries[0]?.isPrimary).toBe(true);
  });
});

describe("env lines and helpers", () => {
  it("makes lines for Vite, Next.js and generic setups", () => {
    const l = envLines("shop.proxy.example.com", "shop-site.proxy.example.com");
    expect(l.vite).toBe("VITE_CONVEX_URL=https://shop.proxy.example.com\nCONVEX_SITE_URL=https://shop-site.proxy.example.com");
    expect(l.next.startsWith("NEXT_PUBLIC_CONVEX_URL=")).toBe(true);
    expect(l.other.startsWith("CONVEX_URL=")).toBe(true);
    expect(envLines("a.b.c", null).vite).toBe("VITE_CONVEX_URL=https://a.b.c");
  });
  it("strips the domain suffix for providers that want relative names", () => {
    expect(relativeHost("shop.proxy.example.com", "example.com")).toBe("shop.proxy");
    expect(relativeHost("_acme-challenge.shop.proxy.example.com.", "example.com")).toBe("_acme-challenge.shop.proxy");
    expect(relativeHost("example.com", "example.com")).toBe("@");
    expect(relativeHost("other.org", "example.com")).toBe("other.org");
  });
  it("picks the most urgent status", () => {
    expect(worstStatus(["active", "pending_cert"])).toBe("pending_cert");
    expect(worstStatus(["active", "error"])).toBe("error");
    expect(worstStatus(["active", "active"])).toBe("active");
  });
});


