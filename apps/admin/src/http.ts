import type { Context } from "hono";
import type { ZodType } from "zod";
import { ApiError } from "./errors.js";
import type { AppEnv } from "./env.js";

const MAX_BODY_BYTES = 16 * 1024;

/** Read, size-limit, JSON-parse and Zod-validate the request body. */
export async function readJson<T>(c: Context<AppEnv>, schema: ZodType<T>): Promise<T> {
  const declared = Number(c.req.header("content-length") ?? "0");
  const text = declared > MAX_BODY_BYTES ? null : await c.req.text();
  if (text === null || text.length > MAX_BODY_BYTES) {
    throw new ApiError(413, "payload_too_large", "Request body is too large.", "Send a body under 16 KB.");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Request body is not valid JSON.", "Send a JSON object.");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    throw new ApiError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request."}`, "Fix the request body and retry.");
  }
  return parsed.data;
}
