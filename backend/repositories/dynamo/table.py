"""Shared single-table plumbing for the DynamoDB adapter (design 4.2, 4.4, 4.5).

Everything that knows about key strings, index names, attribute encoding, and
DynamoDB error shapes lives here so the per-port modules stay small.

* The table name is injected (from configuration); nothing here hardcodes one.
* Every call goes through ``DynamoTable`` methods, which count work in
  ``WorkCounters``. There is deliberately no method for a full-table read.
* Conditional failures become ``ConditionFailedError`` with a domain reason.
  Other ``ClientError`` values (throttling, transaction conflict, validation)
  propagate unchanged so the caller's generic error mapping applies.
"""

from __future__ import annotations

import json
import math
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
from botocore.exceptions import ClientError

from models.validation import Board
from shared.clock import TIMESTAMP_LENGTH, is_timestamp, parse_timestamp

from ..ports import (
    BATCH_GET_MAX,
    ConditionFailedError,
    ConditionReason,
    IdempotencyScope,
    PagePosition,
    WorkCounters,
)

# --------------------------------------------------------------------------- schema

PK = "PK"
SK = "SK"
GSI1PK, GSI1SK = "GSI1PK", "GSI1SK"
GSI2PK, GSI2SK = "GSI2PK", "GSI2SK"
BOARD_ROOTS_INDEX = "BoardRoots"
THREAD_REPLIES_INDEX = "ThreadReplies"
TTL_ATTRIBUTE = "ttl"

TRANSACT_MAX_ITEMS = 100
_UNPROCESSED_RETRIES = 3
_TABLE_NAME = re.compile(r"\A[A-Za-z0-9_.-]{3,255}\Z")


def user_key(user_id: str) -> dict[str, str]:
    return {PK: f"USER#{user_id}", SK: "PROFILE"}


def handle_key(handle_lower: str) -> dict[str, str]:
    return {PK: f"HANDLE#{handle_lower}", SK: "RESERVATION"}


def session_key(session_id: str) -> dict[str, str]:
    return {PK: f"SESSION#{session_id}", SK: "META"}


def board_pk(board_id: Board) -> str:
    return f"BOARD#{Board(board_id).value}"


def board_key(board_id: Board) -> dict[str, str]:
    return {PK: board_pk(board_id), SK: "META"}


ACTIVITY_PREFIX = "ACTIVITY#"


def activity_key(board_id: Board, created_at: str, post_id: str) -> dict[str, str]:
    return {PK: board_pk(board_id), SK: f"{ACTIVITY_PREFIX}{created_at}#{post_id}"}


def post_key(post_id: str) -> dict[str, str]:
    return {PK: f"POST#{post_id}", SK: "META"}


def thread_pk(root_id: str) -> str:
    return f"THREAD#{root_id}"


def idempotency_key(scope: IdempotencyScope) -> dict[str, str]:
    return {PK: f"IDEM#{scope.actor_id}#{scope.operation}#{scope.key_hash}", SK: "META"}


def rate_key(session_id: str, operation: str, window_start: int) -> dict[str, str]:
    return {PK: f"RATE#{session_id}#{operation}#{window_start}", SK: "COUNTER"}


def ai_health_key() -> dict[str, str]:
    return {PK: "SYSTEM#AI_HEALTH", SK: "STATE"}


def checkpoint_key(job_name: str) -> dict[str, str]:
    return {PK: f"MAINTENANCE#{job_name}", SK: "CHECKPOINT"}


def schema_key() -> dict[str, str]:
    return {PK: "SYSTEM#SCHEMA", SK: "META"}


def sort_position(created_at: str, post_id: str) -> str:
    """Index sort key ``<createdAt>#<postId>`` (fixed-width timestamp first)."""
    return f"{created_at}#{post_id}"


def position_from_sort_key(value: str) -> PagePosition:
    """Inverse of ``sort_position``; raises ValueError on a malformed key."""
    if (not isinstance(value, str) or len(value) <= TIMESTAMP_LENGTH + 1
            or value[TIMESTAMP_LENGTH] != "#"):
        raise ValueError("malformed index sort key")
    return PagePosition(value[:TIMESTAMP_LENGTH], value[TIMESTAMP_LENGTH + 1:])


def epoch_seconds(timestamp: str) -> int:
    """TTL value: epoch seconds (rounded up), never milliseconds or a string."""
    if not is_timestamp(timestamp):
        raise ValueError("expiration must be a fixed-width UTC timestamp")
    return math.ceil(parse_timestamp(timestamp).timestamp())


def dump_json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True, ensure_ascii=False)


# --------------------------------------------------------------------------- errors


class StorageUnavailableError(Exception):
    """A bounded read could not complete (for example, keys left unprocessed
    after bounded retries). Callers map it to a generic, retryable error."""


@dataclass(frozen=True, slots=True)
class TransactItem:
    """One TransactWriteItems entry plus the reason reported if its condition fails.

    ``classify`` may refine the reason from the returned old item (only present
    when the entry requests ``ReturnValuesOnConditionCheckFailure=ALL_OLD``).
    """

    request: Mapping[str, Any]
    reason: ConditionReason
    classify: Callable[[dict[str, Any] | None], ConditionReason] | None = None


# Precedence when several conditions fail together; mirrors the order in which
# the in-memory adapter checks them so both adapters report the same reason.
REASON_PRECEDENCE: tuple[ConditionReason, ...] = (
    ConditionReason.IDEMPOTENCY_EXISTS,
    ConditionReason.USER_EXISTS,
    ConditionReason.SESSION_EXISTS,
    ConditionReason.HANDLE_RESERVED,
    ConditionReason.ROOT_NOT_ACTIVE,
    ConditionReason.REPLY_ASSOCIATION_MISMATCH,
    ConditionReason.POST_EXISTS,
    ConditionReason.BOARD_NOT_ACTIVE,
    ConditionReason.NOT_OWNER,
    ConditionReason.VERSION_MISMATCH,
)


def _error_code(error: ClientError) -> str:
    return error.response.get("Error", {}).get("Code", "")


# --------------------------------------------------------------------------- table


@dataclass
class DynamoTable:
    """A low-level DynamoDB client bound to one injected table name."""

    client: Any
    table_name: str
    work: WorkCounters = field(default_factory=WorkCounters)
    sleep: Callable[[float], None] = time.sleep

    def __post_init__(self) -> None:
        if not isinstance(self.table_name, str) or not _TABLE_NAME.fullmatch(self.table_name):
            raise ValueError("table_name must be a valid DynamoDB table name")

    # ---------------------------------------------------------------- encoding

    _ser = TypeSerializer()
    _de = TypeDeserializer()

    def encode(self, item: Mapping[str, Any]) -> dict[str, Any]:
        return {k: self._ser.serialize(v) for k, v in item.items() if v is not None}

    def decode(self, item: Mapping[str, Any] | None) -> dict[str, Any] | None:
        if item is None:
            return None
        return {k: self._de.deserialize(v) for k, v in item.items()}

    def values(self, values: Mapping[str, Any]) -> dict[str, Any]:
        return {k: self._ser.serialize(v) for k, v in values.items()}

    # ---------------------------------------------------------------- reads

    def get_item(self, key: Mapping[str, str], *, consistent: bool) -> dict[str, Any] | None:
        self.work.get_item += 1
        response = self.client.get_item(TableName=self.table_name, Key=self.encode(key),
                                        ConsistentRead=consistent)
        return self.decode(response.get("Item"))

    def query(self, *, key_condition: str, names: Mapping[str, str], values: Mapping[str, Any],
              limit: int, forward: bool, index: str | None = None,
              projection: str | None = None, consistent: bool = False) -> dict[str, Any]:
        """One bounded Query. Returns decoded ``Items`` and raw ``LastEvaluatedKey``."""
        params: dict[str, Any] = {
            "TableName": self.table_name,
            "KeyConditionExpression": key_condition,
            "ExpressionAttributeNames": dict(names),
            "ExpressionAttributeValues": self.values(values),
            "Limit": limit,
            "ScanIndexForward": forward,
        }
        if index is not None:
            params["IndexName"] = index  # GSI reads are eventually consistent only
        elif consistent:
            params["ConsistentRead"] = True
        if projection is not None:
            params["ProjectionExpression"] = projection
        self.work.query += 1
        response = self.client.query(**params)
        return {"Items": [self.decode(i) for i in response.get("Items", [])],
                "LastEvaluatedKey": response.get("LastEvaluatedKey")}

    def batch_get(self, keys: Sequence[Mapping[str, str]], *,
                  consistent: bool) -> list[dict[str, Any]]:
        """One BatchGetItem of at most 100 distinct keys.

        ``UnprocessedKeys`` are retried at most three times with backoff; each
        retry is a separate counted call. Keys still unprocessed raise
        ``StorageUnavailableError`` rather than silently shortening a result.
        """
        if not keys:
            return []
        if len(keys) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        request: dict[str, Any] = {self.table_name: {
            "Keys": [self.encode(k) for k in keys], "ConsistentRead": consistent}}
        found: list[dict[str, Any]] = []
        for attempt in range(_UNPROCESSED_RETRIES + 1):
            if attempt:
                self.sleep(0.05 * 2 ** (attempt - 1))
            self.work.batch_get += 1
            self.work.batch_get_keys += len(request[self.table_name]["Keys"])
            response = self.client.batch_get_item(RequestItems=request)
            found.extend(self.decode(i) for i in response.get("Responses", {}).get(self.table_name, []))
            unprocessed = response.get("UnprocessedKeys", {}).get(self.table_name)
            if not unprocessed or not unprocessed.get("Keys"):
                return found
            request = {self.table_name: unprocessed}
        raise StorageUnavailableError("batch read left keys unprocessed")

    # ---------------------------------------------------------------- writes

    def put(self, item: Mapping[str, Any], *, condition: str | None = None,
            names: Mapping[str, str] | None = None, values: Mapping[str, Any] | None = None,
            reason: ConditionReason | None = None) -> bool:
        """Single conditional PutItem. Returns False on a failed condition when
        ``reason`` is None; otherwise raises ``ConditionFailedError(reason)``."""
        params: dict[str, Any] = {"TableName": self.table_name, "Item": self.encode(item)}
        self._add_condition(params, condition, names, values)
        return self._single_write(self.client.put_item, params, reason)

    def update(self, key: Mapping[str, str], *, update: str, names: Mapping[str, str],
               values: Mapping[str, Any], condition: str | None = None,
               reason: ConditionReason | None = None,
               return_values: str | None = None) -> dict[str, Any] | None:
        params: dict[str, Any] = {
            "TableName": self.table_name, "Key": self.encode(key), "UpdateExpression": update}
        self._add_condition(params, condition, names, values)
        if return_values is not None:
            params["ReturnValues"] = return_values
        self.work.write += 1
        try:
            response = self.client.update_item(**params)
        except ClientError as error:
            if reason is not None and _error_code(error) == "ConditionalCheckFailedException":
                raise ConditionFailedError(reason) from None
            raise
        return self.decode(response.get("Attributes"))

    def delete(self, key: Mapping[str, str], *, condition: str, names: Mapping[str, str],
               values: Mapping[str, Any]) -> tuple[bool, dict[str, Any] | None]:
        """Conditional DeleteItem. Returns ``(deleted, old_item_on_failure)``."""
        params: dict[str, Any] = {"TableName": self.table_name, "Key": self.encode(key),
                                  "ReturnValuesOnConditionCheckFailure": "ALL_OLD"}
        self._add_condition(params, condition, names, values)
        self.work.write += 1
        try:
            self.client.delete_item(**params)
        except ClientError as error:
            if _error_code(error) == "ConditionalCheckFailedException":
                return False, self.decode(error.response.get("Item"))
            raise
        return True, None

    def transact(self, items: Sequence[TransactItem]) -> None:
        """One TransactWriteItems call of at most 100 entries.

        On ``TransactionCanceledException`` the per-entry cancellation reasons
        are mapped to the highest-precedence ``ConditionReason``. A cancellation
        with no failed condition (for example ``TransactionConflict``) is
        re-raised unchanged because it is retryable, not a domain conflict.
        """
        if not items or len(items) > TRANSACT_MAX_ITEMS:
            raise ValueError(f"a transaction needs 1 to {TRANSACT_MAX_ITEMS} items")
        self.work.transact_write += 1
        try:
            self.client.transact_write_items(TransactItems=[dict(i.request) for i in items])
        except ClientError as error:
            if _error_code(error) != "TransactionCanceledException":
                raise
            reasons = error.response.get("CancellationReasons") or []
            failed: list[ConditionReason] = []
            for entry, outcome in zip(items, reasons):
                if outcome.get("Code") != "ConditionalCheckFailed":
                    continue
                old = self.decode(outcome.get("Item"))
                failed.append(entry.classify(old) if entry.classify else entry.reason)
            if not failed:
                raise
            raise ConditionFailedError(min(failed, key=REASON_PRECEDENCE.index)) from None

    # ---------------------------------------------------------------- transact builders

    def t_put(self, item: Mapping[str, Any], *, condition: str, names: Mapping[str, str],
              values: Mapping[str, Any] | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"TableName": self.table_name, "Item": self.encode(item)}
        self._add_condition(body, condition, names, values)
        return {"Put": body}

    def t_update(self, key: Mapping[str, str], *, update: str, condition: str,
                 names: Mapping[str, str], values: Mapping[str, Any]) -> dict[str, Any]:
        body: dict[str, Any] = {"TableName": self.table_name, "Key": self.encode(key),
                                "UpdateExpression": update}
        self._add_condition(body, condition, names, values)
        return {"Update": body}

    def t_check(self, key: Mapping[str, str], *, condition: str, names: Mapping[str, str],
                values: Mapping[str, Any] | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"TableName": self.table_name, "Key": self.encode(key),
                                "ReturnValuesOnConditionCheckFailure": "ALL_OLD"}
        self._add_condition(body, condition, names, values)
        return {"ConditionCheck": body}

    def t_delete(self, key: Mapping[str, str], *, condition: str, names: Mapping[str, str],
                 values: Mapping[str, Any] | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"TableName": self.table_name, "Key": self.encode(key),
                                "ReturnValuesOnConditionCheckFailure": "ALL_OLD"}
        self._add_condition(body, condition, names, values)
        return {"Delete": body}

    # ---------------------------------------------------------------- helpers

    def _add_condition(self, params: dict[str, Any], condition: str | None,
                       names: Mapping[str, str] | None, values: Mapping[str, Any] | None) -> None:
        if condition is not None:
            params["ConditionExpression"] = condition
        if names:
            params["ExpressionAttributeNames"] = dict(names)
        if values:
            params["ExpressionAttributeValues"] = self.values(values)

    def _single_write(self, call: Callable[..., Any], params: dict[str, Any],
                      reason: ConditionReason | None) -> bool:
        self.work.write += 1
        try:
            call(**params)
        except ClientError as error:
            if _error_code(error) != "ConditionalCheckFailedException":
                raise
            if reason is not None:
                raise ConditionFailedError(reason) from None
            return False
        return True
