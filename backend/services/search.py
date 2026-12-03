"""SearchService: validated, public wrapper over ``SnapshotSearch`` (design 5, 8.2, 8.5).

Validates the keyword (trimmed 2-100), optional board filter, and page size
(default 20, maximum 50), then builds allowlisted results:
``postId, boardId, threadId, handle, title, excerpt, createdAt``. A reply result
has ``title=None`` and an excerpt that starts with ``Reply in "<root title>": ``.
The response always carries ``search:{partial,truncated,reason}``.
"""

from __future__ import annotations

from typing import Any

from models.entities import Post
from models.validation import SEARCH_PAGE, validate_board, validate_keyword, validate_page_limit
from repositories.dynamo.search import SnapshotSearch
from shared.clock import Clock
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError

EXCERPT_MAX = 240
_ELLIPSIS = "..."


def excerpt(post: Post, limit: int = EXCERPT_MAX) -> str:
    text = " ".join(post.content.split())
    if not post.is_root:
        text = f'Reply in "{post.thread_title or ""}": {text}'
    return text if len(text) <= limit else text[:limit - len(_ELLIPSIS)].rstrip() + _ELLIPSIS


def public_result(post: Post, excerpt_chars: int = EXCERPT_MAX) -> dict[str, Any]:
    return {
        "postId": post.post_id,
        "boardId": post.board_id.value,
        "threadId": post.thread_id,
        "handle": post.handle,
        "title": post.title if post.is_root else None,
        "excerpt": excerpt(post, excerpt_chars),
        "createdAt": post.created_at,
    }


class SearchService:
    """``repo`` exposes ``query_term``, ``batch_get_posts`` and ``work``."""

    def __init__(self, repo: Any, keyring: CursorKeyring, *, clock: Clock | None = None) -> None:
        self._search = SnapshotSearch(repo, keyring, clock=clock)

    def search(self, q: Any, *, board_id: Any = None, cursor: Any = None,
               limit: Any = None) -> dict[str, Any]:
        keyword = validate_keyword(q, "q")
        board = None if board_id is None else validate_board(board_id)
        size = validate_page_limit(limit, SEARCH_PAGE)
        if cursor is not None and not isinstance(cursor, str):
            raise SafeError(ErrorCode.INVALID_CURSOR)
        page = self._search.search(keyword, board_id=board, page_size=size, cursor=cursor)
        return {
            "results": [public_result(p) for p in page.posts],
            "page": {"hasMore": page.next_cursor is not None, "nextCursor": page.next_cursor},
            "search": {"partial": page.partial, "truncated": page.truncated,
                       "reason": None if page.reason is None else page.reason.value},
        }
