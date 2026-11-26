import { MAX_HOSTNAME_LENGTH, SITE_SUFFIX, isValidHostname, isValidLabel, buildHostnamePair } from "@convex-relay/shared";
import type { RouteStatus, RouteView } from "../api/types";

export type NameProblem = "empty" | "invalid_label" | "too_long" | "invalid_base";
export type HostnamePreview =
  | { ok: true; cloud: string; site: string | null }
  | { ok: false; problem: NameProblem };

/**
 * Live preview and inline validation for the "Name" step (E1, E4). Uses the same label/hostname rules the
 * API enforces (`@convex-relay/shared`), so the UI never accepts something the server would reject.
 */
export function previewHostnames(rawName: string, base: string | null, includeSite: boolean): HostnamePreview {
  const name = rawName.trim().toLowerCase();
  if (name === "") return { ok: false, problem: "empty" };
  if (!isValidLabel(name)) return { ok: false, problem: "invalid_label" };
  if (includeSite && !isValidLabel(name + SITE_SUFFIX)) return { ok: false, problem: "invalid_label" };
  if (!base || !isValidHostname(base)) return { ok: false, problem: "invalid_base" };
  const pair = buildHostnamePair(name, base);
  if (!pair.ok) return { ok: false, problem: pair.reason === "too_long" ? "too_long" : pair.reason === "invalid_base" ? "invalid_base" : "invalid_label" };
  if (pair.cloud.length > MAX_HOSTNAME_LENGTH) return { ok: false, problem: "too_long" };
  return { ok: true, cloud: pair.cloud, site: includeSite ? pair.site : null };
}

/** One address of a deployment: its main route plus (optionally) its `.site` partner. */
export interface HostnameEntry {
  cloud: RouteView;
  site: RouteView | null;
  isPrimary: boolean;
}

function siteHostFor(cloudHost: string): string {
  const [label, ...rest] = cloudHost.split(".");
  return `${label}${SITE_SUFFIX}.${rest.join(".")}`;
}

/** The other half of an address pair: `<name>.<base>` <-> `<name>-site.<base>`. */
export function partnerHostname(hostname: string, kind: "cloud" | "site"): string {
  const [label, ...rest] = hostname.split(".");
  return kind === "cloud" ? `${label}${SITE_SUFFIX}.${rest.join(".")}` : `${(label ?? "").replace(/-site$/, "")}.${rest.join(".")}`;
}

/** Collapse a deployment's routes into address pairs. The primary comes first, then oldest first. */
export function groupHostnames(routes: RouteView[]): HostnameEntry[] {
  const sites = new Map(routes.filter((r) => r.kind === "site").map((r) => [r.hostname, r]));
  const clouds = routes.filter((r) => r.kind === "cloud");
  const entries = clouds.map((cloud) => ({ cloud, site: sites.get(siteHostFor(cloud.hostname)) ?? null, isPrimary: cloud.isPrimary }));
  // If the API did not mark a primary, the oldest address is treated as primary.
  if (entries.length > 0 && !entries.some((e) => e.isPrimary)) {
    const oldest = [...entries].sort((a, b) => a.cloud.createdAt.localeCompare(b.cloud.createdAt))[0]!;
    oldest.isPrimary = true;
  }
  return entries.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.cloud.createdAt.localeCompare(b.cloud.createdAt));
}

export interface EnvLines {
  vite: string;
  next: string;
  other: string;
}

/** Environment lines for Vite, Next.js and generic setups (PRD F3). The .site line is included only when that route exists. */
export function envLines(cloudHost: string, siteHost: string | null): EnvLines {
  const site = siteHost ? `\nCONVEX_SITE_URL=https://${siteHost}` : "";
  return {
    vite: `VITE_CONVEX_URL=https://${cloudHost}${site}`,
    next: `NEXT_PUBLIC_CONVEX_URL=https://${cloudHost}${site}`,
    other: `CONVEX_URL=https://${cloudHost}${site}`,
  };
}

/** The most urgent status of a set of routes (an address is only "active" when all its routes are). */
export function worstStatus(statuses: RouteStatus[]): RouteStatus {
  const order: RouteStatus[] = ["error", "provisioning", "pending_dns", "pending_cert", "disabled", "active"];
  return order.find((s) => statuses.includes(s)) ?? "active";
}

/** Deployment name inside a route's target, e.g. `calm-otter-456` from `https://calm-otter-456.convex.cloud`. */
export function deploymentName(target: string): string {
  try {
    return new URL(target).hostname.split(".")[0] ?? target;
  } catch {
    return target;
  }
}

/**
 * The version token the API wants for edits of a whole deployment (E14): the newest `updatedAt` of its routes.
 * The server computes the same value (`DeploymentDto.updatedAt`); this is for screens that only hold routes.
 */
export function deploymentVersion(routes: RouteView[]): string {
  return routes.reduce((newest, r) => (r.updatedAt > newest ? r.updatedAt : newest), "");
}

/** The part of a DNS record name to type in a "Host" field that expects only the subdomain. */
export function relativeHost(fullName: string, domain: string): string {
  const name = fullName.replace(/\.$/, "").toLowerCase();
  const apex = domain.replace(/\.$/, "").toLowerCase();
  if (name === apex) return "@";
  return name.endsWith(`.${apex}`) ? name.slice(0, -(apex.length + 1)) : name;
}

