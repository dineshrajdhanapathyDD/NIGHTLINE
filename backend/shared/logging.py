"""Structured JSON logging with an allowlist of non-sensitive fields.

Only fields in ``ALLOWED_FIELDS`` are written. Anything else, including request
bodies, cookies, headers, session values, secrets, prompts, and post content,
is dropped rather than redacted, so a new caller cannot leak data by passing an
unexpected key. Values must be scalars; strings are bounded and stripped of
control characters to prevent log injection.

Every entry carries ``timestamp``, ``level``, ``event``, and ``requestId``
(requirement 17.9). Retention is set on the log group by infrastructure.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from typing import Callable, TextIO

from shared import request_context

LEVELS = ("DEBUG", "INFO", "WARNING", "ERROR")
MAX_STRING = 200

ALLOWED_FIELDS = frozenset({
    "route",
    "method",
    "statusCode",
    "latencyMs",
    "outcome",
    "errorCode",
    "reasonCategory",
    "toolName",
    "toolLatencyMs",
    "resultCount",
    "fallback",
    "mode",
    "bounded",
    "truncated",
    "deniedToolCalls",
    "coldStart",
    # Exception class name only (for example "MaxTokensReachedException"), never its message.
    "errorClass",
})


def _clean(value: object) -> object | None:
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        return "".join(ch if ch.isprintable() else " " for ch in value)[:MAX_STRING]
    return None  # non-scalar values (dicts, lists, objects) are never logged


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class StructuredLogger:
    def __init__(
        self,
        stream: TextIO | None = None,
        *,
        min_level: str = "INFO",
        clock: Callable[[], str] = _utc_now,
    ) -> None:
        if min_level not in LEVELS:
            raise ValueError("unknown log level")
        self._stream = stream
        self._min = LEVELS.index(min_level)
        self._clock = clock

    def build(self, level: str, event: str, **fields: object) -> dict[str, object]:
        if level not in LEVELS:
            raise ValueError("unknown log level")
        entry: dict[str, object] = {
            "timestamp": self._clock(),
            "level": level,
            "event": _clean(event) if isinstance(event, str) else "unknown",
            "requestId": request_context.current_request_id(),
        }
        ctx = request_context.current()
        if ctx is not None and ctx.route is not None:
            entry["route"] = ctx.route
        for key, value in fields.items():
            if key in ALLOWED_FIELDS:
                cleaned = _clean(value)
                if cleaned is not None or value is None:
                    entry[key] = cleaned
        return entry

    def log(self, level: str, event: str, **fields: object) -> dict[str, object] | None:
        if LEVELS.index(level) < self._min:
            return None
        entry = self.build(level, event, **fields)
        stream = self._stream if self._stream is not None else sys.stdout
        stream.write(json.dumps(entry, ensure_ascii=True, separators=(",", ":")) + "\n")
        return entry

    def debug(self, event: str, **fields: object) -> dict[str, object] | None:
        return self.log("DEBUG", event, **fields)

    def info(self, event: str, **fields: object) -> dict[str, object] | None:
        return self.log("INFO", event, **fields)

    def warning(self, event: str, **fields: object) -> dict[str, object] | None:
        return self.log("WARNING", event, **fields)

    def error(self, event: str, **fields: object) -> dict[str, object] | None:
        return self.log("ERROR", event, **fields)

    def request_completed(self, *, status_code: int, outcome: str, error_code: str | None = None,
                          **fields: object) -> dict[str, object] | None:
        """Standard per-request access entry with latency from the bound request context."""
        ctx = request_context.current()
        level = "ERROR" if status_code >= 500 else "WARNING" if status_code >= 400 else "INFO"
        return self.log(
            level,
            "request.completed",
            statusCode=status_code,
            outcome=outcome,
            errorCode=error_code,
            latencyMs=ctx.elapsed_ms() if ctx else None,
            **fields,
        )
