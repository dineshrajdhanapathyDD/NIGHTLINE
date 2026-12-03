"""BoardService: board metadata, verified counters, latest activity, root pages.

Design 3.3, 4.3 (Board public model), 4.4 AP01-AP04, and 8.2.

* ``list_boards``: one BatchGet for the five boards plus one bounded activity
  Query per board. A metric that cannot be read or verified is ``None`` and is
  named in ``unavailable`` (``<boardId>.<metric>``); it is never turned into 0.
  A board whose metadata record is missing is omitted and listed as ``<boardId>``.
  Inactive boards are not public and are omitted without an unavailable entry.
* ``get_board``: one active board, else 404.
* ``list_roots``: active roots ``createdAt DESC, postId DESC`` with an opaque
  signed cursor scoped to the board (default 20, maximum 50).
"""

from __future__ import annotations

from typing import Any

from models.public import public_posts
from models.validation import ROOTS_PAGE, Board, validate_board, validate_page_limit
from repositories.ports import BoardRecord, BoardRepository, PagePosition, PostPage, PostRepository
from shared.cursors import CursorKeyring, CursorScope, decode_cursor, encode_cursor
from shared.errors import ErrorCode, SafeError

BOARD_CURSOR_KIND = "board"
METRICS = ("threadCount", "messageCount", "latestActivityAt")


# --------------------------------------------------------------------------- paging helpers


def decode_position(cursor: Any, scope: CursorScope, keyring: CursorKeyring) -> PagePosition | None:
    """``None`` for the first page; any malformed or mismatched cursor is ``INVALID_CURSOR``."""
    if cursor is None:
        return None
    value = decode_cursor(cursor, scope, keyring)
    try:
        return PagePosition.from_cursor(value)
    except ValueError:
        raise SafeError(ErrorCode.INVALID_CURSOR) from None


def page_body(page: PostPage, scope: CursorScope, keyring: CursorKeyring) -> dict[str, Any]:
    next_cursor = (None if page.next_position is None
                   else encode_cursor(page.next_position.to_cursor(), scope, keyring))
    return {"hasMore": next_cursor is not None, "nextCursor": next_cursor}


def not_found(field: str | None = None, guidance: str | None = None) -> SafeError:
    return SafeError(ErrorCode.NOT_FOUND, fields={field: guidance} if field and guidance else None)


def _verified_count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


# --------------------------------------------------------------------------- service


class BoardService:
    """``repo`` implements ``BoardRepository`` and ``PostRepository``."""

    def __init__(self, repo: BoardRepository | PostRepository | Any, keyring: CursorKeyring) -> None:
        self._repo = repo
        self._keyring = keyring

    # ---------------------------------------------------------------- boards

    def _public_board(self, board: BoardRecord) -> tuple[dict[str, Any], list[str]]:
        unavailable: list[str] = []
        threads = _verified_count(board.thread_count)
        messages = _verified_count(board.message_count)
        if threads is None:
            unavailable.append(f"{board.board_id.value}.threadCount")
        if messages is None:
            unavailable.append(f"{board.board_id.value}.messageCount")
        latest: str | None
        try:
            activity = self._repo.latest_activity(board.board_id, 1)
        except Exception:  # an unreadable metric is reported, not fabricated
            latest = None
            unavailable.append(f"{board.board_id.value}.latestActivityAt")
        else:
            latest = activity[0].created_at if activity else None
            # Messages exist but no activity reference: the value cannot be verified.
            if latest is None and messages != 0:
                unavailable.append(f"{board.board_id.value}.latestActivityAt")
        return ({
            "boardId": board.board_id.value,
            "name": board.name,
            "description": board.description,
            "threadCount": threads,
            "messageCount": messages,
            "latestActivityAt": latest,
        }, unavailable)

    def list_boards(self) -> dict[str, Any]:
        ids = list(Board)
        records = {b.board_id: b for b in self._repo.get_boards(ids)}
        boards: list[dict[str, Any]] = []
        unavailable: list[str] = []
        for board_id in ids:
            record = records.get(board_id)
            if record is None:
                unavailable.append(board_id.value)
                continue
            if not record.is_active:
                continue
            public, missing = self._public_board(record)
            boards.append(public)
            unavailable.extend(missing)
        return {"boards": boards, "unavailable": unavailable}

    def _active_board(self, board_id: Board) -> BoardRecord:
        record = self._repo.get_board(board_id)
        if record is None or not record.is_active:
            raise not_found("boardId", "Board is not available.")
        return record

    def get_board(self, board_id: Any) -> dict[str, Any]:
        board = validate_board(board_id)
        public, unavailable = self._public_board(self._active_board(board))
        return {"board": public, "unavailable": unavailable}

    # ---------------------------------------------------------------- roots

    @staticmethod
    def roots_scope(board_id: Board) -> CursorScope:
        return CursorScope(kind=BOARD_CURSOR_KIND, scope=f"board:{board_id.value}", direction="desc")

    def list_roots(self, board_id: Any, *, cursor: Any = None, limit: Any = None) -> dict[str, Any]:
        board = validate_board(board_id)
        size = validate_page_limit(limit, ROOTS_PAGE)
        scope = self.roots_scope(board)
        after = decode_position(cursor, scope, self._keyring)
        self._active_board(board)
        page = self._repo.list_board_roots(board, limit=size, after=after)
        return {"posts": public_posts(page.posts), "page": page_body(page, scope, self._keyring)}
