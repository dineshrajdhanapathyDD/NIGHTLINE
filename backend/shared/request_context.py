"""Per-request identifier and timing context.

A request ID is assigned before any parsing. An upstream identifier (for
example the API Gateway ``requestContext.requestId``) is reused only when it
matches a strict safe pattern; anything else is replaced with a new random ID,
so client-supplied values cannot inject content into logs or headers.
"""

from __future__ import annotations

import re
import time
import uuid
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Mapping

# API Gateway HTTP API request IDs are base64-like and may end with "=" padding
# (for example "Abc1DEfGhIjK2Lm="), so "=" is allowed after the first character.
# It is safe in headers and JSON logs; the length stays bounded at 8-64.
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_=-]{7,63}$")

_current: ContextVar["RequestContext | None"] = ContextVar("nightline_request_context", default=None)


def new_request_id() -> str:
    """128-bit random identifier, 32 lowercase hex characters."""
    return uuid.uuid4().hex


def resolve_request_id(candidate: object) -> str:
    if isinstance(candidate, str) and REQUEST_ID_RE.fullmatch(candidate):
        return candidate
    return new_request_id()


@dataclass(frozen=True)
class RequestContext:
    request_id: str
    route: str | None = None
    started: float = field(default_factory=time.monotonic)

    def elapsed_ms(self) -> int:
        return max(0, int((time.monotonic() - self.started) * 1000))


def context_from_event(event: Mapping[str, Any] | None) -> RequestContext:
    """Build a context from an API Gateway HTTP API v2 event without reading the body."""
    event = event if isinstance(event, Mapping) else {}
    rc = event.get("requestContext")
    rc = rc if isinstance(rc, Mapping) else {}
    route = event.get("routeKey")
    return RequestContext(
        request_id=resolve_request_id(rc.get("requestId")),
        route=route if isinstance(route, str) and len(route) <= 128 and route.isprintable() else None,
    )


def set_current(ctx: RequestContext) -> object:
    """Bind ``ctx`` for the current execution context; returns a reset token."""
    return _current.set(ctx)


def reset_current(token: object) -> None:
    _current.reset(token)  # type: ignore[arg-type]


def current() -> RequestContext | None:
    return _current.get()


def current_request_id() -> str | None:
    ctx = _current.get()
    return ctx.request_id if ctx else None
