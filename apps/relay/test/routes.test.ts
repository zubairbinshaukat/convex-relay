import { describe, expect, it } from "vitest";
import {
  KV_CACHE_TTL_S,
  MAX_CACHE_ENTRIES,
  NEGATIVE_TTL_MS,
  POSITIVE_TTL_MS,
  createLookup,
  type RouteKV,
} from "../src/routes.js";

function setup(store: Record<string, string> = {}) {
  const reads: { key: string; options: { type: "text"; cacheTtl: number } }[] = [];
  const kv: RouteKV = {
    async get(key, options) {
      reads.push({ key, options });
      return store[key] ?? null;
    },
  };
  let t = 1_000_000;
  const lookup = createLookup({ now: () => t });
  return { kv, store, reads, lookup, advance: (ms: number) => void (t += ms) };
}

const VALUE = JSON.stringify({ target: "https://gallant-civet-568.convex.cloud", v: 1 });

describe("lookup: positive caching (R1)", () => {
  it("reads KV with cacheTtl 60, then serves from memory for 30 s", async () => {
    const { kv, lookup, reads, advance } = setup({ "a.example.org": VALUE });

    expect(await lookup(kv, "a.example.org")).toEqual({ origin: "https://gallant-civet-568.convex.cloud" });
    expect(reads).toHaveLength(1);
    expect(reads[0]!.options.cacheTtl).toBe(KV_CACHE_TTL_S);
    expect(KV_CACHE_TTL_S).toBe(60);

    advance(POSITIVE_TTL_MS - 1);
    await lookup(kv, "a.example.org");
    expect(reads).toHaveLength(1);

    advance(1);
    await lookup(kv, "a.example.org");
    expect(reads).toHaveLength(2);
  });

  it("picks up a changed target after the TTL expires", async () => {
    const { kv, store, lookup, advance } = setup({ "a.example.org": VALUE });
    await lookup(kv, "a.example.org");
    store["a.example.org"] = JSON.stringify({ target: "https://other-name-1.convex.site", v: 1 });

    expect((await lookup(kv, "a.example.org"))!.origin).toBe("https://gallant-civet-568.convex.cloud");
    advance(POSITIVE_TTL_MS);
    expect((await lookup(kv, "a.example.org"))!.origin).toBe("https://other-name-1.convex.site");
  });
});

describe("lookup: negative caching (explicit, short)", () => {
  it("caches a miss for NEGATIVE_TTL_MS only", async () => {
    const { kv, store, lookup, reads, advance } = setup();
    expect(NEGATIVE_TTL_MS).toBeLessThan(POSITIVE_TTL_MS);

    expect(await lookup(kv, "new.example.org")).toBeNull();
    store["new.example.org"] = VALUE; // route created right after the miss
    advance(NEGATIVE_TTL_MS - 1);
    expect(await lookup(kv, "new.example.org")).toBeNull();
    expect(reads).toHaveLength(1);

    advance(1);
    expect(await lookup(kv, "new.example.org")).not.toBeNull();
    expect(reads).toHaveLength(2);
  });

  it.each([
    ["malformed JSON", "{oops"],
    ["wrong version", JSON.stringify({ target: "https://x.convex.cloud", v: 9 })],
    ["non-Convex target", JSON.stringify({ target: "https://example.com", v: 1 })],
  ])("treats %s as a miss", async (_name, raw) => {
    const { kv, lookup } = setup({ "bad.example.org": raw });
    expect(await lookup(kv, "bad.example.org")).toBeNull();
  });
});

describe("lookup: robustness", () => {
  it("does not cache KV errors", async () => {
    let fail = true;
    const kv: RouteKV = {
      async get() {
        if (fail) throw new Error("kv unavailable");
        return VALUE;
      },
    };
    const lookup = createLookup({ now: () => 0 });
    await expect(lookup(kv, "a.example.org")).rejects.toThrow("kv unavailable");
    fail = false;
    expect(await lookup(kv, "a.example.org")).not.toBeNull();
  });

  it("keeps hosts independent and bounds the cache size", async () => {
    const { kv, lookup, reads } = setup({ "a.example.org": VALUE });
    expect(await lookup(kv, "a.example.org")).not.toBeNull();
    expect(await lookup(kv, "b.example.org")).toBeNull();

    for (let i = 0; i < MAX_CACHE_ENTRIES + 5; i++) await lookup(kv, `junk${i}.example.org`);
    const before = reads.length;
    await lookup(kv, "a.example.org"); // evicted by the cap, so it hits KV again
    expect(reads.length).toBe(before + 1);
  });
});
