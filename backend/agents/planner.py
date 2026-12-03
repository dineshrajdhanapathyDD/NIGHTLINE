"""Shared Sysop answer-planner types (design 10.1, 8.6, 12.1).

Both the live Strands path and the deterministic fallback implement
``AnswerPlanner``. A planner receives the validated question, the explicit
request context, the validated tool adapters, and the request's ``ToolBudget``,
and returns a ``PlannedAnswer``:

* ``answer``: plain-text answer (at most 180 words).
* ``citations``: at most five ``{boardId, threadId?, postId?, label}`` entries
  that resolve to records in ``grounding``.
* ``mode``: ``live`` or ``fallback``.
* ``observedAt``: response observation time from an injectable clock.
* ``availability``: ``{status, reason}`` with status ``available``,
  ``degraded`` or ``unavailable``.
* ``grounding``: the ``GroundingSet`` of records actually retrieved through the
  tools in this request. It is internal and is not part of the public response.

``GroundingItem`` exposes ``postId``, ``boardId``, ``threadId`` and ``title``
as attributes, which is the entry shape the citation validator accepts.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Protocol

from tools.budget import ToolBudget

Mode = Literal["live", "fallback"]
AvailabilityStatus = Literal["available", "degraded", "unavailable"]

MODES: tuple[str, ...] = ("live", "fallback")
AVAILABILITY_STATUSES: tuple[str, ...] = ("available", "degraded", "unavailable")


class ToolRunner(Protocol):
    """The part of ``CommunityTools`` a planner uses."""

    def call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]: ...


@dataclass(frozen=True)
class PlanContext:
    """Explicit request context from the transport (already schema-checked there)."""

    boardId: str | None = None
    threadId: str | None = None

    @classmethod
    def coerce(cls, value: "PlanContext | Mapping[str, Any] | None") -> "PlanContext":
        if value is None:
            return cls()
        if isinstance(value, PlanContext):
            return value
        return cls(boardId=value.get("boardId"), threadId=value.get("threadId"))


@dataclass(frozen=True)
class GroundingItem:
    """One post retrieved through a tool in the current request."""

    postId: str
    threadId: str
    boardId: str
    handle: str
    title: str | None          # root title for roots; root title of the thread for replies when known
    text: str                  # excerpt or bounded content as returned by the tool
    createdAt: str

    @property
    def is_root(self) -> bool:
        return self.postId == self.threadId


@dataclass(frozen=True)
class GroundingSet:
    """Boards and posts retrieved in one request, in retrieval order, deduplicated."""

    boards: tuple[str, ...] = ()
    posts: tuple[GroundingItem, ...] = ()

    def by_post_id(self) -> dict[str, GroundingItem]:
        return {item.postId: item for item in self.posts}

    def has_post(self, post_id: str) -> bool:
        return any(item.postId == post_id for item in self.posts)

    def has_board(self, board_id: str) -> bool:
        return board_id in self.boards


@dataclass(frozen=True)
class PlannedAnswer:
    answer: str
    citations: tuple[Mapping[str, str], ...]
    mode: Mode
    observedAt: str
    availability: Mapping[str, str | None]
    grounding: GroundingSet = field(default_factory=GroundingSet)

    def to_response(self) -> dict[str, Any]:
        """Public Sysop response body (design 8.6); grounding is not exposed."""
        return {
            "answer": self.answer,
            "mode": self.mode,
            "citations": [dict(c) for c in self.citations],
            "observedAt": self.observedAt,
            "availability": {"status": self.availability["status"],
                             "reason": self.availability.get("reason")},
        }


class AnswerPlanner(Protocol):
    def plan(self, question: str, context: PlanContext | Mapping[str, Any] | None,
             tools: ToolRunner, budget: ToolBudget) -> PlannedAnswer: ...
