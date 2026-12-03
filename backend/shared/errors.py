"""Safe_Error catalog and common error envelope (design sections 7.1 and 7.2).

Public messages come from this catalog. Callers may add field guidance, but an
arbitrary exception is never serialized: ``to_safe_error`` maps anything that is
not a ``SafeError`` to a generic, non-retryable ``DEPENDENCY_UNAVAILABLE``.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from enum import StrEnum
from typing import Mapping

MAX_FIELDS = 20
MAX_FIELD_NAME = 64
MAX_FIELD_MESSAGE = 200
DEFAULT_RETRY_AFTER_SECONDS = 5


class ErrorCode(StrEnum):
    VALIDATION_ERROR = "VALIDATION_ERROR"
    ROOT_POST_REQUIRED = "ROOT_POST_REQUIRED"
    INVALID_CURSOR = "INVALID_CURSOR"
    HANDLE_UNAVAILABLE = "HANDLE_UNAVAILABLE"
    UNAUTHENTICATED = "UNAUTHENTICATED"
    FORBIDDEN = "FORBIDDEN"
    DEMO_ACCESS_DENIED = "DEMO_ACCESS_DENIED"
    NOT_FOUND = "NOT_FOUND"
    IDEMPOTENCY_CONFLICT = "IDEMPOTENCY_CONFLICT"
    REPORT_VERSION_CONFLICT = "REPORT_VERSION_CONFLICT"
    PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE"
    RATE_LIMITED = "RATE_LIMITED"
    DEPENDENCY_UNAVAILABLE = "DEPENDENCY_UNAVAILABLE"
    SYSOP_UNAVAILABLE = "SYSOP_UNAVAILABLE"


@dataclass(frozen=True)
class CatalogEntry:
    statuses: tuple[int, ...]  # first entry is the default status
    message: str
    message_fixed: bool = False  # True: callers may not override the message
    retryable: bool = False

    @property
    def default_status(self) -> int:
        return self.statuses[0]


CATALOG: Mapping[ErrorCode, CatalogEntry] = {
    ErrorCode.VALIDATION_ERROR: CatalogEntry((400,), "The request is invalid. Check the highlighted fields."),
    ErrorCode.ROOT_POST_REQUIRED: CatalogEntry((400,), "This operation requires a root post. Use the thread ID instead."),
    ErrorCode.INVALID_CURSOR: CatalogEntry((400,), "The page cursor is invalid or expired. Start again from the first page."),
    # 400 for invalid syntax, 409 when the handle is actively reserved.
    ErrorCode.HANDLE_UNAVAILABLE: CatalogEntry((400, 409), "That handle is not available. Choose a different handle."),
    ErrorCode.UNAUTHENTICATED: CatalogEntry((401,), "Your session is missing or has expired. Enter as a guest to continue."),
    ErrorCode.FORBIDDEN: CatalogEntry((403,), "You do not have permission to perform this action."),
    ErrorCode.DEMO_ACCESS_DENIED: CatalogEntry((403,), "Demo access is not available.", message_fixed=True),
    ErrorCode.NOT_FOUND: CatalogEntry((404,), "The requested resource was not found."),
    ErrorCode.IDEMPOTENCY_CONFLICT: CatalogEntry((409,), "This idempotency key was already used for a different request."),
    ErrorCode.REPORT_VERSION_CONFLICT: CatalogEntry((409,), "This report changed. Refresh the queue and try again."),
    ErrorCode.PAYLOAD_TOO_LARGE: CatalogEntry((413,), "The request body is too large."),
    ErrorCode.RATE_LIMITED: CatalogEntry((429,), "Too many requests. Wait before trying again.", retryable=True),
    ErrorCode.DEPENDENCY_UNAVAILABLE: CatalogEntry((503,), "A required service is temporarily unavailable."),
    ErrorCode.SYSOP_UNAVAILABLE: CatalogEntry((503,), "The Sysop is unavailable right now. Try your question again.", retryable=True),
}


def _bounded(text: str, limit: int) -> str:
    cleaned = "".join(ch if ch.isprintable() else " " for ch in text)
    return cleaned[:limit]


class SafeError(Exception):
    """An error whose code, message, and fields are safe to return to a client."""

    def __init__(
        self,
        code: ErrorCode | str,
        *,
        message: str | None = None,
        fields: Mapping[str, str] | None = None,
        status: int | None = None,
        retryable: bool | None = None,
        retry_after: int | None = None,
    ) -> None:
        self.code = ErrorCode(code)
        entry = CATALOG[self.code]
        if status is None:
            status = entry.default_status
        if status not in entry.statuses:
            raise ValueError(f"status {status} is not valid for {self.code}")
        if message is not None and entry.message_fixed:
            raise ValueError(f"{self.code} uses a fixed message")
        self.status = status
        self.message = _bounded(message, MAX_FIELD_MESSAGE) if message else entry.message
        self.fields = (
            {_bounded(str(k), MAX_FIELD_NAME): _bounded(str(v), MAX_FIELD_MESSAGE)
             for k, v in list(fields.items())[:MAX_FIELDS]}
            if fields
            else None
        )
        self.retryable = entry.retryable if retryable is None else retryable
        if retry_after is not None and retry_after < 0:
            raise ValueError("retry_after must be non-negative")
        if self.retryable and retry_after is None:
            retry_after = DEFAULT_RETRY_AFTER_SECONDS
        self.retry_after = retry_after if self.retryable else None
        super().__init__(self.code.value)

    def envelope(self, request_id: str) -> dict[str, object]:
        body: dict[str, object] = {"code": self.code.value, "message": self.message, "requestId": request_id}
        if self.fields:
            body["fields"] = dict(self.fields)
        return {"error": body}

    def headers(self, request_id: str) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Request-Id": request_id,
        }
        if self.retry_after is not None:
            headers["Retry-After"] = str(self.retry_after)
        return headers

    def to_response(self, request_id: str) -> dict[str, object]:
        """API Gateway HTTP API (payload v2) response."""
        return {
            "statusCode": self.status,
            "headers": self.headers(request_id),
            "body": json.dumps(self.envelope(request_id), ensure_ascii=False, separators=(",", ":")),
        }


def to_safe_error(exc: BaseException) -> SafeError:
    """Map any exception to a SafeError without exposing its details."""
    if isinstance(exc, SafeError):
        return exc
    return SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE, retryable=False)
