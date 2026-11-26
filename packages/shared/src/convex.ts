import { parseTarget } from "@convex-relay/relay-core";
import { isValidLabel } from "./hostname.js";

/**
 * Reduce what the owner pasted to a Convex deployment name (PRD F2 step 3, E5).
 *
 * Accepts the bare name (`gallant-civet-568`), `https://<name>.convex.cloud` or
 * `https://<name>.convex.site` (the same allow-list the relay enforces). Anything else,
 * including other hosts, `http://`, ports, paths and credentials, returns `null`.
 */
export function parseDeploymentInput(input: string): string | null {
  const value = input.trim().toLowerCase();
  if (value === "") return null;
  if (!value.includes(".") && !value.includes(":") && !value.includes("/")) {
    return isValidLabel(value) ? value : null;
  }
  const target = parseTarget(value);
  if (!target) return null;
  const name = new URL(target.origin).hostname.split(".")[0] ?? "";
  return isValidLabel(name) ? name : null;
}

export interface ConvexUrls {
  cloud: string;
  site: string;
}

/** Both origins of a deployment, built only from a validated name. */
export function convexUrls(name: string): ConvexUrls {
  if (!isValidLabel(name)) throw new Error("Invalid deployment name.");
  return { cloud: `https://${name}.convex.cloud`, site: `https://${name}.convex.site` };
}
