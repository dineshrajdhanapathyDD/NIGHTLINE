"""PostService and IdempotencyService: root and reply creation (design 3.3, 4.3, 7.5).

* The actor (``userId``, handle) comes only from the server-resolved ``Identity``.
* A reply target is resolved from the stored active root; the reply's board and
  thread are derived from that root, never from the client.
* Idempotency scope is ``(actorId, operation, Idempotency-Key)``. The request
  hash is SHA-256 over canonical JSON (sorted keys, no whitespace) of the
  operation and the normalized request values. The completed public response is
  written in the same transaction as the post.

  - same scope, same hash, unexpired: the original status and body are returned
  - same scope, different hash: 409 ``IDEMPOTENCY_CONFLICT``, nothing written
  - expired records are treated as absent (logical 24 h expiry)

* Repository ``ConditionFailedError`` reasons map to Safe_Errors; a reason is
  never returned to a client.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from models.entities import Post, create_reply, create_root_post
from models.public import public_post
from models.validation import validate_board, validate_content, validate_public_id, validate_title
from repositories.ports import (
    ConditionFailedError,
    ConditionReason,
    IdempotencyRecord,
    IdempotencyScope,
    new_idempotency_record,
)
from services.identity import Identity
from services.tokenize import search_terms
from shared.clock import Clock, SystemClock, now_timestamp
from shared.errors import ErrorCode, SafeError
from shared.ids import new_public_id

from .boards import not_found
from .threads import resolve_active_root, root_required

OP_CREATE_ROOT = "create_root"
OP_CREATE_REPLY = "create_reply"
IDEMPOTENCY_KEY_FIELD = "Idempotency-Key"
_IDEMPOTENCY_KEY = re.compile(r"\A[\x21-\x7e]{16,128}\Z")  # visible ASCII, 16-128


@dataclass(frozen=True, slots=True)
class CreateResult:
    status: int
    body: dict[str, Any]
    replayed: bool = False


def validate_idempotency_key(value: Any) -> str:
    if not isinstance(value, str) or not _IDEMPOTENCY_KEY.fullmatch(value):
        raise SafeError(ErrorCode.VALIDATION_ERROR, fields={
            IDEMPOTENCY_KEY_FIELD: "Required: 16-128 visible ASCII characters."})
    return value


def canonical_request_hash(operation: str, request: Mapping[str, Any]) -> str:
    canonical = json.dumps({"operation": operation, "request": dict(request)}, sort_keys=True,
                           separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _dependency() -> SafeError:
    return SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE, retryable=True)


def _conflict() -> SafeError:
    return SafeError(ErrorCode.IDEMPOTENCY_CONFLICT,
                     fields={IDEMPOTENCY_KEY_FIELD: "Use a new key for a different request."})


class IdempotencyService:
    """Replay and conflict detection over an ``IdempotencyRepository``."""

    def __init__(self, repo: Any) -> None:
        self._repo = repo

    def replay(self, scope: IdempotencyScope, request_hash: str, now: str) -> CreateResult | None:
        """Original result for a matching unexpired record, 409 on mismatch, else None."""
        record: IdempotencyRecord | None = self._repo.get(scope)
        if record is None or record.is_expired(now):
            return None
        if record.request_hash != request_hash:
            raise _conflict()
        return CreateResult(record.response_status, copy.deepcopy(dict(record.response_body)),
                            replayed=True)


def _require_identity(identity: Any) -> Identity:
    if not isinstance(identity, Identity):
        raise SafeError(ErrorCode.UNAUTHENTICATED)
    return identity


def _field(body: Any, name: str) -> Any:
    if not isinstance(body, Mapping):
        raise SafeError(ErrorCode.VALIDATION_ERROR, fields={"body": "Must be a JSON object."})
    return body.get(name)


class PostService:
    """``repo`` implements ``PostRepository``, ``BoardRepository`` and ``IdempotencyRepository``."""

    def __init__(self, repo: Any, *, clock: Clock | None = None,
                 new_id: Callable[[], str] | None = None,
                 random_bytes: Callable[[int], bytes] = os.urandom) -> None:
        self._repo = repo
        self._clock = clock or SystemClock()
        self._new_id = new_id or (lambda: new_public_id(random_bytes))
        self._idempotency = IdempotencyService(repo)

    # ---------------------------------------------------------------- root

    def create_root(self, identity: Any, body: Any, idempotency_key: Any) -> CreateResult:
        actor = _require_identity(identity)
        key = validate_idempotency_key(idempotency_key)
        board_id = validate_board(_field(body, "boardId"))
        title = validate_title(_field(body, "title"))
        content = validate_content(_field(body, "content"))
        scope = IdempotencyScope(actor.user_id, OP_CREATE_ROOT, key)
        request_hash = canonical_request_hash(
            OP_CREATE_ROOT, {"boardId": board_id.value, "title": title, "content": content})
        now = now_timestamp(self._clock)

        replay = self._idempotency.replay(scope, request_hash, now)
        if replay is not None:
            return replay
        board = self._repo.get_board(board_id)
        if board is None or not board.is_active:
            raise not_found("boardId", "Board is not available.")
        post = create_root_post(post_id=self._new_id(), board_id=board_id.value,
                                user_id=actor.user_id, handle=actor.handle, title=title,
                                content=content, created_at=now)
        return self._commit(post, scope, request_hash, now, self._repo.create_root)

    # ---------------------------------------------------------------- reply

    def create_reply(self, identity: Any, root_post_id: Any, body: Any,
                     idempotency_key: Any) -> CreateResult:
        actor = _require_identity(identity)
        key = validate_idempotency_key(idempotency_key)
        target = validate_public_id(root_post_id, "postId")
        content = validate_content(_field(body, "content"))
        scope = IdempotencyScope(actor.user_id, OP_CREATE_REPLY, key)
        request_hash = canonical_request_hash(OP_CREATE_REPLY, {"postId": target, "content": content})
        now = now_timestamp(self._clock)

        replay = self._idempotency.replay(scope, request_hash, now)
        if replay is not None:
            return replay
        root = resolve_active_root(self._repo, target)  # 404 or ROOT_POST_REQUIRED, no write
        reply = create_reply(root=root, post_id=self._new_id(), user_id=actor.user_id,
                             handle=actor.handle, content=content, created_at=now)
        return self._commit(reply, scope, request_hash, now, self._repo.create_reply)

    # ---------------------------------------------------------------- commit

    def _commit(self, post: Post, scope: IdempotencyScope, request_hash: str, now: str,
                write: Callable[..., None]) -> CreateResult:
        response = {"post": public_post(post)}
        record = new_idempotency_record(scope, request_hash=request_hash, response_status=201,
                                        response_body=response, created_at=now)
        try:
            write(post, search_terms=search_terms(post.title, post.content),
                  idempotency=record, now=now)
        except ConditionFailedError as exc:
            reason = exc.reason
        else:
            return CreateResult(201, copy.deepcopy(response))
        if reason is ConditionReason.IDEMPOTENCY_EXISTS:
            # A concurrent request with the same scope committed first: replay it or 409.
            replay = self._idempotency.replay(scope, request_hash, now)
            if replay is not None:
                return replay
            raise _dependency()
        raise map_condition(reason)


def map_condition(reason: ConditionReason) -> SafeError:
    """Safe_Error for a rejected create transaction (nothing was written)."""
    if reason is ConditionReason.BOARD_NOT_ACTIVE:
        return not_found("boardId", "Board is not available.")
    if reason in (ConditionReason.ROOT_NOT_ACTIVE, ConditionReason.REPLY_ASSOCIATION_MISMATCH):
        return not_found("postId", "Post was not found.")
    if reason is ConditionReason.IDEMPOTENCY_EXISTS:
        return _conflict()
    # POST_EXISTS (generated ID collision) or an unexpected reason: retry is safe.
    return _dependency()


__all__ = [
    "CreateResult",
    "IdempotencyService",
    "OP_CREATE_REPLY",
    "OP_CREATE_ROOT",
    "PostService",
    "canonical_request_hash",
    "map_condition",
    "root_required",
    "validate_idempotency_key",
]
