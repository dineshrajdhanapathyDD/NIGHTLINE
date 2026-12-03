"""Per-session fixed-window rate limiter (task 7.4, Requirement 17.3)."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from repositories.memory import InMemoryRepository
from services.rate_limit import RateLimiter, RateOperation
from shared.clock import FixedClock
from shared.errors import ErrorCode, SafeError

T0 = datetime(2025, 1, 6, 12, 0, 0, tzinfo=timezone.utc)


def make(start: datetime = T0, *, moderation: bool = False):
    repo = InMemoryRepository()
    clock = FixedClock(start)
    return RateLimiter(repo, clock=clock, moderation_enabled=moderation), clock, repo


def exhaust(limiter: RateLimiter, session: str, op: RateOperation, n: int) -> None:
    for i in range(n):
        decision = limiter.check(session, op)
        assert decision.count == i + 1


def test_create_admits_ten_per_minute_then_429_with_retry_after():
    limiter, clock, _ = make()
    clock.advance(seconds=15, milliseconds=250)
    exhaust(limiter, "s1", RateOperation.CREATE, 10)
    with pytest.raises(SafeError) as err:
        limiter.check("s1", RateOperation.CREATE)
    e = err.value
    assert e.code is ErrorCode.RATE_LIMITED and e.status == 429
    assert e.retry_after == 45  # 44.75 s left in the minute, rounded up
    response = e.to_response("req-1")
    assert response["statusCode"] == 429
    assert response["headers"]["Retry-After"] == "45"


def test_new_minute_window_resets_count():
    limiter, clock, _ = make()
    exhaust(limiter, "s1", RateOperation.CREATE, 10)
    clock.advance(seconds=60)
    assert limiter.check("s1", RateOperation.CREATE).count == 1


def test_sysop_admits_thirty_per_hour():
    limiter, clock, _ = make()
    exhaust(limiter, "s1", RateOperation.SYSOP, 30)
    clock.advance(minutes=59, seconds=59, milliseconds=500)
    with pytest.raises(SafeError) as err:
        limiter.check("s1", RateOperation.SYSOP)
    assert err.value.retry_after == 1
    clock.advance(milliseconds=500)
    assert limiter.check("s1", RateOperation.SYSOP).count == 1


def test_operations_and_sessions_do_not_share_windows():
    limiter, _, _ = make(moderation=True)
    exhaust(limiter, "s1", RateOperation.CREATE, 10)
    assert limiter.check("s1", RateOperation.REPORT).count == 1
    assert limiter.check("s1", RateOperation.SYSOP).count == 1
    assert limiter.check("s2", RateOperation.CREATE).count == 1
    for _ in range(9):
        limiter.check("s1", RateOperation.REPORT)
    with pytest.raises(SafeError) as err:
        limiter.check("s1", RateOperation.REPORT)
    assert err.value.code is ErrorCode.RATE_LIMITED


def test_report_window_unavailable_when_moderation_disabled():
    limiter, _, repo = make(moderation=False)
    writes = repo.work.write
    with pytest.raises(SafeError) as err:
        limiter.check("s1", RateOperation.REPORT)
    assert err.value.code is ErrorCode.NOT_FOUND
    assert repo.work.write == writes


def test_guard_does_not_invoke_service_when_denied():
    limiter, _, _ = make()
    calls: list[int] = []

    def service(value: int) -> int:
        calls.append(value)
        return value * 2

    for i in range(10):
        assert limiter.guard("s1", RateOperation.CREATE, service, i) == i * 2
    with pytest.raises(SafeError):
        limiter.guard("s1", RateOperation.CREATE, service, 99)
    assert calls == list(range(10))


def test_rejects_missing_session_and_unknown_operation():
    limiter, _, _ = make()
    with pytest.raises(ValueError):
        limiter.check("", RateOperation.CREATE)
    with pytest.raises(ValueError):
        limiter.check("s1", "delete")
