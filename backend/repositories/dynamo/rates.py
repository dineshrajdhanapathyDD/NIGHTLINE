"""RateRepository: fixed-window counter via one UpdateItem ADD (design 4.4 AP20)."""

from __future__ import annotations

from .table import TTL_ATTRIBUTE, DynamoTable, rate_key


class DynamoRateStore:
    def __init__(self, table: DynamoTable) -> None:
        self._t = table

    def increment(self, session_id: str, operation: str, window_start: int,
                  *, expires_at_epoch: int) -> int:
        """Atomic add-one; returns the new count. TTL only reclaims old windows,
        the caller compares the returned count with the route limit."""
        if isinstance(expires_at_epoch, bool) or not isinstance(expires_at_epoch, int) \
                or expires_at_epoch <= window_start:
            raise ValueError("expires_at_epoch must be epoch seconds after window_start")
        attributes = self._t.update(
            rate_key(session_id, operation, window_start),
            update="SET #ttl = :ttl, #expEpoch = :ttl ADD #count :one",
            names={"#ttl": TTL_ATTRIBUTE, "#expEpoch": "expiresAtEpoch", "#count": "count"},
            values={":ttl": expires_at_epoch, ":one": 1},
            return_values="UPDATED_NEW")
        return int(attributes["count"])  # type: ignore[index]
