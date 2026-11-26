import {
  convexUrls,
  parseDeploymentInput,
  probeRequestSchema,
  type ProbeResponse,
  type ProbeSide,
} from "@convex-relay/shared";
import { Hono } from "hono";
import type { AppEnv } from "./env.js";
import { ApiError } from "./errors.js";
import { readJson } from "./http.js";

export const probeRoutes = new Hono<AppEnv>();

export const PROBE_TIMEOUT_MS = 5000;

/**
 * GET `<origin>/version` of one Convex origin. SSRF guard: `origin` must come from `convexUrls()`
 * (a validated deployment name); it is checked against the relay allow-list again here, and
 * redirects are never followed, so the request can only ever reach a `*.convex.cloud` / `*.convex.site` host.
 */
export async function probeOrigin(
  origin: string,
  fetchFn: typeof fetch,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<ProbeSide> {
  const url = `${origin}/version`;
  const name = parseDeploymentInput(origin);
  const allowed = name === null ? [] : Object.values(convexUrls(name));
  if (!allowed.includes(origin)) throw new Error("Refusing to probe a non-Convex origin.");
  try {
    const response = await fetchFn(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "text/plain, */*" },
    });
    await response.body?.cancel().catch(() => {});
    const redirect = response.status >= 300 && response.status < 400;
    return {
      url,
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      error: redirect ? "redirect" : null,
    };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { url, ok: false, status: null, error: timedOut ? "timeout" : "network_error" };
  }
}

probeRoutes.post("/", async (c) => {
  const { target } = await readJson(c, probeRequestSchema);
  const deployment = parseDeploymentInput(target);
  if (deployment === null) {
    throw new ApiError(
      400,
      "invalid_target",
      "Target is not a Convex deployment.",
      "Paste a deployment name such as gallant-civet-568, or an https://<name>.convex.cloud or https://<name>.convex.site URL.",
    );
  }
  const urls = convexUrls(deployment);
  const fetchFn = c.get("deps").fetch;
  const [cloud, site] = await Promise.all([probeOrigin(urls.cloud, fetchFn), probeOrigin(urls.site, fetchFn)]);
  const body: ProbeResponse = { deployment, cloud, site };
  return c.json(body);
});
