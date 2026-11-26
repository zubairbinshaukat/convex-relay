import { describe, expect, it } from "vitest";
import {
  EXPORT_VERSION,
  deploymentListQuerySchema,
  deploymentPatchQuerySchema,
  deploymentPatchRequestSchema,
  groupIdSchema,
  hostnameAddRequestSchema,
  hostnameRemoveRequestSchema,
  importDocumentSchema,
  importQuerySchema,
  primaryPatchRequestSchema,
} from "../src/index.js";

const host = { hostname: "a.proxy.rulebox.org", domain: "rulebox.org", kind: "cloud", target: "https://x-1.convex.cloud", enabled: true };
const doc = { version: 1, exportedAt: "2026-11-27T00:00:00.000Z", domains: [], deployments: [{ group: "g1", projectLabel: null, primary: null, hostnames: [host] }] };

describe("deployment group schemas", () => {
  it("groupIdSchema accepts generated ids and nothing with spaces or slashes", () => {
    expect(groupIdSchema.safeParse("0b8f2c1e-0000-4000-8000-000000000001").success).toBe(true);
    for (const bad of ["", "a b", "a/b", "x".repeat(65)]) expect(groupIdSchema.safeParse(bad).success, bad).toBe(false);
  });

  it("hostnameAddRequestSchema normalises the name and leaves includeSite optional", () => {
    expect(hostnameAddRequestSchema.parse({ domainId: "d", name: " Mirror " })).toEqual({ domainId: "d", name: "mirror" });
    expect(hostnameAddRequestSchema.safeParse({ domainId: "d", name: "x", extra: 1 }).success).toBe(false);
  });

  it("hostnameRemoveRequestSchema and primaryPatchRequestSchema lower-case hostnames and are strict", () => {
    expect(hostnameRemoveRequestSchema.parse({ newPrimary: " B.Proxy.Rulebox.org" })).toEqual({ newPrimary: "b.proxy.rulebox.org" });
    expect(hostnameRemoveRequestSchema.parse({})).toEqual({});
    expect(hostnameRemoveRequestSchema.safeParse({ newPrimary: "" }).success).toBe(false);
    expect(primaryPatchRequestSchema.safeParse({ hostname: "a.b.c" }).success).toBe(false);
    expect(primaryPatchRequestSchema.parse({ hostname: "A.b.c", expectedUpdatedAt: "t" })).toEqual({ hostname: "a.b.c", expectedUpdatedAt: "t" });
  });

  it("deploymentPatchRequestSchema needs a version and at least one change, and defaults saveAnyway", () => {
    expect(deploymentPatchRequestSchema.parse({ target: "x-1", expectedUpdatedAt: "t" })).toEqual({ target: "x-1", expectedUpdatedAt: "t", saveAnyway: false });
    expect(deploymentPatchRequestSchema.parse({ projectLabel: "", expectedUpdatedAt: "t" }).projectLabel).toBeNull();
    expect(deploymentPatchRequestSchema.safeParse({ expectedUpdatedAt: "t" }).success).toBe(false);
    expect(deploymentPatchRequestSchema.safeParse({ target: "x" }).success).toBe(false);
  });

  it("query schemas read the flags", () => {
    expect(deploymentPatchQuerySchema.parse({})).toEqual({ dryRun: false });
    expect(deploymentPatchQuerySchema.parse({ dryRun: "1" })).toEqual({ dryRun: true });
    expect(deploymentPatchQuerySchema.safeParse({ dryRun: "yes" }).success).toBe(false);
    expect(deploymentListQuerySchema.parse({})).toEqual({ ech: true });
    expect(deploymentListQuerySchema.parse({ ech: "0" })).toEqual({ ech: false });
    expect(importQuerySchema.parse({})).toEqual({ dryRun: false, cursor: 0 });
    expect(importQuerySchema.parse({ dryRun: "true", cursor: "12" })).toEqual({ dryRun: true, cursor: 12 });
    expect(importQuerySchema.safeParse({ cursor: "-1" }).success).toBe(false);
  });
});

describe("importDocumentSchema", () => {
  it("accepts a well-formed document and pins the version", () => {
    expect(EXPORT_VERSION).toBe(1);
    expect(importDocumentSchema.safeParse(doc).success).toBe(true);
    expect(importDocumentSchema.safeParse({ ...doc, version: 2 }).success).toBe(false);
    expect(importDocumentSchema.safeParse({ ...doc, extra: true }).success).toBe(false);
  });

  it("lower-cases hostnames, rejects ids it does not know, and limits the total number of hostnames to 200", () => {
    const parsed = importDocumentSchema.parse({ ...doc, deployments: [{ ...doc.deployments[0], hostnames: [{ ...host, hostname: "A.Proxy.Rulebox.org" }] }] });
    expect(parsed.deployments[0]!.hostnames[0]!.hostname).toBe("a.proxy.rulebox.org");
    expect(importDocumentSchema.safeParse({ ...doc, deployments: [{ ...doc.deployments[0], hostnames: [{ ...host, id: "x" }] }] }).success).toBe(false);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...host, hostname: `h${i}.proxy.rulebox.org` }));
    const split = (a: number, b: number) => ({ ...doc, deployments: [{ ...doc.deployments[0], group: "g1", hostnames: many(a) }, { ...doc.deployments[0], group: "g2", hostnames: many(b) }] });
    expect(importDocumentSchema.safeParse(split(100, 100)).success).toBe(true);
    expect(importDocumentSchema.safeParse(split(100, 101)).success).toBe(false);
  });
});
