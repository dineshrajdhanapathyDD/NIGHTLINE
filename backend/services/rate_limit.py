"""Per-session fixed-window rate limiter (design section 7.5, AP20).

Limits per server-resolved session:

* ``create``: root post and reply creation combined, 10 per fixed UTC minute.
* ``report``: P1 report creation, 10 per fixed UTC minute, only while moderation
  is enabled. Its window is independent of ``create``.
* ``sysop``: Sysop chat, 30 per fixed UTC hour.

Each check is one atomic counter increment on
``(sessionId, operation, windowStart)``; the returned count is compared with the
limit. The logical window comes from the current UTC time, so TTL only cleans
up old records. Every attempt counts, including idempotent replays and denied
requests. A denied request raises a 429 ``RATE_LIMITED`` Safe_Error whose
``Retry-After`` is the whole seconds until the window ends, and the guarded
service is never invoked.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Callable, Mapping, TypeVar

from repositories.ports import RateRepository, fixed_window_start
from shared.clock import Clock, SystemClock, to_epoch_ms
from shared.errors import ErrorCode, SafeError

T = TypeVar("T")


class RateOperation(StrEnum):
    CREATE = "create"
    REPORT = "report"
    SYSOP = "sysop"


@dataclass(frozen=True, slots=True)
class RateRule:
    limit: int
    window_seconds: int

    def __post_init__(self) -> None:
        if self.limit < 1 or self.window_seconds < 1:
            raise ValueError("limit and window_seconds must be positive")


DEFAULT_RULES: Mapping[RateOperation, RateRule] = {
    RateOperation.CREATE: RateRule(limit=10, window_seconds=60),
    RateOperation.REPORT: RateRule(limit=10, window_seconds=60),
    RateOperation.SYSOP: RateRule(limit=30, window_seconds=3600),
}


@dataclass(frozen=True, slots=True)
class RateDecision:
    """An admitted request: its position in the current window."""

    operation: RateOperation
    count: int
    limit: int
    window_start: int
    window_end: int

    @property
    def remaining(self) -> int:
        return max(self.limit - self.count, 0)


class RateLimiter:
    def __init__(self, repo: RateRepository, *, clock: Clock | None = None,
                 moderation_enabled: bool = False,
                 rules: Mapping[RateOperation, RateRule] | None = None) -> None:
        self._repo = repo
        self._clock = clock or SystemClock()
        self._moderation_enabled = moderation_enabled
        self._rules = dict(DEFAULT_RULES if rules is None else rules)

    def check(self, session_id: str, operation: RateOperation | str) -> RateDecision:
        """Consume one request from the session's current window.

        Raises ``SafeError(RATE_LIMITED)`` with ``retry_after`` when the window
        is exhausted. Call after session resolution and before any service.
        """
        if not isinstance(session_id, str) or not session_id:
            raise ValueError("session_id is required")
        op = RateOperation(operation)
        if op is RateOperation.REPORT and not self._moderation_enabled:
            # The P1 report window exists only while moderation is enabled; the
            # route is absent otherwise, so nothing is consumed.
            raise SafeError(ErrorCode.NOT_FOUND)
        rule = self._rules[op]

        now_ms = to_epoch_ms(self._clock.now())
        start = fixed_window_start(now_ms // 1000, rule.window_seconds)
        end = start + rule.window_seconds
        # Keep the record for one extra window after it closes; cleanup only.
        count = self._repo.increment(session_id, op.value, start,
                                     expires_at_epoch=end + rule.window_seconds)
        if count > rule.limit:
            remaining_ms = end * 1000 - now_ms
            retry_after = max(1, -(-remaining_ms // 1000))  # ceil, at least 1
            raise SafeError(ErrorCode.RATE_LIMITED, retry_after=retry_after)
        return RateDecision(op, count, rule.limit, start, end)

    def guard(self, session_id: str, operation: RateOperation | str,
              service: Callable[..., T], /, *args: object, **kwargs: object) -> T:
        """Run ``service`` only when ``check`` admits the request."""
        self.check(session_id, operation)
        return service(*args, **kwargs)
