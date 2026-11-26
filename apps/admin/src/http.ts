import type { Context } from "hono";
import type { ZodType } from "zod";
import { ApiError } from "./errors.js";
import type { AppEnv } from "./env.js";

const MAX_BODY_BYTES = 16 * 1024;

/** Read the body as text, refusing anything over `maxBytes` (declared length first, then actual length). */
async function readBodyText(c: Context<AppEnv>, maxBytes: number): Promise<string> {
  const declared = Number(c.req.header("content-length") ?? "0");
  const text = declared > maxBytes ? null : await c.req.text();
  if (text === null || text.length > maxBytes) {
    const limit = maxBytes >= 1024 * 1024 ? `${maxBytes / (1024 * 1024)} MB` : `${maxBytes / 1024} KB`;
    throw new ApiError(413, "payload_too_large", "Request body is too large.", `Send a body under ${limit}.`);
  }
  return text;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Request body is not valid JSON.", "Send a JSON object.");
  }
}

/** Read, size-limit, JSON-parse and Zod-validate the request body. */
export async function readJson<T>(c: Context<AppEnv>, schema: ZodType<T>, maxBytes = MAX_BODY_BYTES): Promise<T> {
  return validate(schema, parseJson(await readBodyText(c, maxBytes)), "Fix the request body and retry.");
}

/** Like `readJson`, but an empty body counts as `{}` (for DELETE requests whose body is optional). */
export async function readOptionalJson<T>(c: Context<AppEnv>, schema: ZodType<T>): Promise<T> {
  const text = await readBodyText(c, MAX_BODY_BYTES);
  return validate(schema, text.trim() === "" ? {} : parseJson(text), "Fix the request body and retry.");
}

/** Zod-validate any value; the first issue becomes the 400 `invalid_request` message. */
export function validate<T>(schema: ZodType<T>, value: unknown, hint: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    throw new ApiError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request."}`, hint);
  }
  return parsed.data;
}

/** Zod-validate the query string (first value of each key). */
export function readQuery<T>(c: Context<AppEnv>, schema: ZodType<T>): T {
  return validate(schema, c.req.query(), "Fix the query string and retry.");
}
