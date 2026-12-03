"""MaintenanceService: idempotent seed, schema version, bounded reconciliation.

Design 3.3, 4.4 AP25/AP26, 4.6; Requirements 4.3, 4.4, 16.8.

Seed (AP26): wraps ``repositories.memory.seed_sample_data``. Boards and posts
are written with conditional puts keyed by their stable seed IDs, so a repeat
run creates nothing and never overwrites or removes user-created posts.

Reconciliation (AP25) walks one board at a time through ``list_board_roots``
and ``list_thread_replies`` Queries, resuming from a version-guarded
checkpoint. For each visited post it reads the exact expected search-entry keys
(global and board-scoped for every selected token, plus any stored token that is
no longer selected) and repairs missing, mismatched, or orphaned entries. When a
board's pass completes, the Query-observed totals replace the maintained
counters with a ``counterVersion`` condition from the start of the pass; if any
post was created meanwhile, the repair is skipped and the next pass retries.

Per-invocation ceilings: at most 5 roots, 20 replies per root, 11 collection
Queries, 250 exact-entry reads, and 100 repair writes. A post is processed only
when its whole read and write need fits, so a stop never leaves a post half
checked. There is no Scan. Logs carry counts and categories only.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from models.entities import Post
from models.validation import Board
from repositories.memory import seed_sample_data
from repositories.ports import (
    REPLIES_PAGE_MAX,
    Checkpoint,
    ConditionFailedError,
    PagePosition,
    SearchEntry,
    SearchEntryKey,
    SeedResult,
)
from services.tokenize import search_terms
from shared.clock import Clock, SystemClock, now_timestamp
from shared.logging import StructuredLogger

SCHEMA_VERSION = 1
RECONCILE_JOB = "reconcile"
CHECKPOINT_FORMAT = 1

MAX_ROOTS = 5
MAX_REPLIES_PER_ROOT = 20
MAX_COLLECTION_QUERIES = 11
MAX_ENTRY_READS = 250
MAX_REPAIR_WRITES = 100

_BOARDS: tuple[Board, ...] = tuple(Board)
assert MAX_REPLIES_PER_ROOT <= REPLIES_PAGE_MAX


@dataclass(frozen=True, slots=True)
class ReconcileResult:
    roots_checked: int
    replies_checked: int
    collection_queries: int
    entry_reads: int
    repair_writes: int
    entries_added: int
    entries_removed: int
    counters_repaired: int
    counters_skipped: int
    boards_completed: int
    stop_reason: str  # roots | replies | queries | entry_reads | repair_writes | cycle
    checkpoint_saved: bool


# --------------------------------------------------------------------------- checkpoint state


def _pos(value: PagePosition | None) -> list[str] | None:
    return None if value is None else value.to_cursor()


def _unpos(value: Any) -> PagePosition | None:
    return None if value is None else PagePosition.from_cursor(value)


@dataclass
class _State:
    board: Board
    start_version: int | None = None
    threads: int = 0
    messages: int = 0
    root_after: PagePosition | None = None
    root: PagePosition | None = None  # root whose replies are in progress
    reply_after: PagePosition | None = None

    def to_position(self) -> dict[str, Any]:
        return {"f": CHECKPOINT_FORMAT, "board": self.board.value, "start": self.start_version,
                "threads": self.threads, "messages": self.messages,
                "rootAfter": _pos(self.root_after), "root": _pos(self.root),
                "replyAfter": _pos(self.reply_after)}

    @classmethod
    def from_position(cls, value: Any) -> "_State":
        """Raises ValueError on any malformed stored position."""
        if not isinstance(value, dict) or value.get("f") != CHECKPOINT_FORMAT:
            raise ValueError("bad checkpoint")
        start, threads, messages = value.get("start"), value.get("threads"), value.get("messages")
        for n in (threads, messages):
            if isinstance(n, bool) or not isinstance(n, int) or n < 0:
                raise ValueError("bad checkpoint")
        if start is not None and (isinstance(start, bool) or not isinstance(start, int)):
            raise ValueError("bad checkpoint")
        state = cls(Board(value.get("board")), start, threads, messages,
                    _unpos(value.get("rootAfter")), _unpos(value.get("root")),
                    _unpos(value.get("replyAfter")))
        if state.root is None and state.reply_after is not None:
            raise ValueError("bad checkpoint")
        return state


class _Stop(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason


@dataclass
class _Tally:
    roots: int = 0
    replies: int = 0
    queries: int = 0
    reads: int = 0
    writes: int = 0
    added: int = 0
    removed: int = 0
    counters_repaired: int = 0
    counters_skipped: int = 0
    boards_completed: int = 0
    replies_this_root: int = 0
    tokens: dict[str, tuple[str, ...]] = field(default_factory=dict)


# --------------------------------------------------------------------------- service


class MaintenanceService:
    """``repo`` implements the Maintenance, Status, Post, and SearchMaintenance ports."""

    def __init__(self, repo: Any, *, clock: Clock | None = None,
                 logger: StructuredLogger | None = None) -> None:
        self._repo = repo
        self._clock = clock or SystemClock()
        self._log = logger or StructuredLogger()

    # ---------------------------------------------------------------- seed (AP26)

    def seed(self, *, sample_dir: Path | None = None) -> SeedResult:
        now = now_timestamp(self._clock)
        result = seed_sample_data(self._repo, sample_dir=sample_dir, now=now)
        if self._repo.get_schema_version() is None:
            self._repo.put_schema_version(SCHEMA_VERSION, now=now)
        self._log.info("maintenance.seed.completed", outcome="success",
                       resultCount=result.boards_created + result.posts_created)
        return result

    # ---------------------------------------------------------------- reconcile (AP25)

    def reconcile(self) -> ReconcileResult:
        stored = self._repo.get_checkpoint(RECONCILE_JOB)
        try:
            state = _State.from_position(stored.position) if stored else _State(_BOARDS[0])
        except (ValueError, TypeError):
            state = _State(_BOARDS[0])
            self._log.warning("maintenance.reconcile.checkpoint_reset", reasonCategory="malformed")
        tally = _Tally()
        try:
            self._run(state, tally)
            stop_reason = "cycle"  # pragma: no cover - _run always raises _Stop
        except _Stop as stop:
            stop_reason = stop.reason

        saved = True
        try:
            self._repo.put_checkpoint(
                Checkpoint(RECONCILE_JOB, state.to_position(), now_timestamp(self._clock)),
                expected_version=None if stored is None else stored.version)
        except ConditionFailedError:
            saved = False  # a concurrent run advanced it; repairs here were idempotent

        result = ReconcileResult(
            tally.roots, tally.replies, tally.queries, tally.reads, tally.writes, tally.added,
            tally.removed, tally.counters_repaired, tally.counters_skipped,
            tally.boards_completed, stop_reason, saved)
        self._log_result(result)
        return result

    def _log_result(self, r: ReconcileResult) -> None:
        for category, count in (("search_entry_missing", r.entries_added),
                                ("search_entry_orphan", r.entries_removed),
                                ("counter", r.counters_repaired),
                                ("counter_skipped", r.counters_skipped)):
            if count:
                self._log.warning("maintenance.reconcile.drift", reasonCategory=category,
                                  resultCount=count)
        self._log.info("maintenance.reconcile.completed",
                       outcome="success" if r.checkpoint_saved else "checkpoint_conflict",
                       reasonCategory=r.stop_reason, resultCount=r.repair_writes,
                       bounded=r.stop_reason != "cycle")

    # ---------------------------------------------------------------- traversal

    def _query(self, tally: _Tally) -> None:
        if tally.queries >= MAX_COLLECTION_QUERIES:
            raise _Stop("queries")
        tally.queries += 1

    def _run(self, state: _State, tally: _Tally) -> None:
        while True:
            if tally.boards_completed >= len(_BOARDS):
                raise _Stop("cycle")
            if state.start_version is None:
                counters = self._repo.get_board_counters([state.board])[state.board]
                if counters is None:  # no board record: nothing to reconcile against
                    tally.counters_skipped += 1
                    self._next_board(state, tally)
                    continue
                state.start_version = counters.counter_version
            if state.root is not None:
                self._replies(state, tally)
                continue
            if tally.roots >= MAX_ROOTS:
                raise _Stop("roots")
            self._query(tally)
            page = self._repo.list_board_roots(state.board, limit=MAX_ROOTS - tally.roots,
                                               after=state.root_after)
            self._load_tokens(page.posts, tally)
            for root in page.posts:
                self._check_post(root, tally)
                tally.roots += 1
                state.threads += 1
                state.messages += 1
                state.root, state.reply_after = PagePosition.of(root), None
                tally.replies_this_root = 0
                self._replies(state, tally)
            if page.next_position is None:
                self._finish_board(state, tally)
            else:
                state.root_after = page.next_position

    def _replies(self, state: _State, tally: _Tally) -> None:
        """Process replies of ``state.root`` until the thread ends; else stop the run."""
        assert state.root is not None
        while True:
            remaining = MAX_REPLIES_PER_ROOT - tally.replies_this_root
            if remaining <= 0:
                raise _Stop("replies")
            self._query(tally)
            page = self._repo.list_thread_replies(state.root.post_id, limit=remaining,
                                                  after=state.reply_after)
            self._load_tokens(page.posts, tally)
            for reply in page.posts:
                self._check_post(reply, tally)
                tally.replies += 1
                tally.replies_this_root += 1
                state.messages += 1
                state.reply_after = PagePosition.of(reply)
            if page.next_position is None:
                state.root_after, state.root, state.reply_after = state.root, None, None
                return
            state.reply_after = page.next_position

    def _finish_board(self, state: _State, tally: _Tally) -> None:
        counters = self._repo.get_board_counters([state.board])[state.board]
        if counters is None or counters.counter_version != state.start_version:
            tally.counters_skipped += 1  # concurrent writes: retry on the next pass
        elif (counters.thread_count, counters.message_count) != (state.threads, state.messages):
            if tally.writes >= MAX_REPAIR_WRITES:
                raise _Stop("repair_writes")  # state kept; the repair happens next run
            tally.writes += 1
            try:
                self._repo.repair_board_counters(
                    state.board, thread_count=state.threads, message_count=state.messages,
                    expected_version=counters.counter_version)
                tally.counters_repaired += 1
            except ConditionFailedError:
                tally.counters_skipped += 1
        self._next_board(state, tally)

    @staticmethod
    def _next_board(state: _State, tally: _Tally) -> None:
        tally.boards_completed += 1
        fresh = _State(_BOARDS[(_BOARDS.index(state.board) + 1) % len(_BOARDS)])
        for name in fresh.__dataclass_fields__:
            setattr(state, name, getattr(fresh, name))

    # ---------------------------------------------------------------- search entries

    def _load_tokens(self, posts: tuple[Post, ...], tally: _Tally) -> None:
        tally.tokens = self._repo.get_search_tokens([p.post_id for p in posts]) if posts else {}

    def _check_post(self, post: Post, tally: _Tally) -> None:
        """Verify every exact entry for ``post``; raise ``_Stop`` before any
        read or write that would exceed the per-invocation ceilings."""
        expected = {t.token: t for t in search_terms(post.title, post.content)}
        orphans = [t for t in tally.tokens.get(post.post_id, ()) if t not in expected]
        scopes = (None, post.board_id)
        keys = [SearchEntryKey(tok, scope, post.created_at, post.post_id)
                for tok in [*expected, *orphans] for scope in scopes]
        if tally.reads + len(keys) > MAX_ENTRY_READS:
            raise _Stop("entry_reads")
        found = self._repo.get_search_entries(keys) if keys else {}
        tally.reads += len(keys)

        puts: list[tuple[SearchEntryKey, SearchEntry]] = []
        deletes: list[SearchEntryKey] = []
        for key in keys:
            term = expected.get(key.token)
            if term is None:
                if key in found:
                    deletes.append(key)
                continue
            want = SearchEntry(term.token, post.post_id, post.board_id, post.thread_id,
                               post.created_at, term.title_count, term.content_count)
            if found.get(key) != want:
                puts.append((key, want))
        if tally.writes + len(puts) + len(deletes) > MAX_REPAIR_WRITES:
            raise _Stop("repair_writes")
        for key, entry in puts:
            tally.writes += 1
            if self._repo.put_search_entry(key, entry):
                tally.added += 1
        for key in deletes:
            tally.writes += 1
            if self._repo.delete_search_entry(key):
                tally.removed += 1
