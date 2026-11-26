import { describe, expect, it } from "vitest";
import {
  buildEnvLines,
  deploymentCreateRequestSchema,
  routeIdSchema,
  routeListQuerySchema,
  routePatchRequestSchema,
} from "../src/index.js";

describe("deploymentCreateRequestSchema", () => {
  const base = { domainId: "d1", name: "quiz", target: "gallant-civet-568" };

  it("applies defaults: includeSite true, saveAnyway false, no label", () => {
    const parsed = deploymentCreateRequestSchema.parse(base);
    expect(parsed).toEqual({ ...base, includeSite: true, saveAnyway: false });
  });

  it("lower-cases and trims the name, trims the label and turns an empty label into null", () => {
    expect(deploymentCreateRequestSchema.parse({ ...base, name: "  QuIz ", projectLabel: "  My app " })).toMatchObject({ name: "quiz", projectLabel: "My app" });
    expect(deploymentCreateRequestSchema.parse({ ...base, projectLabel: "   " }).projectLabel).toBeNull();
  });

  it.each([
    [{ extra: true }],
    [{ includeSite: "true" }],
    [{ saveAnyway: "yes" }],
    [{ projectLabel: "x".repeat(65) }],
    [{ projectLabel: "tab\there" }],
    [{ domainId: "" }],
    [{ target: "x".repeat(513) }],
    [{ name: "x".repeat(254) }],
  ])("rejects %j", (extra) => {
    expect(deploymentCreateRequestSchema.safeParse({ ...base, ...extra }).success).toBe(false);
  });
});

describe("routePatchRequestSchema", () => {
  it("needs expectedUpdatedAt and at least one change", () => {
    expect(routePatchRequestSchema.safeParse({ enabled: false }).success).toBe(false);
    expect(routePatchRequestSchema.safeParse({ expectedUpdatedAt: "t" }).success).toBe(false);
    expect(routePatchRequestSchema.safeParse({ enabled: false, expectedUpdatedAt: "t" }).success).toBe(true);
    expect(routePatchRequestSchema.safeParse({ projectLabel: null, expectedUpdatedAt: "t" }).success).toBe(true);
    expect(routePatchRequestSchema.safeParse({ target: "x", expectedUpdatedAt: "t" }).success).toBe(true);
  });

  it("rejects unknown fields such as hostname", () => {
    expect(routePatchRequestSchema.safeParse({ hostname: "a.b.c", enabled: true, expectedUpdatedAt: "t" }).success).toBe(false);
  });

  it("distinguishes 'leave the label' (absent) from 'clear it' (null or empty)", () => {
    expect(routePatchRequestSchema.parse({ enabled: true, expectedUpdatedAt: "t" }).projectLabel).toBeUndefined();
    expect(routePatchRequestSchema.parse({ projectLabel: null, expectedUpdatedAt: "t" }).projectLabel).toBeNull();
    expect(routePatchRequestSchema.parse({ projectLabel: " ", expectedUpdatedAt: "t" }).projectLabel).toBeNull();
  });
});

describe("routeListQuerySchema", () => {
  it("normalises to nulls and lower-cases the search text", () => {
    expect(routeListQuerySchema.parse({})).toEqual({ domainId: null, status: null, q: null });
    expect(routeListQuerySchema.parse({ q: " Quiz ", status: "active", domainId: "d1" })).toEqual({ domainId: "d1", status: "active", q: "quiz" });
    expect(routeListQuerySchema.parse({ q: "" }).q).toBeNull();
  });

  it("rejects an unknown status or key", () => {
    expect(routeListQuerySchema.safeParse({ status: "weird" }).success).toBe(false);
    expect(routeListQuerySchema.safeParse({ kind: "cloud" }).success).toBe(false);
  });
});

describe("routeIdSchema", () => {
  it("accepts uuids and short ids, rejects anything with other characters", () => {
    expect(routeIdSchema.safeParse("0f8fad5b-d9cb-469f-a165-70867728950e").success).toBe(true);
    expect(routeIdSchema.safeParse("r1").success).toBe(true);
    for (const bad of ["", "a b", "a/b", "../x", "x".repeat(65), "a.b"]) expect(routeIdSchema.safeParse(bad).success, bad).toBe(false);
  });
});

describe("buildEnvLines (PRD F3)", () => {
  it("builds Vite, Next.js and generic blocks for a pair", () => {
    expect(buildEnvLines("quiz.proxy.rulebox.org", "quiz-site.proxy.rulebox.org")).toEqual({
      vite: "VITE_CONVEX_URL=https://quiz.proxy.rulebox.org\nCONVEX_SITE_URL=https://quiz-site.proxy.rulebox.org",
      next: "NEXT_PUBLIC_CONVEX_URL=https://quiz.proxy.rulebox.org\nCONVEX_SITE_URL=https://quiz-site.proxy.rulebox.org",
      generic: "CONVEX_URL=https://quiz.proxy.rulebox.org\nCONVEX_SITE_URL=https://quiz-site.proxy.rulebox.org",
    });
  });

  it("leaves out the line of a route that does not exist", () => {
    expect(buildEnvLines("a.b.org", null).vite).toBe("VITE_CONVEX_URL=https://a.b.org");
    expect(buildEnvLines(null, "a-site.b.org").next).toBe("CONVEX_SITE_URL=https://a-site.b.org");
  });
});
