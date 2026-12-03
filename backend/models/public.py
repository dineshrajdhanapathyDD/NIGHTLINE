"""Allowlisted public serializers (design section 8.1).

Serializers build a new dict from named attributes. They never copy an entity's
``__dict__`` or a storage item, so ``userId``, session data, internal keys, and
internal snapshots such as ``thread_title`` cannot leak.
"""

from __future__ import annotations

from typing import Iterable

from .entities import Post

PUBLIC_POST_FIELDS: tuple[str, ...] = (
    "postId",
    "boardId",
    "threadId",
    "handle",
    "title",
    "content",
    "createdAt",
    "updatedAt",
    "status",
)


def public_post(post: Post) -> dict[str, object]:
    return {
        "postId": post.post_id,
        "boardId": post.board_id.value,
        "threadId": post.thread_id,
        "handle": post.handle,
        "title": post.title,
        "content": post.content,
        "createdAt": post.created_at,
        "updatedAt": post.updated_at,
        "status": post.status.value,
    }


def public_posts(posts: Iterable[Post]) -> list[dict[str, object]]:
    return [public_post(p) for p in posts]
