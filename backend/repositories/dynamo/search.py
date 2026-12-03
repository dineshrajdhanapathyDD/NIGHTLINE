"""Bounded lexical search: token entries, term Queries, and snapshot paging.

Design 4.2 (TERM# keys), 4.4 AP09/AP24, and 5.1-5.5.

Storage (DynamoDB adapter):

* Global entry ``PK=TERM#<token>``, board entry ``PK=TERM#<token>#BOARD#<boardId>``,
  both with ``SK=<createdAt>#<postId>``. ``search_entry_items`` builds the Puts
  that join the post's TransactWriteItems (at most 2 x 24 = 48 per post).
* ``DynamoSearchStore.query_term`` is one descending Query, ``Limit <= 150``.

Search over any adapter that implements ``SearchRepository`` and
``PostRepository`` (``SnapshotSearch``):

* First page: at most three term Queries (150 entries each, so at most 450
  inspected entries), bounded AND across the inspected windows, integer score
  ``20*matched + sum(8*min(title,3) + min(content,5))``, order
  ``score DESC, createdAt DESC, postId DESC``, snapshot of at most 60
  candidates signed into a 15-minute cursor scoped by query hash and board.
* Every page: at most one strongly consistent BatchGet of at most the page
  size (maximum 50). Later pages perform zero term Queries.
* A missing, inactive, wrong-board, or stale (index timestamp no longer
  matches) candidate is excluded but still consumes its snapshot position.
* ``partial`` and ``truncated`` are independent; ``reason`` uses design 5.4 codes.
"""

from __future__ import annotations

import base64
import binascii
import re
import struct
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
from typing import Any, Protocol, Sequence

from models.entities import Post, PostStatus
from models.validation import SEARCH_PAGE, Board
from services.tokenize import QueryTerms, query_terms
from shared.clock import Clock, SystemClock, format_timestamp, from_epoch_ms, parse_timestamp, to_epoch_ms
from shared.cursors import CursorKeyring, CursorScope, decode_cursor, encode_cursor, query_hash
from shared.errors import ErrorCode, SafeError
from shared.ids import PUBLIC_ID_BYTES, id_from_bytes, id_to_bytes

from ..ports import (
    BATCH_GET_MAX,
    MAX_SEARCH_TERMS_PER_POST,
    TERM_QUERY_MAX,
    ConditionReason,
    SearchEntry,
    SearchEntryKey,
    SearchTerm,
    TermWindow,
    WorkCounters,
)
from .table import PK, SK, DynamoTable, TransactItem, post_key, sort_position

SNAPSHOT_MAX = 60
SEARCH_CURSOR_TTL = timedelta(minutes=15)
SEARCH_CURSOR_KIND = "search"
SEARCH_VERSION = 1

_TOKEN_KEY = re.compile(r"\A[a-z0-9]{2,24}\Z")
_BOARDS: tuple[Board, ...] = tuple(Board)
# postId (16 bytes) | board ordinal (1) | score (2) | createdAt epoch ms (8)
_CANDIDATE = struct.Struct(">16sBHQ")


# --------------------------------------------------------------------------- storage


def term_pk(token: str, board_id: Board | None = None) -> str:
    if not isinstance(token, str) or not _TOKEN_KEY.match(token):
        raise ValueError("search token must be 2-24 characters of [a-z0-9]")
    return f"TERM#{token}" if board_id is None else f"TERM#{token}#BOARD#{Board(board_id).value}"


def search_entry_items(table: DynamoTable, post: Post,
                       terms: tuple[SearchTerm, ...]) -> list[TransactItem]:
    """Global and board-scoped entry Puts for one new post (AP24)."""
    if len(terms) > MAX_SEARCH_TERMS_PER_POST:
        raise ValueError(f"at most {MAX_SEARCH_TERMS_PER_POST} search terms per post")
    sk = sort_position(post.created_at, post.post_id)
    items: list[TransactItem] = []
    for term in terms:
        for scope in (None, post.board_id):
            item = {PK: term_pk(term.token, scope), SK: sk, "entityType": "SEARCH_ENTRY",
                    "token": term.token, "postId": post.post_id,
                    "boardId": post.board_id.value, "threadId": post.thread_id,
                    "createdAt": post.created_at, "titleCount": term.title_count,
                    "contentCount": term.content_count, "searchVersion": SEARCH_VERSION}
            items.append(TransactItem(
                table.t_put(item, condition="attribute_not_exists(#pk)", names={"#pk": PK}),
                ConditionReason.POST_EXISTS))
    return items


def _entry_from_item(item: dict[str, Any]) -> SearchEntry:
    return SearchEntry(token=item["token"], post_id=item["postId"], board_id=Board(item["boardId"]),
                       thread_id=item["threadId"], created_at=item["createdAt"],
                       title_count=int(item["titleCount"]),
                       content_count=int(item["contentCount"]),
                       search_version=int(item.get("searchVersion", SEARCH_VERSION)))


class DynamoSearchStore:
    _t: DynamoTable

    def query_term(self, token: str, *, board_id: Board | None = None,
                   limit: int = TERM_QUERY_MAX) -> TermWindow:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= TERM_QUERY_MAX:
            raise ValueError(f"limit must be an integer from 1 to {TERM_QUERY_MAX}")
        result = self._t.query(key_condition="#pk = :pk", names={"#pk": PK},
                               values={":pk": term_pk(token, board_id)},
                               limit=limit, forward=False)
        items = result["Items"][:limit]
        self._t.work.entries_inspected += len(items)
        # A continuation after a full window means older entries may exist.
        return TermWindow(tuple(_entry_from_item(i) for i in items),
                          result["LastEvaluatedKey"] is not None)

    # ---------------------------------------------------------------- maintenance (AP25)

    def get_search_tokens(self, post_ids: Sequence[str]) -> dict[str, tuple[str, ...]]:
        unique = list(dict.fromkeys(post_ids))
        if len(unique) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        items = self._t.batch_get([post_key(pid) for pid in unique], consistent=True)
        return {i["postId"]: tuple(i.get("searchTokens") or ()) for i in items}

    def get_search_entries(self, keys: Sequence[SearchEntryKey]) -> dict[SearchEntryKey, SearchEntry]:
        unique = list(dict.fromkeys(keys))
        if len(unique) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        by_key = {(term_pk(k.token, k.board_id), sort_position(k.created_at, k.post_id)): k
                  for k in unique}
        items = self._t.batch_get([{PK: pk, SK: sk} for pk, sk in by_key], consistent=True)
        return {by_key[(i[PK], i[SK])]: _entry_from_item(i) for i in items
                if (i.get(PK), i.get(SK)) in by_key}

    def put_search_entry(self, key: SearchEntryKey, entry: SearchEntry) -> bool:
        if (entry.token, entry.post_id, entry.created_at) != (key.token, key.post_id, key.created_at):
            raise ValueError("entry does not match its key")
        item = {PK: term_pk(key.token, key.board_id), SK: sort_position(key.created_at, key.post_id),
                "entityType": "SEARCH_ENTRY", "token": entry.token, "postId": entry.post_id,
                "boardId": entry.board_id.value, "threadId": entry.thread_id,
                "createdAt": entry.created_at, "titleCount": entry.title_count,
                "contentCount": entry.content_count, "searchVersion": entry.search_version}
        return self._t.put(item, condition="attribute_not_exists(#pk) OR #pid = :pid",
                           names={"#pk": PK, "#pid": "postId"}, values={":pid": key.post_id})

    def delete_search_entry(self, key: SearchEntryKey) -> bool:
        deleted, _ = self._t.delete(
            {PK: term_pk(key.token, key.board_id), SK: sort_position(key.created_at, key.post_id)},
            condition="#pid = :pid", names={"#pid": "postId"}, values={":pid": key.post_id})
        return deleted


# --------------------------------------------------------------------------- search


class SearchReason(StrEnum):
    WORK_BOUND_REACHED = "WORK_BOUND_REACHED"
    QUERY_TERM_BOUND_REACHED = "QUERY_TERM_BOUND_REACHED"
    MULTIPLE_WORK_BOUNDS_REACHED = "MULTIPLE_WORK_BOUNDS_REACHED"
    RESULT_BOUND_REACHED = "RESULT_BOUND_REACHED"
    MULTIPLE_SEARCH_BOUNDS_REACHED = "MULTIPLE_SEARCH_BOUNDS_REACHED"


_PARTIAL_REASONS = frozenset({SearchReason.WORK_BOUND_REACHED,
                              SearchReason.QUERY_TERM_BOUND_REACHED,
                              SearchReason.MULTIPLE_WORK_BOUNDS_REACHED})


class SearchablePosts(Protocol):
    work: WorkCounters

    def query_term(self, token: str, *, board_id: Board | None = None,
                   limit: int = TERM_QUERY_MAX) -> TermWindow: ...

    def batch_get_posts(self, post_ids: Sequence[str]) -> dict[str, Post]: ...


@dataclass(frozen=True, slots=True)
class Candidate:
    post_id: str
    board_id: Board
    score: int
    created_at: str

    @property
    def order_key(self) -> tuple[int, str, str]:
        return (self.score, self.created_at, self.post_id)


@dataclass(frozen=True, slots=True)
class SearchPage:
    posts: tuple[Post, ...]
    next_cursor: str | None
    terms: tuple[str, ...]
    partial: bool
    truncated: bool
    reason: SearchReason | None
    no_searchable_terms: bool = False


def score_candidate(entries: Sequence[SearchEntry]) -> int:
    """Design 5.2: 20 per matched term + 8 x title (cap 3) + content (cap 5)."""
    return sum(20 + 8 * min(e.title_count, 3) + min(e.content_count, 5) for e in entries)


def order_candidates(candidates: Sequence[Candidate]) -> list[Candidate]:
    """``score DESC, createdAt DESC, postId DESC`` (a total order)."""
    return sorted(candidates, key=lambda c: c.order_key, reverse=True)


def encode_snapshot(candidates: Sequence[Candidate]) -> str:
    raw = b"".join(_CANDIDATE.pack(id_to_bytes(c.post_id), _BOARDS.index(c.board_id), c.score,
                                   to_epoch_ms(parse_timestamp(c.created_at)))
                   for c in candidates)
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def decode_snapshot(text: str) -> list[Candidate]:
    """Inverse of ``encode_snapshot``; raises ValueError on any malformed input."""
    if not isinstance(text, str) or not text:
        raise ValueError("empty snapshot")
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (binascii.Error, ValueError):
        raise ValueError("bad snapshot encoding") from None
    if len(raw) % _CANDIDATE.size or not 0 < len(raw) // _CANDIDATE.size <= SNAPSHOT_MAX:
        raise ValueError("bad snapshot length")
    out = []
    for pid, ordinal, score, ms in _CANDIDATE.iter_unpack(raw):
        if ordinal >= len(_BOARDS) or len(pid) != PUBLIC_ID_BYTES:
            raise ValueError("bad snapshot entry")
        out.append(Candidate(id_from_bytes(pid), _BOARDS[ordinal], score,
                             format_timestamp(from_epoch_ms(ms))))
    return out


def _invalid_cursor() -> SafeError:
    return SafeError(ErrorCode.INVALID_CURSOR)


class SnapshotSearch:
    """Bounded search with a signed candidate snapshot (design 5.2-5.5)."""

    def __init__(self, repo: SearchablePosts, keyring: CursorKeyring, *,
                 clock: Clock | None = None) -> None:
        self._repo = repo
        self._keyring = keyring
        self._clock = clock or SystemClock()

    @staticmethod
    def _scope(query: QueryTerms, board_id: Board | None) -> CursorScope:
        board = "ALL" if board_id is None else board_id.value
        return CursorScope(kind=SEARCH_CURSOR_KIND, scope=f"search:{board}",
                           query_hash=query_hash(" ".join(query.terms),
                                                 "omitted" if query.omitted else "", board))

    def search(self, keyword: str, *, board_id: Board | None = None,
               page_size: int = SEARCH_PAGE.default, cursor: str | None = None) -> SearchPage:
        if (isinstance(page_size, bool) or not isinstance(page_size, int)
                or not 1 <= page_size <= SEARCH_PAGE.maximum):
            raise ValueError(f"page_size must be an integer from 1 to {SEARCH_PAGE.maximum}")
        board = None if board_id is None else Board(board_id)
        query = query_terms(keyword)
        if cursor is not None:
            return self._later_page(query, board, page_size, cursor)
        if query.is_empty:
            # No searchable terms: a normal empty page, no Query, no hydration.
            return SearchPage((), None, (), False, False, None, no_searchable_terms=True)
        return self._first_page(query, board, page_size)

    # ---------------------------------------------------------------- first page

    def _first_page(self, query: QueryTerms, board: Board | None, page_size: int) -> SearchPage:
        windows = [self._repo.query_term(t, board_id=board, limit=TERM_QUERY_MAX)
                   for t in query.terms]
        matched: dict[str, list[SearchEntry]] | None = None
        for window in windows:
            by_post = {e.post_id: e for e in window.entries}
            if matched is None:
                matched = {pid: [e] for pid, e in by_post.items()}
            else:
                matched = {pid: [*es, by_post[pid]] for pid, es in matched.items() if pid in by_post}
        candidates = order_candidates([
            Candidate(pid, es[0].board_id, score_candidate(es), es[0].created_at)
            for pid, es in (matched or {}).items()])

        work_bound = any(w.has_more for w in windows)
        if work_bound and query.omitted:
            partial_reason: SearchReason | None = SearchReason.MULTIPLE_WORK_BOUNDS_REACHED
        elif work_bound:
            partial_reason = SearchReason.WORK_BOUND_REACHED
        elif query.omitted:
            partial_reason = SearchReason.QUERY_TERM_BOUND_REACHED
        else:
            partial_reason = None
        truncated = len(candidates) > SNAPSHOT_MAX
        snapshot = candidates[:SNAPSHOT_MAX]
        return self._page(query, board, snapshot, 0, page_size, partial_reason, truncated)

    # ---------------------------------------------------------------- later pages

    def _later_page(self, query: QueryTerms, board: Board | None, page_size: int,
                    cursor: str) -> SearchPage:
        if query.is_empty:
            raise _invalid_cursor()
        position = decode_cursor(cursor, self._scope(query, board), self._keyring,
                                 clock=self._clock)
        try:
            if not isinstance(position, dict) or set(position) != {"c", "o", "w", "t"}:
                raise ValueError("bad position")
            snapshot = decode_snapshot(position["c"])
            offset, truncated, partial = position["o"], position["t"], position["w"]
            if (isinstance(offset, bool) or not isinstance(offset, int)
                    or not 0 < offset < len(snapshot) or not isinstance(truncated, bool)):
                raise ValueError("bad position")
            partial_reason = None if partial is None else SearchReason(partial)
            if partial_reason is not None and partial_reason not in _PARTIAL_REASONS:
                raise ValueError("bad position")
        except (ValueError, TypeError, OverflowError):
            raise _invalid_cursor() from None
        return self._page(query, board, snapshot, offset, page_size, partial_reason, truncated)

    # ---------------------------------------------------------------- hydration

    def _page(self, query: QueryTerms, board: Board | None, snapshot: list[Candidate],
              offset: int, page_size: int, partial_reason: SearchReason | None,
              truncated: bool) -> SearchPage:
        window = snapshot[offset:offset + page_size]
        found = self._repo.batch_get_posts([c.post_id for c in window]) if window else {}
        posts = tuple(found[c.post_id] for c in window if self._current(found.get(c.post_id), c, board))
        next_offset = offset + len(window)
        next_cursor = None
        if next_offset < len(snapshot):
            position = {"c": encode_snapshot(snapshot), "o": next_offset,
                        "w": None if partial_reason is None else partial_reason.value,
                        "t": truncated}
            next_cursor = encode_cursor(position, self._scope(query, board), self._keyring,
                                        ttl=SEARCH_CURSOR_TTL, clock=self._clock)
        partial = partial_reason is not None
        if partial and truncated:
            reason: SearchReason | None = SearchReason.MULTIPLE_SEARCH_BOUNDS_REACHED
        elif truncated:
            reason = SearchReason.RESULT_BOUND_REACHED
        else:
            reason = partial_reason
        return SearchPage(posts, next_cursor, query.terms, partial, truncated, reason)

    @staticmethod
    def _current(post: Post | None, candidate: Candidate, board: Board | None) -> bool:
        """Entries are hints only: current state must still match the snapshot."""
        return (post is not None and post.status is PostStatus.ACTIVE
                and post.board_id is candidate.board_id
                and (board is None or post.board_id is board)
                and post.created_at == candidate.created_at)
