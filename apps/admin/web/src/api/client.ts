import { apiErrorBodySchema } from "@convex-relay/shared";
import type { ZodType } from "zod";
import { ERR, GONE_CODES } from "./codes";

/** Thrown for every failed API call. Components show `message` and `hint`; logic branches on `code`/`status`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string;
  /** Seconds, from the Retry-After header (429). */
  readonly retryAfter: number | null;
  /** Machine-readable extras of the error body, e.g. `candidates` (primary_required) or `routes` (deployment_delete_incomplete). */
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    hint: string,
    retryAfter: number | null = null,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.retryAfter = retryAfter;
    this.details = details;
  }
}

/** The API (or this version of it) does not have this endpoint: show an "not available yet" state, never crash. */
export function isUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === ERR.notFound;
}

/** The route, deployment or hostname was deleted elsewhere. */
export function isGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && GONE_CODES.includes(error.code);
}

export function hasCode(error: unknown, code: string): error is ApiError {
  return error instanceof ApiError && error.code === code;
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && error.code === ERR.unauthenticated;
}

export function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === ERR.conflict;
}

export function isRateLimited(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429;
}

/** Network failures and 5xx are worth retrying (for GET only); everything else is a definitive answer. */
export function isRetriable(error: unknown): boolean {
  // A server that says it is not configured stays that way: retrying only delays the explanation.
  return error instanceof ApiError && error.code !== ERR.serverMisconfigured && (error.code === "network_error" || error.status >= 500);
}

// --- global 401 handling (E19): any protected call that answers 401 sends the user back to the login screen. ---
type Listener = () => void;
const unauthenticatedListeners = new Set<Listener>();
export function onUnauthenticated(listener: Listener): () => void {
  unauthenticatedListeners.add(listener);
  return () => unauthenticatedListeners.delete(listener);
}

/** Auth endpoints whose 401 means "wrong credentials", not "session expired". */
const AUTH_PUBLIC = new Set(["/api/auth/login", "/api/auth/status", "/api/auth/setup/start", "/api/auth/setup/finish"]);

export interface RequestOptions<T> {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  schema?: ZodType<T>;
  signal?: AbortSignal | undefined;
}

function buildUrl(path: string, query: RequestOptions<unknown>["query"]): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

export async function request<T>(path: string, options: RequestOptions<T> = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  // `credentials` is a browser option; the Worker's own typings (used when the contract tests import this file) lack it.
  const init: RequestInit & { credentials?: "same-origin" } = { method, headers, credentials: "same-origin", signal: options.signal ?? null };
  if (method !== "GET") {
    // The API requires a JSON content type on every state-changing call (CSRF guard); the browser adds Origin itself.
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body ?? {});
  }

  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.query), init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(
      0,
      "network_error",
      "Could not reach the server.",
      "Check your internet connection. If it keeps happening, the admin service may be down.",
    );
  }

  const text = await response.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!response.ok) {
    const parsed = apiErrorBodySchema.safeParse(json);
    const retryHeader = Number(response.headers.get("retry-after"));
    const retryAfter = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null;
    const error = parsed.success
      ? new ApiError(
          response.status,
          parsed.data.error.code,
          parsed.data.error.message,
          parsed.data.error.hint,
          retryAfter,
          parsed.data.error.details,
        )
      : new ApiError(
          response.status,
          response.status === 404 ? ERR.notFound : "http_error",
          `The server answered with an error (${response.status}).`,
          "Try again in a moment.",
          retryAfter,
        );
    if (error.status === 401 && !AUTH_PUBLIC.has(path.split("?")[0] ?? path)) {
      unauthenticatedListeners.forEach((listener) => listener());
    }
    throw error;
  }

  if (!options.schema) return json as T;
  const result = options.schema.safeParse(json);
  if (!result.success) {
    throw new ApiError(
      502,
      "bad_response",
      "The server sent an answer this dashboard does not understand.",
      "The dashboard and the admin service may be different versions. Redeploy both from the same commit.",
    );
  }
  return result.data;
}
