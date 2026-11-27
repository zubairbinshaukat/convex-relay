import { describe, expect, it } from "vitest";
import {
  defaultExternalProxyBase,
  externalDomainCreateRequestSchema,
  hostZoneSetupQuerySchema,
  looksLikeIpAddress,
  resolveExternalDomain,
} from "../src/index.js";

const Z = "1".repeat(32);

describe("external domain names (Mode B)", () => {
  it("defaults the proxy base to proxy.<name>, or the name itself when it already starts with proxy.", () => {
    expect(defaultExternalProxyBase("example.org")).toBe("proxy.example.org");
    expect(defaultExternalProxyBase("proxy.example.org")).toBe("proxy.example.org");
    expect(defaultExternalProxyBase("proxyserver.example.org")).toBe("proxy.proxyserver.example.org");
  });

  it("recognises IPv4 addresses", () => {
    expect(looksLikeIpAddress("203.0.113.7")).toBe(true);
    expect(looksLikeIpAddress("example.org")).toBe(false);
    expect(looksLikeIpAddress("1.2.3.example")).toBe(false);
  });

  it("accepts a domain, lower-cases and trims it, and builds the default base", () => {
    expect(resolveExternalDomain({ name: "  Customer-Example.DEV ", hostZoneName: "rulebox.org" })).toEqual({ ok: true, name: "customer-example.dev", proxyBase: "proxy.customer-example.dev" });
  });

  it("accepts the domain itself or a name inside it as the base (apps are subdomains of it either way)", () => {
    expect(resolveExternalDomain({ name: "a.dev", proxyBase: "a.dev", hostZoneName: "h.org" })).toMatchObject({ ok: true, proxyBase: "a.dev" });
    expect(resolveExternalDomain({ name: "a.dev", proxyBase: "apps.relay.a.dev", hostZoneName: "h.org" })).toMatchObject({ ok: true, proxyBase: "apps.relay.a.dev" });
    expect(resolveExternalDomain({ name: "a.dev", proxyBase: "  ", hostZoneName: "h.org" })).toMatchObject({ proxyBase: "proxy.a.dev" });
  });

  it.each([
    [{ name: "com" }, "invalid_domain"], // a single label: no domain, and a CNAME cannot live at an apex
    [{ name: "" }, "invalid_domain"],
    [{ name: "203.0.113.7" }, "invalid_domain"],
    [{ name: "a b.dev" }, "invalid_domain"],
    [{ name: "-a.dev" }, "invalid_domain"],
    [{ name: "a.dev", proxyBase: "b.dev" }, "outside_domain"],
    [{ name: "a.dev", proxyBase: "xa.dev" }, "outside_domain"],
    [{ name: "a.dev", proxyBase: "bad_label.a.dev" }, "invalid_proxy_base"],
    [{ name: "www.h.org" }, "inside_host_zone"],
    [{ name: "h.org" }, "inside_host_zone"],
    [{ name: "a.dev", proxyBase: "a.dev" , hostZoneName: "a.dev" }, "inside_host_zone"],
  ])("rejects %j as %s", (input, reason) => {
    expect(resolveExternalDomain({ hostZoneName: "h.org", ...input })).toEqual({ ok: false, reason });
  });
});

describe("external domain request schemas", () => {
  it("normalises name and proxy base", () => {
    expect(externalDomainCreateRequestSchema.parse({ name: " A.DEV ", hostZoneId: Z, proxyBase: " Proxy.A.dev " })).toEqual({ name: "a.dev", hostZoneId: Z, proxyBase: "proxy.a.dev" });
  });

  it("is strict and needs a real zone id", () => {
    expect(externalDomainCreateRequestSchema.safeParse({ name: "a.dev", hostZoneId: Z, extra: 1 }).success).toBe(false);
    expect(externalDomainCreateRequestSchema.safeParse({ name: "a.dev", hostZoneId: "nope" }).success).toBe(false);
    expect(externalDomainCreateRequestSchema.safeParse({ name: "a.dev" }).success).toBe(false);
    expect(externalDomainCreateRequestSchema.safeParse({ name: "x".repeat(254), hostZoneId: Z }).success).toBe(false);
  });

  it("the setup query needs both a zone id and a valid proxy base", () => {
    expect(hostZoneSetupQuerySchema.parse({ hostZoneId: Z, proxyBase: "Proxy.A.dev" })).toEqual({ hostZoneId: Z, proxyBase: "proxy.a.dev" });
    expect(hostZoneSetupQuerySchema.safeParse({ hostZoneId: Z }).success).toBe(false);
    expect(hostZoneSetupQuerySchema.safeParse({ hostZoneId: Z, proxyBase: "bad_name" }).success).toBe(false);
  });
});
