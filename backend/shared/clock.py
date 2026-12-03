"""UTC time with an injectable clock (design section 4.2).

Timestamps are fixed-width RFC 3339 UTC values with milliseconds,
``YYYY-MM-DDTHH:MM:SS.mmmZ`` (24 characters), so lexical order matches
chronological order.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Protocol

TIMESTAMP_LENGTH = 24

_TIMESTAMP = re.compile(r"\A(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z\Z")


class Clock(Protocol):
    def now(self) -> datetime:
        """Return the current time as an aware UTC datetime."""
        ...


class SystemClock:
    def now(self) -> datetime:
        return datetime.now(timezone.utc)


class FixedClock:
    """Deterministic clock for tests; only moves when told to."""

    def __init__(self, start: datetime) -> None:
        self._now = _require_aware(start).astimezone(timezone.utc)

    def now(self) -> datetime:
        return self._now

    def set(self, value: datetime) -> None:
        self._now = _require_aware(value).astimezone(timezone.utc)

    def advance(self, **delta: float) -> None:
        self._now = self._now + timedelta(**delta)


def _require_aware(value: datetime) -> datetime:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("datetime must be timezone-aware")
    return value


def truncate_ms(value: datetime) -> datetime:
    """Convert to UTC and drop sub-millisecond precision."""
    utc = _require_aware(value).astimezone(timezone.utc)
    return utc.replace(microsecond=(utc.microsecond // 1000) * 1000)


def format_timestamp(value: datetime) -> str:
    """Format an aware datetime as ``YYYY-MM-DDTHH:MM:SS.mmmZ`` (truncating)."""
    utc = truncate_ms(value)
    return (
        f"{utc.year:04d}-{utc.month:02d}-{utc.day:02d}T"
        f"{utc.hour:02d}:{utc.minute:02d}:{utc.second:02d}.{utc.microsecond // 1000:03d}Z"
    )


def parse_timestamp(value: str) -> datetime:
    """Parse the exact fixed-width format; anything else raises ValueError."""
    if not isinstance(value, str):
        raise ValueError("timestamp must be a string")
    match = _TIMESTAMP.match(value)
    if match is None:
        raise ValueError("timestamp must be YYYY-MM-DDTHH:MM:SS.mmmZ")
    year, month, day, hour, minute, second, ms = (int(part) for part in match.groups())
    # datetime() validates ranges (rejects month 13, Feb 30, second 60, year 0).
    return datetime(year, month, day, hour, minute, second, ms * 1000, tzinfo=timezone.utc)


def is_timestamp(value: object) -> bool:
    try:
        parse_timestamp(value)  # type: ignore[arg-type]
    except ValueError:
        return False
    return True


def now_timestamp(clock: Clock) -> str:
    return format_timestamp(clock.now())


def to_epoch_ms(value: datetime) -> int:
    utc = truncate_ms(value)
    return int((utc - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(milliseconds=1))


def from_epoch_ms(ms: int) -> datetime:
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=ms)
