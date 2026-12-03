"""IdempotencyRepository over the single table (design 4.2, 4.4 AP18, 4.5).

The key is ``IDEM#<actorId>#<operation>#<sha256(key)>``; the raw client key is
never stored. A record counts as absent once ``expiresAt <= now`` even if TTL
has not yet deleted it.
"""

from __future__ import annotations

import json
from typing import Any

from ..ports import ConditionReason, IdempotencyRecord, IdempotencyScope
from .table import PK, TTL_ATTRIBUTE, DynamoTable, TransactItem, dump_json, epoch_seconds, idempotency_key

_CONDITION = "attribute_not_exists(#pk) OR #exp <= :now"
_NAMES = {"#pk": PK, "#exp": "expiresAt"}


def idempotency_item(record: IdempotencyRecord) -> dict[str, Any]:
    ttl = epoch_seconds(record.expires_at)
    return {
        **idempotency_key(record.scope), "entityType": "IDEMPOTENCY",
        "actorId": record.scope.actor_id, "operation": record.scope.operation,
        "requestHash": record.request_hash, "responseStatus": record.response_status,
        "responseBody": dump_json(record.response_body), "createdAt": record.created_at,
        "expiresAt": record.expires_at, "expiresAtEpoch": ttl, TTL_ATTRIBUTE: ttl,
    }


def idempotency_transact_item(table: DynamoTable, record: IdempotencyRecord,
                              now: str) -> TransactItem:
    """The idempotency Put used inside a post transaction."""
    return TransactItem(table.t_put(idempotency_item(record), condition=_CONDITION,
                                    names=_NAMES, values={":now": now}),
                        ConditionReason.IDEMPOTENCY_EXISTS)


class DynamoIdempotencyStore:
    def __init__(self, table: DynamoTable) -> None:
        self._t = table

    def get(self, scope: IdempotencyScope) -> IdempotencyRecord | None:
        item = self._t.get_item(idempotency_key(scope), consistent=True)
        if item is None:
            return None
        return IdempotencyRecord(scope, item["requestHash"], int(item["responseStatus"]),
                                 json.loads(item["responseBody"]), item["createdAt"],
                                 item["expiresAt"])

    def put_if_absent(self, record: IdempotencyRecord, *, now: str) -> None:
        self._t.put(idempotency_item(record), condition=_CONDITION, names=_NAMES,
                    values={":now": now}, reason=ConditionReason.IDEMPOTENCY_EXISTS)
