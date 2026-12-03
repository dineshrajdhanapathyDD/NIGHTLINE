"""ThreadService: root/reply invariants and thread pages (design 3.3, 4.3, 8.2).

A thread is read by its root post ID. Supplying a reply ID to a root-only
operation raises ``ROOT_POST_REQUIRED`` (400) whose field guidance names the
reply's public ``threadId``; an unknown or inactive ID is 404. Neither path
writes anything.
"""

from __future__ import annotations

from typing import Any

from models.entities import Post, PostStatus
from models.public import public_post, public_posts
from models.validation import REPLIES_PAGE, validate_page_limit, validate_public_id
from repositories.ports import PostRepository
from shared.cursors import CursorKeyring, CursorScope
from shared.errors import ErrorCode, SafeError

from .boards import decode_position, not_found, page_body

THREAD_CURSOR_KIND = "thread"


def root_required(post: Post, field: str = "postId") -> SafeError:
    return SafeError(ErrorCode.ROOT_POST_REQUIRED,
                     fields={field: f"Use the root post threadId {post.thread_id}."})


def resolve_active_root(repo: PostRepository | Any, post_id: Any, field: str = "postId") -> Post:
    """Strongly consistent lookup of an active root post by public ID.

    Unknown or inactive: 404. A reply ID: ``ROOT_POST_REQUIRED`` naming its threadId.
    """
    pid = validate_public_id(post_id, field)
    post = repo.get_post(pid)
    if post is None or post.status is not PostStatus.ACTIVE:
        raise not_found(field, "Post was not found.")
    if not post.is_root:
        raise root_required(post, field)
    return post


class ThreadService:
    def __init__(self, repo: PostRepository | Any, keyring: CursorKeyring) -> None:
        self._repo = repo
        self._keyring = keyring

    def resolve_root(self, post_id: Any, field: str = "postId") -> Post:
        return resolve_active_root(self._repo, post_id, field)

    @staticmethod
    def replies_scope(root_id: str) -> CursorScope:
        return CursorScope(kind=THREAD_CURSOR_KIND, scope=f"thread:{root_id}", direction="asc")

    def get_thread(self, post_id: Any, *, cursor: Any = None, limit: Any = None) -> dict[str, Any]:
        pid = validate_public_id(post_id, "postId")
        size = validate_page_limit(limit, REPLIES_PAGE)
        scope = self.replies_scope(pid)
        after = decode_position(cursor, scope, self._keyring)
        root = self.resolve_root(pid)
        page = self._repo.list_thread_replies(root.post_id, limit=size, after=after)
        return {"post": public_post(root), "replies": public_posts(page.posts),
                "page": page_body(page, scope, self._keyring)}
