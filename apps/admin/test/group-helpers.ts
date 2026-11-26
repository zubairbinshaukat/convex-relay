import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { fakeCloudflare } from "./cf-fake.js";
import { kvEntries } from "./faults.js";
import { call, json, rows } from "./helpers.js";
import { DOMAIN, Z1, Z2, createPair, insertDomain, newFake, type CreatedPair } from "./seed.js";

export const OTHER = "dom-2";
export const DOMAINS_PATH = "/accounts/acct-test/workers/domains";

export type Fake = ReturnType<typeof fakeCloudflare>;
export type CallOptions = NonNullable<Parameters<typeof call>[1]>;

export interface ErrorBody {
  error: { code: string; message: string; hint: string; details?: Record<string, unknown> };
}
export const errorOf = async (res: Response) => (await json<ErrorBody>(res)).error;

/** rulebox.org (zone 1, ECH off) and other.dev (zone 2, ECH on), both enabled with the default `proxy.` base. */
export async function seedDomains(): Promise<void> {
  await insertDomain(DOMAIN, "rulebox.org", Z1);
  await insertDomain(OTHER, "other.dev", Z2);
}

export const newFakeTwoZones = (extra: Parameters<typeof newFake>[0] = {}) =>
  newFake({ zones: [{ id: Z1, name: "rulebox.org" }, { id: Z2, name: "other.dev" }], ech: { [Z1]: "off", [Z2]: "on" }, ...extra });

/** `POST /api/deployments/:group/hostnames`. */
export const addAlias = (cookie: string, cf: Fake, group: string, body: Record<string, unknown> = {}, extra: CallOptions = {}) =>
  call(`/api/deployments/${group}/hostnames`, { body: { domainId: DOMAIN, name: "alias", ...body }, cookie, deps: cf.deps(), ...extra });

/** Create `quiz` + `quiz-site` on rulebox.org through the real endpoint (primary quiz.proxy.rulebox.org). */
export const createDeployment = (cookie: string, cf: Fake, options: Parameters<typeof createPair>[2] = {}): Promise<CreatedPair> => createPair(cookie, cf, options);

export const primariesOf = async (group: string): Promise<string[]> =>
  (await rows<{ hostname: string }>("SELECT hostname FROM routes WHERE deployment_group = ?1 AND is_primary = 1 ORDER BY hostname", group)).map((r) => r.hostname);

/** The invariants of PRD 4.5.1: exactly one primary while a cloud route exists, and it is a cloud route that exists. */
export async function expectPrimaryInvariant(group: string): Promise<string | null> {
  const clouds = await rows<{ hostname: string }>("SELECT hostname FROM routes WHERE deployment_group = ?1 AND kind = 'cloud'", group);
  const primaries = await primariesOf(group);
  expect(primaries.length, `primaries of ${group}`).toBe(clouds.length === 0 ? 0 : 1);
  if (primaries[0] !== undefined) expect(clouds.map((c) => c.hostname)).toContain(primaries[0]);
  return primaries[0] ?? null;
}

export const routeCount = async (group: string): Promise<number> => (await rows("SELECT id FROM routes WHERE deployment_group = ?1", group)).length;

/** The pair `createPair` made is still complete: D1 rows, KV keys and Custom Domains. */
export async function expectPairIntact(cf: Fake, pair: CreatedPair): Promise<void> {
  expect((await rows<{ hostname: string }>("SELECT hostname FROM routes WHERE deployment_group = ?1 ORDER BY kind", pair.group)).map((r) => r.hostname)).toEqual([pair.cloud.hostname, pair.site.hostname]);
  expect(Object.keys(await kvEntries()).sort()).toEqual([pair.cloud.hostname, pair.site.hostname].sort());
  expect(cf.workersDomains().map((d) => d.hostname).sort()).toEqual([pair.cloud.hostname, pair.site.hostname].sort());
  expect(await primariesOf(pair.group)).toEqual([pair.cloud.hostname]);
}

/** Add `name` (cloud + site) on `domainId` through the API and return the new routes. */
export async function addAliasOk(cookie: string, cf: Fake, group: string, body: Record<string, unknown>): Promise<{ cloud: string; site: string | null; ids: string[] }> {
  const res = await addAlias(cookie, cf, group, body);
  if (res.status !== 201) throw new Error(`addAlias failed: ${res.status} ${await res.text()}`);
  const out = await json<{ routes: Array<{ id: string; hostname: string; kind: string }> }>(res);
  return {
    cloud: out.routes.find((r) => r.kind === "cloud")!.hostname,
    site: out.routes.find((r) => r.kind === "site")?.hostname ?? null,
    ids: out.routes.map((r) => r.id),
  };
}

export { env };
