"""Per-request Sysop ``ToolBudget`` (design 10.3, 11.2 "denial of wallet").

One ``ToolBudget`` is created per Sysop request and shared by every tool call in
that request, so a tool cannot reset its limits by being called again.

Enforced hard limits (``BudgetLimits`` defaults are the design values):

* 6 attempted tool calls, including invalid or denied calls; the 7th is not run.
* 100 unique retrieved posts and 24,000 retrieved content characters
  (post title/content/excerpt and board name/description) across all results.
  ``admit`` is called per item before it is added to a result; an item that
  does not fit stops the result, which the caller marks ``bounded: true``.
* 20 repository Query calls, 1,000 inspected search entries, and 10 search term
  Query calls in aggregate. These are measured as deltas of the repository's
  ``WorkCounters`` around each tool call. Before a call runs, ``reserve`` checks
  that the remaining budget covers the tool's worst-case cost, so a call can
  never push the aggregate past a limit.
* A monotonic deadline (default 12.5 s after creation, the latest point at which
  fallback retrieval must finish).

A bound that prevents a call raises ``BudgetExhausted``: a retryable
``SYSOP_UNAVAILABLE`` Safe_Error carrying the ``BudgetBound`` so the orchestrator
can answer from already valid data or return the safe error.
"""

from __future__ import annotations

import time
from contextlib import contextmanager
from dataclasses import dataclass
from enum import StrEnum
from typing import Callable, Iterator

from repositories.ports import WorkCounters
from shared.errors import ErrorCode, SafeError

RETRIEVAL_DEADLINE_SECONDS = 12.5


class BudgetBound(StrEnum):
    TOOL_CALLS = "TOOL_CALLS"
    POSTS = "POSTS"
    CONTENT_CHARS = "CONTENT_CHARS"
    REPOSITORY_QUERIES = "REPOSITORY_QUERIES"
    SEARCH_ENTRIES = "SEARCH_ENTRIES"
    SEARCH_TERM_QUERIES = "SEARCH_TERM_QUERIES"
    DEADLINE = "DEADLINE"


class BudgetExhausted(SafeError):
    """A request budget bound stopped retrieval. Safe to return; never leaks data."""

    def __init__(self, bound: BudgetBound) -> None:
        super().__init__(ErrorCode.SYSOP_UNAVAILABLE)
        self.bound = BudgetBound(bound)


@dataclass(frozen=True)
class BudgetLimits:
    tool_calls: int = 6
    posts: int = 100
    content_chars: int = 24_000
    queries: int = 20
    search_entries: int = 1_000
    search_term_queries: int = 10


DEFAULT_LIMITS = BudgetLimits()


@dataclass(frozen=True)
class CallCost:
    """Worst-case repository work of one tool call, checked before it runs."""

    queries: int = 0
    search_entries: int = 0
    search_term_queries: int = 0


class ToolBudget:
    def __init__(self, work: WorkCounters, *, limits: BudgetLimits = DEFAULT_LIMITS,
                 deadline_seconds: float = RETRIEVAL_DEADLINE_SECONDS,
                 monotonic: Callable[[], float] = time.monotonic) -> None:
        self._work = work
        self.limits = limits
        self._monotonic = monotonic
        self._deadline = monotonic() + deadline_seconds
        self.tool_calls = 0
        self.queries = 0
        self.search_entries = 0
        self.search_term_queries = 0
        self.content_chars = 0
        self._post_ids: set[str] = set()

    # ---------------------------------------------------------------- calls and deadline

    @property
    def posts(self) -> int:
        return len(self._post_ids)

    def remaining_seconds(self) -> float:
        return max(0.0, self._deadline - self._monotonic())

    def check_deadline(self) -> None:
        if self._monotonic() >= self._deadline:
            raise BudgetExhausted(BudgetBound.DEADLINE)

    def begin_call(self) -> None:
        """Count one attempted call (valid or not); refuse it past a limit or the deadline."""
        if self.tool_calls >= self.limits.tool_calls:
            raise BudgetExhausted(BudgetBound.TOOL_CALLS)
        self.tool_calls += 1
        self.check_deadline()

    # ---------------------------------------------------------------- repository work

    def reserve(self, cost: CallCost, *, posts: bool = True) -> None:
        """Refuse a call whose worst-case cost does not fit the remaining budget.

        ``posts=False`` for a tool that retrieves no posts (board metadata only).
        """
        lim = self.limits
        if self.queries + cost.queries > lim.queries:
            raise BudgetExhausted(BudgetBound.REPOSITORY_QUERIES)
        if self.search_term_queries + cost.search_term_queries > lim.search_term_queries:
            raise BudgetExhausted(BudgetBound.SEARCH_TERM_QUERIES)
        if self.search_entries + cost.search_entries > lim.search_entries:
            raise BudgetExhausted(BudgetBound.SEARCH_ENTRIES)
        if posts and self.posts >= lim.posts:
            raise BudgetExhausted(BudgetBound.POSTS)
        if self.content_chars >= lim.content_chars:
            raise BudgetExhausted(BudgetBound.CONTENT_CHARS)

    def exhausted_item_bound(self) -> BudgetBound:
        """Which item bound stopped an ``admit`` (for a result that cannot be partial)."""
        return BudgetBound.POSTS if self.posts >= self.limits.posts else BudgetBound.CONTENT_CHARS

    @contextmanager
    def metered(self, *, search: bool = False) -> Iterator[None]:
        """Charge the ``WorkCounters`` delta of the enclosed service calls."""
        before = self._work.snapshot()
        try:
            yield
        finally:
            after = self._work.snapshot()
            queries = after["query"] - before["query"]
            self.queries += queries
            self.search_entries += after["entries_inspected"] - before["entries_inspected"]
            if search:
                self.search_term_queries += queries

    # ---------------------------------------------------------------- retrieved data

    def admit(self, post_id: str | None, chars: int) -> bool:
        """Account one result item before it is added; False means stop (bounded)."""
        new_post = post_id is not None and post_id not in self._post_ids
        if new_post and self.posts >= self.limits.posts:
            return False
        if self.content_chars + chars > self.limits.content_chars:
            return False
        if new_post:
            self._post_ids.add(post_id)  # type: ignore[arg-type]
        self.content_chars += chars
        return True

    def usage(self) -> dict[str, int]:
        return {"toolCalls": self.tool_calls, "posts": self.posts,
                "contentChars": self.content_chars, "queries": self.queries,
                "searchEntries": self.search_entries,
                "searchTermQueries": self.search_term_queries}
