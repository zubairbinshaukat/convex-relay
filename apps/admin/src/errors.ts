import type { ApiErrorBody } from "@convex-relay/shared";

/** An error that maps directly to an HTTP response with the standard `{ error: { code, message, hint } }` body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string;
  readonly headers: Record<string, string>;
  /** Optional machine-readable extras (for example the id of the clashing route). Never put secrets here. */
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    hint: string,
    headers: Record<string, string> = {},
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.headers = headers;
    this.details = details;
  }

  toBody(): ApiErrorBody {
    const error: ApiErrorBody["error"] = { code: this.code, message: this.message, hint: this.hint };
    if (this.details !== undefined) error.details = this.details;
    return { error };
  }
}

/** The one message used for every failed login: wrong username, password, code, or lockout. */
export const LOGIN_FAILED_MESSAGE = "Invalid username, password or code.";
export const LOGIN_FAILED_HINT =
  "Check your details and try again. After repeated failures login is locked for a while.";

export function loginFailed(status: 401 | 429 = 401, retryAfterSeconds?: number): ApiError {
  return new ApiError(
    status,
    "invalid_credentials",
    LOGIN_FAILED_MESSAGE,
    LOGIN_FAILED_HINT,
    retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) },
  );
}

export const unauthenticated = () =>
  new ApiError(401, "unauthenticated", "Sign in required.", "Log in, then retry the request.");
