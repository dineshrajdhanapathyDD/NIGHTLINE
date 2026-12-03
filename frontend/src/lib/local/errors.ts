/**
 * Safe_Error construction for Local_Mode adapters.
 *
 * Local adapters throw the same `ApiError` type the HTTP client produces, with
 * the same codes and HTTP statuses, so UI code handles both modes identically.
 */

import { ApiError, genericMessageForStatus, type ServerErrorCode } from "../api/errors";

export const LOCAL_REQUEST_ID = "local";

const STATUS_BY_CODE: Readonly<Record<ServerErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  ROOT_POST_REQUIRED: 400,
  INVALID_CURSOR: 400,
  HANDLE_UNAVAILABLE: 409,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  DEMO_ACCESS_DENIED: 403,
  NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  REPORT_VERSION_CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
  SYSOP_UNAVAILABLE: 503,
};

const MESSAGE_BY_CODE: Partial<Record<ServerErrorCode, string>> = {
  VALIDATION_ERROR: "The request was not accepted. Check the highlighted fields.",
  ROOT_POST_REQUIRED: "Replies can only be made to a root post. Use the thread's root post ID.",
  INVALID_CURSOR: "The page cursor is not valid for this request. Start again from the first page.",
  UNAUTHENTICATED: "Your session has ended. Enter as a guest to continue.",
  FORBIDDEN: "You do not have permission to perform this action.",
  NOT_FOUND: "That item was not found.",
  REPORT_VERSION_CONFLICT: "This report changed. Refresh the queue and try again.",
  DEPENDENCY_UNAVAILABLE: "Local browser storage is unavailable. Local posts cannot be saved.",
};

export function localError(code: ServerErrorCode, fields?: Readonly<Record<string, string>>): ApiError {
  const status = STATUS_BY_CODE[code];
  return new ApiError({
    kind: "http",
    status,
    code,
    message: MESSAGE_BY_CODE[code] ?? genericMessageForStatus(status),
    requestId: LOCAL_REQUEST_ID,
    fields,
  });
}

export function validationError(field: string, guidance: string): ApiError {
  return localError("VALIDATION_ERROR", { [field]: guidance });
}
