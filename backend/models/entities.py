"""Post entities and their invariants (design section 4.3).

``create_root_post`` and ``create_reply`` validate client-supplied values and raise
``SafeError``. ``Post.__post_init__`` re-checks the structural invariants on every
construction (including rehydration from storage) and raises ``ValueError`` for a
programming or data-integrity fault, which callers map to a generic error.

IDs and timestamps are supplied by the caller (ID and clock helpers live elsewhere).
There is deliberately no parent-reply field: a reply always belongs directly to a
root post, and building a reply from a reply is rejected.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from shared.errors import ErrorCode, SafeError

from .validation import (
    Board,
    validate_board,
    validate_content,
    validate_handle,
    validate_internal_id,
    validate_public_id,
    validate_timestamp,
    validate_title,
)


class PostKind(StrEnum):
    ROOT = "root"
    REPLY = "reply"


class PostStatus(StrEnum):
    ACTIVE = "active"


@dataclass(frozen=True, slots=True)
class Post:
    kind: PostKind
    post_id: str
    board_id: Board
    thread_id: str
    user_id: str  # internal only; never serialized publicly
    handle: str
    title: str | None
    content: str
    created_at: str
    updated_at: str
    status: PostStatus = PostStatus.ACTIVE
    thread_title: str | None = None  # internal reply-context snapshot; not public

    def __post_init__(self) -> None:
        kind = PostKind(self.kind)
        object.__setattr__(self, "kind", kind)
        object.__setattr__(self, "board_id", Board(self.board_id))
        object.__setattr__(self, "status", PostStatus(self.status))
        if not self.post_id or not self.thread_id or not self.user_id:
            raise ValueError("post_id, thread_id, and user_id are required")
        if not isinstance(self.content, str) or not self.content:
            raise ValueError("content is required")
        if self.updated_at < self.created_at:
            raise ValueError("updated_at precedes created_at")
        if kind is PostKind.ROOT:
            if self.thread_id != self.post_id:
                raise ValueError("root post thread_id must equal post_id")
            if not isinstance(self.title, str) or not self.title:
                raise ValueError("root post requires a non-null title")
            if self.thread_title is not None:
                raise ValueError("root post has no thread_title snapshot")
        else:
            if self.thread_id == self.post_id:
                raise ValueError("reply thread_id must reference its root post")
            if self.title is not None:
                raise ValueError("reply title must be null")

    @property
    def is_root(self) -> bool:
        return self.kind is PostKind.ROOT


def create_root_post(
    *,
    post_id: str,
    board_id: str,
    user_id: str,
    handle: str,
    title: str,
    content: str,
    created_at: str,
) -> Post:
    """Build a new root post; ``board_id`` activity is checked by the service layer."""
    pid = validate_public_id(post_id, "postId")
    created = validate_timestamp(created_at, "createdAt")
    return Post(
        kind=PostKind.ROOT,
        post_id=pid,
        board_id=validate_board(board_id),
        thread_id=pid,
        user_id=validate_internal_id(user_id, "userId"),
        handle=validate_handle(handle),
        title=validate_title(title),
        content=validate_content(content),
        created_at=created,
        updated_at=created,
    )


def create_reply(
    *,
    root: Post,
    post_id: str,
    user_id: str,
    handle: str,
    content: str,
    created_at: str,
) -> Post:
    """Build a reply to a stored root post. Replying to a reply is rejected."""
    if not root.is_root:
        raise SafeError(
            ErrorCode.ROOT_POST_REQUIRED,
            fields={"postId": f"Reply to the root post using threadId {root.thread_id}."},
        )
    pid = validate_public_id(post_id, "postId")
    if pid == root.post_id:
        raise ValueError("reply post_id must differ from its root post_id")
    created = validate_timestamp(created_at, "createdAt")
    return Post(
        kind=PostKind.REPLY,
        post_id=pid,
        board_id=root.board_id,
        thread_id=root.post_id,
        user_id=validate_internal_id(user_id, "userId"),
        handle=validate_handle(handle),
        title=None,
        content=validate_content(content),
        created_at=created,
        updated_at=created,
        thread_title=root.title,
    )
