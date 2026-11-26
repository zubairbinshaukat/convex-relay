import { parseTarget } from "@convex-relay/relay-core";
import { z } from "zod";
import { MAX_HOSTNAME_LENGTH, isValidHostname, isValidLabel } from "./hostname.js";

/** A subdomain label as typed by the owner; lower-cased, then validated (E1). */
export const subdomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isValidLabel, {
    message: "Use 1-63 lowercase letters, digits or hyphens; no leading or trailing hyphen.",
  });

/** A full hostname, at most 253 characters (E4). */
export const hostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(MAX_HOSTNAME_LENGTH, { message: "Hostname is longer than 253 characters." })
  .refine(isValidHostname, { message: "Not a valid hostname." });

/**
 * A Convex target (E5). Reuses the relay allow-list (`parseTarget`) so the admin and the
 * relay can never disagree about what is allowed. Output is the normalised origin.
 */
export const convexTargetSchema = z.string().transform((value, ctx) => {
  const target = parseTarget(value);
  if (!target) {
    ctx.addIssue({
      code: "custom",
      message: "Target must be https://<name>.convex.cloud or https://<name>.convex.site.",
    });
    return z.NEVER;
  }
  return target.origin;
});
