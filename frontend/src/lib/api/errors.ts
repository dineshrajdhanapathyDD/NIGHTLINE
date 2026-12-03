/**
 * Typed API errors and Safe_Error envelope parsing (design 7.1, 7.2; Requirement 6.4).
 *
 * The client never surfaces a raw response body. A well-formed Safe_Error keeps
 * its server code, message, request ID, and field guidance. Anything else is
 * replaced by a generic message so provider or infrastructure text cannot leak
 * into the terminal.
 */

/** Stable server codes from the design error catalog. */
export const SERVER_ERROR_CODES = [
  "VALIDATION_ERROR",
  "ROOT_POST_REQUIRED",
  "INVALID_CURSOR",
  "HANDLE_UNAVAILABLE",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "DEMO_ACCESS_DENIED",
  "NOT_FOUND",
  "IDEMPOTENCY_CONFLICT",
  "REPORT_VERSION_CONFLICT",
  "PAYLOAD_TOO_LARGE",
  "RATE_LIMITED",
  "DEPENDENCY_UNAVAILABLE",
  "SYSOP_UNAVAILABLE",
] as const;

export type ServerErrorCode = (typeof SERVER_ERROR_CODES)[number];

/**
 * Client-side codes:
 * - `NETWORK_ERROR`: the request never produced an HTTP response.
 * - `ABORTED`: the caller cancelled the request.
 * - `INVALID_RESPONSE`: a response failed the schema or content-type check.
 * - `UNKNOWN_ERROR`: an HTTP error without a valid Safe_Error envelope, or with
 *   a code outside the catalog.
 */
export type ClientErrorCode = "NETWORK_ERROR" | "ABORTED" | "INVALID_RESPONSE" | "UNKNOWN_ERROR";

export type ApiErrorCode = ServerErrorCode | ClientErrorCode;

export type ApiErrorKind = "http" | "network" | "aborted" | "invalid_response";

export interface ApiErrorInit {
  readonly kind: ApiErrorKind;
  /** HTTP status, or 0 when no response was received. */
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly requestId?: string | null;
  readonly fields?: Readonly<Record<string, string>>;
  /** Seconds from `Retry-After`, or null when absent or unparseable. */
  readonly retryAfter?: number | null;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly requestId: string | null;
  readonly fields: Readonly<Record<string, string>> | undefined;
  readonly retryAfter: number | null;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = "ApiError";
    this.kind = init.kind;
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? null;
    this.fields = init.fields;
    this.retryAfter = init.retryAfter ?? null;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

const SERVER_CODE_SET: ReadonlySet<string> = new Set(SERVER_ERROR_CODES);
const MAX_MESSAGE_LENGTH = 500;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_FIELD_COUNT = 20;
const MAX_FIELD_NAME_LENGTH = 64;
const SAFE_TOKEN = /^[\x21-\x7e][\x20-\x7e]*$/;

/** Generic messages used when a response has no valid Safe_Error envelope. */
export function genericMessageForStatus(status: number): string {
  if (status === 0) return "The BBS could not be reached. Check the connection and try again.";
  if (status === 400) return "The request was not accepted. Check the input and try again.";
  if (status === 401) return "Your session has ended. Enter as a guest to continue.";
  if (status === 403) return "That action is not available for this session.";
  if (status === 404) return "That item was not found.";
  if (status === 409) return "The request conflicts with the current state. Refresh and try again.";
  if (status === 413) return "The request is too large.";
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  if (status >= 500) return "The BBS is temporarily unavailable. Try again shortly.";
  return "The request failed. Try again.";
}

function readRequestIdHeader(headers: Headers | undefined): string | null {
  const value = headers?.get("x-request-id")?.trim();
  return value && value.length <= MAX_REQUEST_ID_LENGTH && SAFE_TOKEN.test(value) ? value : null;
}

/**
 * Parses `Retry-After` as delta-seconds or an HTTP-date. Returns whole seconds
 * (never negative) or null.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (/^\d{1,10}$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  // An HTTP-date starts with a day name; anything else (for example "-1") is rejected.
  if (!/^[A-Za-z]{3},/.test(trimmed)) return null;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

interface SafeErrorBody {
  code: string;
  message: string;
  requestId: string;
  fields?: Record<string, string>;
}

function readSafeErrorBody(body: unknown): SafeErrorBody | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const error = (body as Record<string, unknown>).error;
  if (typeof error !== "object" || error === null || Array.isArray(error)) return null;
  const e = error as Record<string, unknown>;
  const { code, message, requestId, fields } = e;
  if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return null;
  if (typeof message !== "string" || message.trim() === "" || message.length > MAX_MESSAGE_LENGTH) return null;
  if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) return null;
  if (!SAFE_TOKEN.test(requestId)) return null;

  const result: SafeErrorBody = { code, message, requestId };
  if (fields !== undefined) {
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return null;
    const entries = Object.entries(fields as Record<string, unknown>);
    if (entries.length > MAX_FIELD_COUNT) return null;
    const parsed: Record<string, string> = {};
    for (const [name, guidance] of entries) {
      if (name.length === 0 || name.length > MAX_FIELD_NAME_LENGTH) return null;
      if (typeof guidance !== "string" || guidance.length > MAX_MESSAGE_LENGTH) return null;
      parsed[name] = guidance;
    }
    result.fields = parsed;
  }
  return result;
}

/**
 * Maps an HTTP error response to a typed ApiError. `body` is the parsed JSON
 * value, or undefined when the body was not JSON.
 */
export function parseSafeError(
  status: number,
  body: unknown,
  headers?: Headers,
  nowMs: number = Date.now(),
): ApiError {
  const retryAfter = parseRetryAfter(headers?.get("retry-after"), nowMs);
  const headerRequestId = readRequestIdHeader(headers);
  const envelope = readSafeErrorBody(body);

  if (envelope === null) {
    return new ApiError({
      kind: "http",
      status,
      code: "UNKNOWN_ERROR",
      message: genericMessageForStatus(status),
      requestId: headerRequestId,
      retryAfter,
    });
  }

  const known = SERVER_CODE_SET.has(envelope.code);
  return new ApiError({
    kind: "http",
    status,
    code: known ? (envelope.code as ServerErrorCode) : "UNKNOWN_ERROR",
    message: known ? envelope.message : genericMessageForStatus(status),
    requestId: envelope.requestId,
    fields: known ? envelope.fields : undefined,
    retryAfter,
  });
}

export function networkError(): ApiError {
  return new ApiError({
    kind: "network",
    status: 0,
    code: "NETWORK_ERROR",
    message: genericMessageForStatus(0),
  });
}

export function abortedError(): ApiError {
  return new ApiError({
    kind: "aborted",
    status: 0,
    code: "ABORTED",
    message: "The request was cancelled.",
  });
}

export function invalidResponseError(status: number, headers?: Headers): ApiError {
  return new ApiError({
    kind: "invalid_response",
    status,
    code: "INVALID_RESPONSE",
    message: "The BBS returned an unexpected response. Try again.",
    requestId: readRequestIdHeader(headers),
  });
}

/**
 * True for failures that an automatic read retry may repeat: network errors,
 * throttling, and temporary unavailability. Validation, auth, not-found,
 * conflict, schema, and abort failures are never retried.
 */
export function isRetryableReadError(error: ApiError): boolean {
  if (error.kind === "network") return true;
  if (error.kind !== "http") return false;
  if (error.status === 429) return true;
  if (error.status === 502 || error.status === 504) return true;
  if (error.status === 503) {
    return (
      error.code === "DEPENDENCY_UNAVAILABLE" ||
      error.code === "SYSOP_UNAVAILABLE" ||
      error.code === "UNKNOWN_ERROR"
    );
  }
  return false;
}
