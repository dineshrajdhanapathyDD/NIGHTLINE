"""Deterministic in-memory adapter for every repository port (design 3.4).

Used by unit tests, local-contract tests, and services when no table is
configured. It models the DynamoDB design rather than a convenient dict:

* Sparse indexes: roots live only in a per-board index, replies only in a
  per-thread index, search entries in global and board-scoped term partitions.
* Reads are GetItem, Query (bounded ``limit``), or BatchGet (at most 100 keys),
  each counted in ``self.work``. There is no scan method.
* Multi-item writes check every condition first and then apply all changes
  under one lock, so a failed condition writes nothing (transaction semantics).

Search tokenization is not owned by the repository: callers pass the selected
``SearchTerm`` list, normally from ``services.tokenize.search_terms`` (design
5.1). ``provisional_search_terms`` is a backward-compatible alias for it.
"""

from __future__ import annotations

import json
import threading
from bisect import bisect_left, bisect_right, insort
from dataclasses import replace
from pathlib import Path
from typing import Callable, Sequence

from models.entities import Post, PostKind, PostStatus, create_reply, create_root_post
from models.validation import Board
from services.tokenize import search_terms
from shared.clock import SystemClock, now_timestamp

from .ports import (
    ACTIVITY_QUERY_MAX,
    BATCH_GET_MAX,
    MAX_SEARCH_TERMS_PER_POST,
    REPLIES_PAGE_MAX,
    ROOTS_PAGE_MAX,
    TERM_QUERY_MAX,
    ActivityRef,
    AiHealth,
    BoardCounters,
    BoardRecord,
    Checkpoint,
    ConditionFailedError,
    ConditionReason,
    HandleReservation,
    IdempotencyRecord,
    IdempotencyScope,
    REPORTS_PAGE_MAX,
    MaintenanceRepository,
    PagePosition,
    PostPage,
    ReportDedupe,
    ReportPage,
    ReportRecord,
    ReportStatus,
    ReportSummary,
    SearchEntry,
    SearchEntryKey,
    SearchTerm,
    SeedResult,
    SessionRecord,
    TermWindow,
    UserRecord,
    WorkCounters,
    report_dedupe_expiry,
)

SAMPLE_DATA_DIR = Path(__file__).resolve().parents[2] / "sample-data"

_Key = tuple[str, str]  # (createdAt, postId): the index sort key


def _check_limit(limit: int, maximum: int) -> int:
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= maximum:
        raise ValueError(f"limit must be an integer from 1 to {maximum}")
    return limit


def _desc_window(keys: list[_Key], after: PagePosition | None, limit: int) -> tuple[list[_Key], bool]:
    end = len(keys) if after is None else bisect_left(keys, (after.created_at, after.post_id))
    start = max(0, end - limit)
    return list(reversed(keys[start:end])), start > 0


def _asc_window(keys: list[_Key], after: PagePosition | None, limit: int) -> tuple[list[_Key], bool]:
    start = 0 if after is None else bisect_right(keys, (after.created_at, after.post_id))
    end = start + limit
    return keys[start:end], end < len(keys)


def _check_terms(terms: Sequence[SearchTerm]) -> tuple[SearchTerm, ...]:
    terms = tuple(terms)
    if len(terms) > MAX_SEARCH_TERMS_PER_POST:
        raise ValueError(f"at most {MAX_SEARCH_TERMS_PER_POST} search terms per post")
    tokens = [t.token for t in terms]
    if len(set(tokens)) != len(tokens) or not all(isinstance(t, str) and t for t in tokens):
        raise ValueError("search terms must be unique non-empty tokens")
    if any(t.title_count < 0 or t.content_count < 0 for t in terms):
        raise ValueError("search term counts must be non-negative")
    return terms


class InMemoryRepository:
    """Implements Session, Board, Post, Search, Status, Idempotency, Rate,
    Maintenance, and (P1) Moderation repository ports over process memory."""

    def __init__(self) -> None:
        self.work = WorkCounters()
        self._lock = threading.RLock()
        self._users: dict[str, UserRecord] = {}
        self._sessions: dict[str, SessionRecord] = {}
        self._reservations: dict[str, HandleReservation] = {}
        self._boards: dict[Board, BoardRecord] = {}
        self._activity_keys: dict[Board, list[_Key]] = {}
        self._activity: dict[tuple[Board, _Key], ActivityRef] = {}
        self._posts: dict[str, Post] = {}
        self._root_index: dict[Board, list[_Key]] = {}
        self._reply_index: dict[str, list[_Key]] = {}
        self._term_keys: dict[tuple[str, Board | None], list[_Key]] = {}
        self._entries: dict[tuple[str, Board | None, _Key], SearchEntry] = {}
        self._post_tokens: dict[str, tuple[str, ...]] = {}  # stored ``searchTokens``
        self._idempotency: dict[tuple[str, str, str], IdempotencyRecord] = {}
        self._rates: dict[tuple[str, str, int], tuple[int, int]] = {}
        self._ai_health: AiHealth | None = None
        self._checkpoints: dict[str, Checkpoint] = {}
        self._schema_version: int | None = None
        self._reports: dict[str, ReportRecord] = {}
        self._report_index: dict[ReportStatus, list[_Key]] = {}  # sparse ReportsByStatus
        self._report_dedupe: dict[tuple[str, str], ReportDedupe] = {}

    # ------------------------------------------------------------------ sessions

    def create_session(self, user: UserRecord, reservation: HandleReservation,
                       session: SessionRecord, *, now: str) -> None:
        if reservation.handle_lower != user.handle_lower or session.user_id != user.user_id:
            raise ValueError("user, reservation, and session must agree")
        if reservation.owner_session_id != session.session_id:
            raise ValueError("reservation must be owned by the new session")
        with self._lock:
            if user.user_id in self._users:
                raise ConditionFailedError(ConditionReason.USER_EXISTS)
            if session.session_id in self._sessions:
                raise ConditionFailedError(ConditionReason.SESSION_EXISTS)
            existing = self._reservations.get(reservation.handle_lower)
            if existing is not None and not existing.is_expired(now):
                raise ConditionFailedError(ConditionReason.HANDLE_RESERVED)
            self._users[user.user_id] = user
            self._reservations[reservation.handle_lower] = reservation
            self._sessions[session.session_id] = session
            self.work.transact_write += 1

    def get_session(self, session_id: str) -> SessionRecord | None:
        with self._lock:
            self.work.get_item += 1
            return self._sessions.get(session_id)

    def get_user(self, user_id: str) -> UserRecord | None:
        with self._lock:
            self.work.get_item += 1
            return self._users.get(user_id)

    def get_reservation(self, handle_lower: str) -> HandleReservation | None:
        with self._lock:
            self.work.get_item += 1
            return self._reservations.get(handle_lower)

    def delete_session(self, session_id: str, *, user_id: str,
                       release_handle: str | None = None) -> bool:
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                return False
            if session.user_id != user_id:
                raise ConditionFailedError(ConditionReason.NOT_OWNER)
            reservation = None
            if release_handle is not None:
                reservation = self._reservations.get(release_handle)
                if reservation is not None and reservation.owner_session_id != session_id:
                    raise ConditionFailedError(ConditionReason.NOT_OWNER)
            del self._sessions[session_id]
            if reservation is not None:
                del self._reservations[release_handle]
            self.work.transact_write += 1
            return True

    # ------------------------------------------------------------------ boards

    def get_boards(self, board_ids: Sequence[Board]) -> list[BoardRecord]:
        ids = [Board(b) for b in board_ids]
        if len(ids) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        with self._lock:
            self.work.batch_get += 1
            self.work.batch_get_keys += len(set(ids))
            return [self._boards[b] for b in ids if b in self._boards]

    def get_board(self, board_id: Board) -> BoardRecord | None:
        with self._lock:
            self.work.get_item += 1
            return self._boards.get(Board(board_id))

    def latest_activity(self, board_id: Board, limit: int = 1) -> list[ActivityRef]:
        _check_limit(limit, ACTIVITY_QUERY_MAX)
        board = Board(board_id)
        with self._lock:
            self.work.query += 1
            window, _ = _desc_window(self._activity_keys.get(board, []), None, limit)
            return [self._activity[(board, key)] for key in window]

    # ------------------------------------------------------------------ posts

    def get_post(self, post_id: str) -> Post | None:
        with self._lock:
            self.work.get_item += 1
            return self._posts.get(post_id)

    def batch_get_posts(self, post_ids: Sequence[str]) -> dict[str, Post]:
        unique = list(dict.fromkeys(post_ids))
        if len(unique) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        with self._lock:
            return self._batch_get(unique)

    def _batch_get(self, post_ids: list[str]) -> dict[str, Post]:
        self.work.batch_get += 1
        self.work.batch_get_keys += len(post_ids)
        return {pid: self._posts[pid] for pid in post_ids if pid in self._posts}

    def _hydrate(self, window: list[_Key], keep: Callable[[Post], bool]) -> tuple[Post, ...]:
        """Current-state check: one strongly consistent BatchGet, drop non-active."""
        if not window:
            return ()
        found = self._batch_get([pid for _, pid in window])
        posts = []
        for _, pid in window:
            post = found.get(pid)
            if post is not None and post.status is PostStatus.ACTIVE and keep(post):
                posts.append(post)
        return tuple(posts)

    def list_board_roots(self, board_id: Board, *, limit: int,
                         after: PagePosition | None = None) -> PostPage:
        _check_limit(limit, ROOTS_PAGE_MAX)
        board = Board(board_id)
        with self._lock:
            self.work.query += 1
            window, more = _desc_window(self._root_index.get(board, []), after, limit)
            posts = self._hydrate(window, lambda p: p.is_root and p.board_id is board)
            return PostPage(posts, PagePosition(*window[-1]) if more else None)

    def list_thread_replies(self, root_id: str, *, limit: int,
                            after: PagePosition | None = None) -> PostPage:
        _check_limit(limit, REPLIES_PAGE_MAX)
        with self._lock:
            self.work.query += 1
            window, more = _asc_window(self._reply_index.get(root_id, []), after, limit)
            posts = self._hydrate(window, lambda p: not p.is_root and p.thread_id == root_id)
            return PostPage(posts, PagePosition(*window[-1]) if more else None)

    def create_root(self, post: Post, *, search_terms: Sequence[SearchTerm] = (),
                    idempotency: IdempotencyRecord | None = None, now: str) -> None:
        if not post.is_root:
            raise ValueError("create_root requires a root post")
        terms = _check_terms(search_terms)
        with self._lock:
            self._check_idempotency_absent(idempotency, now)
            if post.post_id in self._posts:
                raise ConditionFailedError(ConditionReason.POST_EXISTS)
            board = self._boards.get(post.board_id)
            if board is None or not board.is_active:
                raise ConditionFailedError(ConditionReason.BOARD_NOT_ACTIVE)
            self._apply_post(post, board, terms, idempotency, post.title or "", threads=1)

    def create_reply(self, reply: Post, *, search_terms: Sequence[SearchTerm] = (),
                     idempotency: IdempotencyRecord | None = None, now: str) -> None:
        if reply.is_root:
            raise ValueError("create_reply requires a reply")
        terms = _check_terms(search_terms)
        with self._lock:
            self._check_idempotency_absent(idempotency, now)
            root = self._posts.get(reply.thread_id)
            if root is None or not root.is_root or root.status is not PostStatus.ACTIVE:
                raise ConditionFailedError(ConditionReason.ROOT_NOT_ACTIVE)
            if reply.board_id is not root.board_id:
                raise ConditionFailedError(ConditionReason.REPLY_ASSOCIATION_MISMATCH)
            if reply.post_id in self._posts:
                raise ConditionFailedError(ConditionReason.POST_EXISTS)
            board = self._boards.get(reply.board_id)
            if board is None or not board.is_active:
                raise ConditionFailedError(ConditionReason.BOARD_NOT_ACTIVE)
            self._apply_post(reply, board, terms, idempotency, root.title or "", threads=0)

    def _apply_post(self, post: Post, board: BoardRecord, terms: tuple[SearchTerm, ...],
                    idempotency: IdempotencyRecord | None, thread_title: str, *, threads: int) -> None:
        """Apply every item of the create transaction; conditions already hold."""
        key: _Key = (post.created_at, post.post_id)
        self._posts[post.post_id] = post
        self._post_tokens[post.post_id] = tuple(t.token for t in terms)
        if post.is_root:
            insort(self._root_index.setdefault(post.board_id, []), key)
        else:
            insort(self._reply_index.setdefault(post.thread_id, []), key)
        self._boards[board.board_id] = BoardRecord(
            board.board_id, board.name, board.description, board.status, board.created_at,
            board.thread_count + threads, board.message_count + 1, board.counter_version + 1)
        insort(self._activity_keys.setdefault(post.board_id, []), key)
        self._activity[(post.board_id, key)] = ActivityRef(
            post.board_id, post.post_id, post.thread_id, post.kind, post.handle,
            thread_title, post.created_at)
        for term in terms:
            for scope in (None, post.board_id):
                insort(self._term_keys.setdefault((term.token, scope), []), key)
                self._entries[(term.token, scope, key)] = SearchEntry(
                    term.token, post.post_id, post.board_id, post.thread_id, post.created_at,
                    term.title_count, term.content_count)
        if idempotency is not None:
            self._idempotency[self._idem_key(idempotency.scope)] = idempotency
        self.work.transact_write += 1

    # ------------------------------------------------------------------ search

    def query_term(self, token: str, *, board_id: Board | None = None,
                   limit: int = TERM_QUERY_MAX) -> TermWindow:
        _check_limit(limit, TERM_QUERY_MAX)
        scope = None if board_id is None else Board(board_id)
        with self._lock:
            self.work.query += 1
            window, more = _desc_window(self._term_keys.get((token, scope), []), None, limit)
            self.work.entries_inspected += len(window)
            entries = tuple(self._entries[(token, scope, key)] for key in window)
            return TermWindow(entries, more)

    # ------------------------------------------------------------------ search maintenance

    def get_search_tokens(self, post_ids: Sequence[str]) -> dict[str, tuple[str, ...]]:
        unique = list(dict.fromkeys(post_ids))
        if len(unique) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        with self._lock:
            self.work.batch_get += 1
            self.work.batch_get_keys += len(unique)
            return {pid: self._post_tokens.get(pid, ()) for pid in unique if pid in self._posts}

    def get_search_entries(self, keys: Sequence[SearchEntryKey]) -> dict[SearchEntryKey, SearchEntry]:
        unique = list(dict.fromkeys(keys))
        if len(unique) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        with self._lock:
            self.work.batch_get += 1
            self.work.batch_get_keys += len(unique)
            found = {}
            for k in unique:
                entry = self._entries.get((k.token, k.board_id, (k.created_at, k.post_id)))
                if entry is not None:
                    found[k] = entry
            return found

    def put_search_entry(self, key: SearchEntryKey, entry: SearchEntry) -> bool:
        if (entry.token, entry.post_id, entry.created_at) != (key.token, key.post_id, key.created_at):
            raise ValueError("entry does not match its key")
        sort_key: _Key = (key.created_at, key.post_id)
        with self._lock:
            self.work.write += 1
            stored = self._entries.get((key.token, key.board_id, sort_key))
            if stored is not None and stored.post_id != key.post_id:
                return False
            if stored is None:
                insort(self._term_keys.setdefault((key.token, key.board_id), []), sort_key)
            self._entries[(key.token, key.board_id, sort_key)] = entry
            return True

    def delete_search_entry(self, key: SearchEntryKey) -> bool:
        sort_key: _Key = (key.created_at, key.post_id)
        with self._lock:
            self.work.write += 1
            stored = self._entries.get((key.token, key.board_id, sort_key))
            if stored is None or stored.post_id != key.post_id:
                return False
            del self._entries[(key.token, key.board_id, sort_key)]
            keys = self._term_keys[(key.token, key.board_id)]
            del keys[bisect_left(keys, sort_key)]
            return True

    # ------------------------------------------------------------------ status

    def get_board_counters(self, board_ids: Sequence[Board]) -> dict[Board, BoardCounters | None]:
        found = {b.board_id: b for b in self.get_boards(board_ids)}
        result: dict[Board, BoardCounters | None] = {}
        for board_id in (Board(b) for b in board_ids):
            board = found.get(board_id)
            result[board_id] = None if board is None else BoardCounters(
                board.board_id, board.thread_count, board.message_count, board.counter_version)
        return result

    def get_ai_health(self) -> AiHealth | None:
        with self._lock:
            self.work.get_item += 1
            return self._ai_health

    def put_ai_health(self, health: AiHealth) -> None:
        with self._lock:
            self._ai_health = health
            self.work.write += 1

    # ------------------------------------------------------------------ idempotency

    @staticmethod
    def _idem_key(scope: IdempotencyScope) -> tuple[str, str, str]:
        return (scope.actor_id, scope.operation, scope.key_hash)

    def _check_idempotency_absent(self, record: IdempotencyRecord | None, now: str) -> None:
        if record is None:
            return
        existing = self._idempotency.get(self._idem_key(record.scope))
        if existing is not None and not existing.is_expired(now):
            raise ConditionFailedError(ConditionReason.IDEMPOTENCY_EXISTS)

    def get(self, scope: IdempotencyScope) -> IdempotencyRecord | None:
        with self._lock:
            self.work.get_item += 1
            return self._idempotency.get(self._idem_key(scope))

    def put_if_absent(self, record: IdempotencyRecord, *, now: str) -> None:
        with self._lock:
            self._check_idempotency_absent(record, now)
            self._idempotency[self._idem_key(record.scope)] = record
            self.work.write += 1

    # ------------------------------------------------------------------ rates

    def increment(self, session_id: str, operation: str, window_start: int,
                  *, expires_at_epoch: int) -> int:
        key = (session_id, operation, window_start)
        with self._lock:
            count = self._rates.get(key, (0, expires_at_epoch))[0] + 1
            self._rates[key] = (count, expires_at_epoch)
            self.work.write += 1
            return count

    # ------------------------------------------------------------------ moderation (P1)

    def create_report(self, report: ReportRecord, *, idempotency: IdempotencyRecord | None,
                      now: str, replaces_report_id: str | None = None) -> None:
        if report.status is not ReportStatus.OPEN or report.version != 1:
            raise ValueError("a new report must be open at version 1")
        dedupe_key = (report.reporter_id, report.post_id)
        with self._lock:
            self._check_idempotency_absent(idempotency, now)
            post = self._posts.get(report.post_id)
            if post is None or post.status is not PostStatus.ACTIVE:
                raise ConditionFailedError(ConditionReason.POST_NOT_ACTIVE)
            existing = self._report_dedupe.get(dedupe_key)
            if (existing is not None and not existing.is_expired(now)
                    and (replaces_report_id is None or existing.report_id != replaces_report_id)):
                raise ConditionFailedError(ConditionReason.REPORT_DUPLICATE)
            if report.report_id in self._reports:
                raise ConditionFailedError(ConditionReason.REPORT_EXISTS)
            self._reports[report.report_id] = report
            insort(self._report_index.setdefault(report.status, []),
                   (report.created_at, report.report_id))
            self._report_dedupe[dedupe_key] = ReportDedupe(
                report.reporter_id, report.post_id, report.report_id,
                report_dedupe_expiry(report.created_at))
            if idempotency is not None:
                self._idempotency[self._idem_key(idempotency.scope)] = idempotency
            self.work.transact_write += 1

    def get_report(self, report_id: str) -> ReportRecord | None:
        with self._lock:
            self.work.get_item += 1
            return self._reports.get(report_id)

    def get_report_dedupe(self, reporter_id: str, post_id: str) -> ReportDedupe | None:
        with self._lock:
            self.work.get_item += 1
            return self._report_dedupe.get((reporter_id, post_id))

    def list_reports(self, status: ReportStatus, *, limit: int,
                     after: PagePosition | None = None) -> ReportPage:
        _check_limit(limit, REPORTS_PAGE_MAX)
        wanted = ReportStatus(status)
        with self._lock:
            self.work.query += 1
            window, more = _asc_window(self._report_index.get(wanted, []), after, limit)
            reports = tuple(_summary(self._reports[rid]) for _, rid in window)
            return ReportPage(reports, PagePosition(*window[-1]) if more else None)

    def review_report(self, report_id: str, *, expected_version: int, reviewed_by: str,
                      reviewed_at: str) -> ReportRecord:
        with self._lock:
            self.work.write += 1
            stored = self._reports.get(report_id)
            if stored is None:
                raise ConditionFailedError(ConditionReason.REPORT_NOT_FOUND)
            if stored.status is not ReportStatus.OPEN or stored.version != expected_version:
                raise ConditionFailedError(ConditionReason.REPORT_STATE_CONFLICT)
            updated = replace(stored, status=ReportStatus.REVIEWED, reviewed_at=reviewed_at,
                              reviewed_by=reviewed_by, version=stored.version + 1)
            key: _Key = (stored.created_at, stored.report_id)
            old_index = self._report_index[stored.status]
            del old_index[bisect_left(old_index, key)]
            insort(self._report_index.setdefault(updated.status, []), key)
            self._reports[report_id] = updated
            return updated

    # ------------------------------------------------------------------ maintenance

    def seed_board(self, board: BoardRecord) -> bool:
        with self._lock:
            self.work.write += 1
            if board.board_id in self._boards:
                return False
            self._boards[board.board_id] = board
            return True

    def seed_post(self, post: Post, *, search_terms: Sequence[SearchTerm] = (),
                  now: str) -> bool:
        with self._lock:
            if post.post_id in self._posts:
                return False
            if post.is_root:
                self.create_root(post, search_terms=search_terms, now=now)
            else:
                self.create_reply(post, search_terms=search_terms, now=now)
            return True

    def repair_board_counters(self, board_id: Board, *, thread_count: int,
                              message_count: int, expected_version: int) -> None:
        with self._lock:
            board = self._boards.get(Board(board_id))
            if board is None or board.counter_version != expected_version:
                raise ConditionFailedError(ConditionReason.VERSION_MISMATCH)
            self._boards[board.board_id] = BoardRecord(
                board.board_id, board.name, board.description, board.status, board.created_at,
                thread_count, message_count, expected_version + 1)
            self.work.write += 1

    def get_checkpoint(self, job_name: str) -> Checkpoint | None:
        with self._lock:
            self.work.get_item += 1
            return self._checkpoints.get(job_name)

    def put_checkpoint(self, checkpoint: Checkpoint, *, expected_version: int | None) -> Checkpoint:
        with self._lock:
            stored = self._checkpoints.get(checkpoint.job_name)
            stored_version = None if stored is None else stored.version
            if stored_version != expected_version:
                raise ConditionFailedError(ConditionReason.VERSION_MISMATCH)
            saved = Checkpoint(checkpoint.job_name, checkpoint.position, checkpoint.updated_at,
                               (expected_version or 0) + 1)
            self._checkpoints[checkpoint.job_name] = saved
            self.work.write += 1
            return saved

    def get_schema_version(self) -> int | None:
        with self._lock:
            self.work.get_item += 1
            return self._schema_version

    def put_schema_version(self, version: int, *, now: str) -> None:
        with self._lock:
            self._schema_version = version
            self.work.write += 1

    # ------------------------------------------------------------------ fixtures

    @classmethod
    def from_sample_data(cls, sample_dir: Path | None = None) -> "InMemoryRepository":
        repo = cls()
        seed_sample_data(repo, sample_dir=sample_dir)
        repo.work.reset()
        return repo


def _summary(report: ReportRecord) -> ReportSummary:
    """The ``ReportsByStatus`` INCLUDE projection of a report."""
    return ReportSummary(report.report_id, report.post_id, report.board_id, report.handle,
                         report.reason, report.status, report.created_at, report.reviewed_at,
                         report.version)


# ---------------------------------------------------------------------- tokenizing

# Kept as an alias for existing callers; the shared analyzer is the source.
provisional_search_terms = search_terms


# ---------------------------------------------------------------------- seeding


def seed_user_id(handle: str) -> str:
    """Stable internal owner for a seeded handle (never serialized publicly)."""
    return f"seed-user:{handle.lower()}"


def load_sample_fixtures(sample_dir: Path | None = None) -> tuple[list[BoardRecord], list[Post]]:
    """Parse ``boards.json`` and ``discussions.json`` into validated records.

    Posts are returned roots first (fixture order), then replies, so replies are
    always created after their root.
    """
    base = SAMPLE_DATA_DIR if sample_dir is None else Path(sample_dir)
    with (base / "boards.json").open(encoding="utf-8") as fh:
        raw_boards = json.load(fh)["boards"]
    with (base / "discussions.json").open(encoding="utf-8") as fh:
        raw_posts = json.load(fh)["posts"]

    boards = [BoardRecord(b["boardId"], b["name"], b["description"], b["status"], b["createdAt"])
              for b in raw_boards]
    roots: dict[str, Post] = {}
    replies: list[Post] = []
    for item in (p for p in raw_posts if p["kind"] == PostKind.ROOT):
        if item["threadId"] != item["postId"]:
            raise ValueError("fixture root threadId must equal postId")
        roots[item["postId"]] = create_root_post(
            post_id=item["postId"], board_id=item["boardId"], user_id=seed_user_id(item["handle"]),
            handle=item["handle"], title=item["title"], content=item["content"],
            created_at=item["createdAt"])
    for item in (p for p in raw_posts if p["kind"] != PostKind.ROOT):
        if item["kind"] != PostKind.REPLY:
            raise ValueError("fixture post kind must be root or reply")
        root = roots.get(item["threadId"])
        if root is None or root.board_id != item["boardId"]:
            raise ValueError("fixture reply must reference a root in the same board")
        replies.append(create_reply(
            root=root, post_id=item["postId"], user_id=seed_user_id(item["handle"]),
            handle=item["handle"], content=item["content"], created_at=item["createdAt"]))
    return boards, [*roots.values(), *replies]


def seed_sample_data(
    repo: MaintenanceRepository,
    *,
    sample_dir: Path | None = None,
    now: str | None = None,
    terms_for: Callable[[str | None, str], Sequence[SearchTerm]] = search_terms,
) -> SeedResult:
    """Idempotently seed boards and discussions by stable ID through the
    maintenance port; existing records are never overwritten."""
    boards, posts = load_sample_fixtures(sample_dir)
    stamp = now if now is not None else now_timestamp(SystemClock())
    boards_created = sum(1 for board in boards if repo.seed_board(board))
    posts_created = sum(
        1 for post in posts
        if repo.seed_post(post, search_terms=terms_for(post.title, post.content), now=stamp))
    return SeedResult(boards_created, posts_created,
                      len(boards) - boards_created, len(posts) - posts_created)
