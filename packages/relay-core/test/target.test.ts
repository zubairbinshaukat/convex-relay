import { describe, expect, it } from "vitest";
import { parseRouteValue, parseTarget } from "../src/index.js";

describe("parseTarget (allow-list, PRD S5)", () => {
  it.each([
    ["https://gallant-civet-568.convex.cloud", "https://gallant-civet-568.convex.cloud"],
    ["https://gallant-civet-568.convex.site", "https://gallant-civet-568.convex.site"],
    ["https://gallant-civet-568.convex.cloud/", "https://gallant-civet-568.convex.cloud"],
    ["HTTPS://Gallant-Civet-568.Convex.Cloud", "https://gallant-civet-568.convex.cloud"],
  ])("accepts %s", (input, origin) => {
    expect(parseTarget(input)).toEqual({ origin });
  });

  it.each([
    "http://x.convex.cloud",
    "https://example.com",
    "https://convex.cloud",
    "https://a.b.convex.cloud",
    "https://x.convex.cloud.evil.com",
    "https://evil.com/x.convex.cloud",
    "https://x.convex.cloud@evil.com",
    "https://x.convex.cloud\\@evil.com",
    "https://user:pw@x.convex.cloud",
    "https://x.convex.cloud:8443",
    "https://x.convex.cloud/path",
    "https://x.convex.cloud/?q=1",
    "https://x.convex.cloud/#h",
    "https://-x.convex.cloud",
    "https://x.convex.dev",
    "https://xconvex.cloud",
    "https://x.convex.cloud.",
    "ftp://x.convex.cloud",
    "not a url",
    "",
    42,
    null,
    undefined,
  ])("rejects %j", (input) => {
    expect(parseTarget(input)).toBeNull();
  });
});

describe("parseRouteValue", () => {
  it("parses the KV value from PRD 4.3", () => {
    const raw = JSON.stringify({ target: "https://x.convex.cloud", v: 1 });
    expect(parseRouteValue(raw)).toEqual({ origin: "https://x.convex.cloud" });
    expect(parseRouteValue({ target: "https://x.convex.site", v: 1 })).toEqual({
      origin: "https://x.convex.site",
    });
  });

  it.each([
    "{not json",
    "null",
    "[]",
    JSON.stringify({ target: "https://x.convex.cloud" }),
    JSON.stringify({ target: "https://x.convex.cloud", v: 2 }),
    JSON.stringify({ target: "https://evil.example.com", v: 1 }),
    JSON.stringify({ v: 1 }),
  ])("rejects %s", (raw) => {
    expect(parseRouteValue(raw)).toBeNull();
  });
});
