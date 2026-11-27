import { env } from "cloudflare:workers";
import { call, json } from "./helpers.js";
import { fakeCloudflare } from "./cf-fake.js";
import { fetchFor } from "./faults.js";
import type { Deps } from "../src/index.js";

export const Z1 = "1".repeat(32);
export const Z2 = "2".repeat(32);
export const DOMAIN = "dom-1";

export async function insertDomain(
  id: string,
  name: string,
  zoneId: string | null,
  extra: { enabled?: number; proxyBase?: string; mode?: string; hostZoneId?: string | null } = {},
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO domains (id, name, mode, zone_id, host_zone_id, proxy_base, enabled, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?7, ?5, ?6, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  )
    .bind(id, name, extra.mode ?? "cloudflare", zoneId, extra.proxyBase ?? `proxy.${name}`, extra.enabled ?? 1, extra.hostZoneId ?? null)
    .run();
}

export interface SeedRoute {
  id: string;
  hostname: string;
  domainId?: string;
  group?: string;
  kind?: "cloud" | "site";
  target?: string;
  enabled?: number;
  status?: string;
  statusDetail?: string | null;
  cfResourceId?: string | null;
  label?: string | null;
  createdAt?: string;
  /** Default: a cloud route is the primary of its group unless the group already has one. */
  primary?: boolean;
  /** `custom_hostname` for a Mode B route. Default `workers_domain`. */
  cfType?: "workers_domain" | "custom_hostname";
}

/** Insert a route row directly (no Cloudflare, no KV). */
export async function insertRoute(r: SeedRoute): Promise<void> {
  const at = r.createdAt ?? "2026-01-02T00:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO routes (id, domain_id, deployment_group, project_label, hostname, kind, target_url, enabled, cf_resource_type, cf_resource_id, status, status_detail, last_checked_at, is_primary, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?14, ?9, ?10, ?11, NULL,
       CASE WHEN ?13 IS NOT NULL THEN ?13 WHEN ?6 = 'cloud' AND NOT EXISTS (SELECT 1 FROM routes WHERE deployment_group = ?3 AND is_primary = 1) THEN 1 ELSE 0 END, ?12, ?12)`,
  )
    .bind(
      r.id,
      r.domainId ?? DOMAIN,
      r.group ?? `g-${r.id}`,
      r.label ?? null,
      r.hostname,
      r.kind ?? "cloud",
      r.target ?? "https://gallant-civet-568.convex.cloud",
      r.enabled ?? 1,
      r.cfResourceId ?? null,
      r.status ?? "pending_cert",
      r.statusDetail ?? null,
      at,
      r.primary === undefined ? null : r.primary ? 1 : 0,
      r.cfType ?? "workers_domain",
    )
    .run();
}

/** Answers `GET /version` for every listed deployment name, on both origins. */
export function convexUp(...names: string[]) {
  const answers: Record<string, Response> = {};
  for (const name of names) {
    for (const tld of ["cloud", "site"]) answers[`https://${name}.convex.${tld}/version`] = new Response("1.0.0", { status: 200 });
  }
  return fetchFor(answers);
}

export const newFake = (extra: Parameters<typeof fakeCloudflare>[0] = {}) =>
  fakeCloudflare({ zones: [{ id: Z1, name: "rulebox.org" }], ...extra });

export interface CreatedPair {
  group: string;
  cloud: { id: string; hostname: string; updatedAt: string };
  site: { id: string; hostname: string; updatedAt: string };
}

/** Create `<name>` + `<name>-site` through the real endpoint. Uses its own fake fetch for the probe. */
export async function createPair(
  cookie: string,
  cf: ReturnType<typeof fakeCloudflare>,
  options: { name?: string; target?: string; label?: string; deps?: Partial<Deps> } = {},
): Promise<CreatedPair> {
  const res = await call("/api/deployments", {
    cookie,
    body: { domainId: DOMAIN, name: options.name ?? "quiz", target: options.target ?? "gallant-civet-568", ...(options.label === undefined ? {} : { projectLabel: options.label }) },
    deps: { ...cf.deps(), fetch: convexUp("gallant-civet-568"), ...options.deps },
  });
  if (res.status !== 201) throw new Error(`createPair failed: ${res.status} ${await res.text()}`);
  const body = await json<{ group: string; routes: Array<{ id: string; hostname: string; kind: string; updatedAt: string }> }>(res);
  const pick = (kind: string) => {
    const r = body.routes.find((x) => x.kind === kind);
    if (!r) throw new Error(`no ${kind} route`);
    return { id: r.id, hostname: r.hostname, updatedAt: r.updatedAt };
  };
  return { group: body.group, cloud: pick("cloud"), site: pick("site") };
}
