import { apiErrorBodySchema } from "@convex-relay/shared";
import type { ZodType } from "zod";

/** Thrown for every failed API call. Components show `message` and `hint`; logic branches on `code`/`status`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string;
  /** Seconds, from the Retry-After header (429). */
  readonly retryAfter: number | null;

  constructor(status: number, code: string, message: string, hint: string, retryAfter: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.retryAfter = retryAfter;
  }
}

/** The API (or this version of it) does not have this endpoint: show an "not available yet" state, never crash. */
export function isUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === "not_found";
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && error.code === "unauthenticated";
}

export function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === "conflict";
}

export function isRateLimited(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429;
}

/** Network failures and 5xx are worth retrying (for GET only); everything else is a definitive answer. */
export function isRetriable(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "network_error" || error.status >= 500);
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
  const init: RequestInit = { method, headers, credentials: "same-origin", signal: options.signal ?? null };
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
      ? new ApiError(response.status, parsed.data.error.code, parsed.data.error.message, parsed.data.error.hint, retryAfter)
      : new ApiError(
          response.status,
          response.status === 404 ? "not_found" : "http_error",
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
