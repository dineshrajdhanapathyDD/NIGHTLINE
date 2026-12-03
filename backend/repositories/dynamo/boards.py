"""Board, Status, and Maintenance ports over the single table
(design 4.4 AP01-AP03, AP19, AP25-AP26; 4.6 counters).

Counters are maintained by the post transactions (``ADD``); this module reads
them, seeds initialized zero counters, and applies version-conditioned repairs.
"""

from __future__ import annotations

import json
from typing import Any, Sequence

from models.entities import Post, PostKind
from models.validation import Board

from ..ports import (
    ACTIVITY_QUERY_MAX,
    BATCH_GET_MAX,
    ActivityRef,
    AiHealth,
    BoardCounters,
    BoardRecord,
    Checkpoint,
    ConditionFailedError,
    ConditionReason,
    SearchTerm,
)
from .table import (
    ACTIVITY_PREFIX,
    PK,
    SK,
    DynamoTable,
    ai_health_key,
    board_key,
    board_pk,
    checkpoint_key,
    dump_json,
    schema_key,
)


def _board(item: dict[str, Any]) -> BoardRecord:
    return BoardRecord(item["boardId"], item["name"], item["description"], item["status"],
                       item["createdAt"], int(item.get("threadCount", 0)),
                       int(item.get("messageCount", 0)), int(item.get("counterVersion", 0)))


class DynamoBoardStore:
    """BoardRepository and StatusRepository."""

    def __init__(self, table: DynamoTable) -> None:
        self._t = table

    def get_boards(self, board_ids: Sequence[Board]) -> list[BoardRecord]:
        ids = [Board(b) for b in board_ids]
        if len(ids) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        unique = list(dict.fromkeys(ids))  # BatchGetItem rejects duplicate keys
        found = {Board(i["boardId"]): _board(i)
                 for i in self._t.batch_get([board_key(b) for b in unique], consistent=False)}
        return [found[b] for b in ids if b in found]

    def get_board(self, board_id: Board) -> BoardRecord | None:
        item = self._t.get_item(board_key(Board(board_id)), consistent=False)
        return None if item is None else _board(item)

    def latest_activity(self, board_id: Board, limit: int = 1) -> list[ActivityRef]:
        if isinstance(limit, bool) or not isinstance(limit, int) \
                or not 1 <= limit <= ACTIVITY_QUERY_MAX:
            raise ValueError(f"limit must be an integer from 1 to {ACTIVITY_QUERY_MAX}")
        result = self._t.query(key_condition="#pk = :pk AND begins_with(#sk, :prefix)",
                               names={"#pk": PK, "#sk": SK},
                               values={":pk": board_pk(board_id), ":prefix": ACTIVITY_PREFIX},
                               limit=limit, forward=False)
        return [ActivityRef(i["boardId"], i["postId"], i["threadId"], PostKind(i["kind"]),
                            i["handle"], i["threadTitle"], i["createdAt"])
                for i in result["Items"]]

    # ---------------------------------------------------------------- status

    def get_board_counters(self, board_ids: Sequence[Board]) -> dict[Board, BoardCounters | None]:
        found = {b.board_id: b for b in self.get_boards(board_ids)}
        result: dict[Board, BoardCounters | None] = {}
        for board_id in (Board(b) for b in board_ids):
            board = found.get(board_id)
            result[board_id] = None if board is None else BoardCounters(
                board.board_id, board.thread_count, board.message_count, board.counter_version)
        return result

    def get_ai_health(self) -> AiHealth | None:
        item = self._t.get_item(ai_health_key(), consistent=False)
        if item is None:
            return None
        return AiHealth(item["status"], item["checkedAt"], item.get("reason"))

    def put_ai_health(self, health: AiHealth) -> None:
        self._t.put({**ai_health_key(), "entityType": "AI_HEALTH", "status": health.status,
                     "checkedAt": health.checked_at, "reason": health.reason})


class DynamoMaintenanceStore:
    """MaintenanceRepository. ``seed_post`` delegates to the post store's
    normal create path, supplied by the composite repository."""

    def __init__(self, table: DynamoTable) -> None:
        self._t = table

    def seed_board(self, board: BoardRecord) -> bool:
        return self._t.put({
            **board_key(board.board_id), "entityType": "BOARD", "boardId": board.board_id.value,
            "name": board.name, "description": board.description, "status": board.status,
            "createdAt": board.created_at, "threadCount": board.thread_count,
            "messageCount": board.message_count, "counterVersion": board.counter_version,
        }, condition="attribute_not_exists(#pk)", names={"#pk": PK})

    def seed_post(self, post: Post, *, search_terms: Sequence[SearchTerm] = (),
                  now: str) -> bool:
        create = self.create_root if post.is_root else self.create_reply  # type: ignore[attr-defined]
        try:
            create(post, search_terms=search_terms, now=now)
        except ConditionFailedError as error:
            if error.reason is ConditionReason.POST_EXISTS:
                return False
            raise
        return True

    def repair_board_counters(self, board_id: Board, *, thread_count: int,
                              message_count: int, expected_version: int) -> None:
        self._t.update(
            board_key(Board(board_id)),
            update="SET #threads = :threads, #messages = :messages, #version = :next",
            condition="#version = :expected",
            names={"#threads": "threadCount", "#messages": "messageCount",
                   "#version": "counterVersion"},
            values={":threads": thread_count, ":messages": message_count,
                    ":next": expected_version + 1, ":expected": expected_version},
            reason=ConditionReason.VERSION_MISMATCH)

    def get_checkpoint(self, job_name: str) -> Checkpoint | None:
        item = self._t.get_item(checkpoint_key(job_name), consistent=True)
        if item is None:
            return None
        return Checkpoint(job_name, json.loads(item["position"]), item["updatedAt"],
                          int(item["version"]))

    def put_checkpoint(self, checkpoint: Checkpoint, *, expected_version: int | None) -> Checkpoint:
        saved = Checkpoint(checkpoint.job_name, checkpoint.position, checkpoint.updated_at,
                           (expected_version or 0) + 1)
        if expected_version is None:
            condition, names, values = "attribute_not_exists(#pk)", {"#pk": PK}, None
        else:
            condition, names = "#version = :expected", {"#version": "version"}
            values = {":expected": expected_version}
        self._t.put({**checkpoint_key(checkpoint.job_name), "entityType": "CHECKPOINT",
                     "position": dump_json(checkpoint.position),
                     "updatedAt": checkpoint.updated_at, "version": saved.version},
                    condition=condition, names=names, values=values,
                    reason=ConditionReason.VERSION_MISMATCH)
        return saved

    def get_schema_version(self) -> int | None:
        item = self._t.get_item(schema_key(), consistent=True)
        return None if item is None else int(item["schemaVersion"])

    def put_schema_version(self, version: int, *, now: str) -> None:
        self._t.put({**schema_key(), "entityType": "SCHEMA", "schemaVersion": version,
                     "updatedAt": now})
