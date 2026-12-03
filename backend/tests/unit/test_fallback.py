"""Task 10.3: deterministic fallback engine (design 10.5, 12.1).

Runs ``FallbackPlanner`` against ``InMemoryRepository`` seeded from
``sample-data/`` through the real tools and services. Requirements 7.4, 7.5,
7.11, 8.5, 8.6, 8.7, 8.8.
"""

from __future__ import annotations

import io
from datetime import datetime, timezone
from typing import Any

import pytest

from agents.fallback import (ADVISORY_LABEL, MAX_ANSWER_WORDS, MAX_CITATIONS, NO_MATCH_TEXT,
                             FallbackPlanner, cap_words, classify_question)
from agents.planner import PlanContext, PlannedAnswer
from repositories.memory import InMemoryRepository
from services.boards import BoardService
from services.search import SearchService
from services.threads import ThreadService
from shared.clock import FixedClock
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError
from shared.logging import StructuredLogger
from tools.budget import BudgetExhausted, BudgetLimits, ToolBudget
from tools.community_tools import CommunityTools

KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})
NOW = datetime(2025, 3, 20, 12, 0, tzinfo=timezone.utc)
TERMINAL_ROOT = "5eed0000-0000-4000-8000-000000000001"
BOARD_IDS = {"TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"}


class CallLog:
    """Wraps ``CommunityTools`` and records tool names in call order."""

    def __init__(self, tools: CommunityTools) -> None:
        self._tools = tools
        self.names: list[str] = []

    def call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
        self.names.append(name)
        return self._tools.call(name, arguments, budget)


class Env:
    def __init__(self) -> None:
        self.repo = InMemoryRepository.from_sample_data()
        self.clock = FixedClock(NOW)
        self.tools = CallLog(CommunityTools(
            BoardService(self.repo, KEYRING), ThreadService(self.repo, KEYRING),
            SearchService(self.repo, KEYRING), clock=self.clock,
            logger=StructuredLogger(io.StringIO())))
        self.planner = FallbackPlanner(clock=self.clock)

    def ask(self, question: str, context: Any = None, **limits: int) -> PlannedAnswer:
        budget = ToolBudget(self.repo.work, limits=BudgetLimits(**limits)) if limits \
            else ToolBudget(self.repo.work)
        return self.planner.plan(question, context, self.tools, budget)


@pytest.fixture
def env() -> Env:
    return Env()


def assert_contract(result: PlannedAnswer) -> None:
    """Shape, bounds, and grounding of every fallback answer."""
    body = result.to_response()
    assert set(body) == {"answer", "mode", "citations", "observedAt", "availability"}
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": "LIVE_AI_UNAVAILABLE"}
    assert body["observedAt"] == "2025-03-20T12:00:00.000Z"
    assert len(body["answer"].split()) <= MAX_ANSWER_WORDS
    assert len(body["citations"]) <= MAX_CITATIONS
    posts = result.grounding.by_post_id()
    for citation in body["citations"]:
        assert citation["boardId"] in BOARD_IDS and citation["label"]
        if "postId" in citation:
            item = posts[citation["postId"]]  # cited post was retrieved in this request
            assert citation["threadId"] == item.threadId and citation["boardId"] == item.boardId
            assert citation["threadId"] != citation["postId"] or item.is_root


def test_community_summary(env: Env) -> None:
    result = env.ask("What is everyone discussing today?")
    assert_contract(result)
    assert env.tools.names == ["list_boards", "get_recent_posts"]
    assert result.answer.startswith("Recent retrieved NIGHTLINE activity includes ")
    assert "Across 5 boards there are" in result.answer
    assert len(result.citations) == MAX_CITATIONS
    created = [result.grounding.by_post_id()[c["postId"]].createdAt for c in result.citations]
    assert created == sorted(created, reverse=True)  # newest first, service order


def test_board_summary_names_board_and_counts(env: Env) -> None:
    result = env.ask("Summarize the latest Cloud Lab discussions")
    assert_contract(result)
    assert env.tools.names == ["list_boards", "summarize_board"]
    assert result.answer.startswith("Cloud Lab (CLOUD_LAB) has ")
    assert "threads and" in result.answer and "recent activity at " in result.answer
    assert '"Serverless cold starts in practice" by LambdaLou' in result.answer
    assert result.citations and all(c["boardId"] == "CLOUD_LAB" for c in result.citations)
    assert all(c["threadId"] == c["postId"] for c in result.citations)  # roots


def test_topic_discovery_serverless(env: Env) -> None:
    result = env.ask("Find discussions about serverless")
    assert_contract(result)
    assert env.tools.names == ["list_boards", "search_posts"]
    assert result.answer.startswith("The bounded search found ")
    assert 'matching "serverless"' in result.answer
    ids = [c["postId"] for c in result.citations]
    assert "5eed0000-0000-4000-8000-000000000006" in ids  # "Serverless cold starts in practice"
    for c in result.citations:
        assert "serverless" in result.grounding.by_post_id()[c["postId"]].text.lower() or \
            "serverless" in (result.grounding.by_post_id()[c["postId"]].title or "").lower()


def test_thread_help_with_thread_context(env: Env) -> None:
    result = env.ask("What are people saying in this thread?", {"threadId": TERMINAL_ROOT})
    assert_contract(result)
    assert env.tools.names == ["list_boards", "get_thread"]
    assert result.answer.startswith(
        'In the retrieved thread "Preserving a terminal workflow" on Tech Talk (TECH_TALK), '
        "NightOwl_7, ByteMason, and carrier_lost discuss ")
    assert "NightOwl_7 wrote: " in result.answer and "ByteMason replied: " in result.answer
    assert [c["postId"] for c in result.citations][0] == TERMINAL_ROOT
    assert all(c["threadId"] == TERMINAL_ROOT for c in result.citations)
    assert result.citations[1]["label"] == 'Reply by ByteMason in "Preserving a terminal workflow"'


def test_thread_on_wrong_board_is_rejected(env: Env) -> None:
    with pytest.raises(SafeError) as info:
        env.ask("Summarize this thread", PlanContext(boardId="CLOUD_LAB", threadId=TERMINAL_ROOT))
    assert info.value.code is ErrorCode.VALIDATION_ERROR


def test_board_guidance_ai_agents(env: Env) -> None:
    result = env.ask("Which board should I visit to discuss AI agents?")
    assert_contract(result)
    assert env.tools.names == ["list_boards", "get_recent_posts"]
    assert result.answer.startswith(
        "Based on current board descriptions, AI Frontier (AI_FRONTIER) is the closest match "
        "because its description mentions ai and agents.")
    assert result.citations[0] == {"boardId": "AI_FRONTIER", "label": "AI Frontier board"}
    assert result.citations[1]["boardId"] == "AI_FRONTIER"


def test_no_match_offers_real_boards_and_no_citations(env: Env) -> None:
    result = env.ask("Find discussions about quantum knitting")
    assert_contract(result)
    assert result.answer.startswith(NO_MATCH_TEXT)
    assert 'No posts matched "quantum knitting".' in result.answer
    assert "Available boards: TECH_TALK, CLOUD_LAB, AI_FRONTIER, RETRO_CORNER, COMMUNITY." in result.answer
    assert result.citations == ()


def test_moderation_question_is_advisory_only_and_writes_nothing(env: Env) -> None:
    before = env.repo.work.snapshot()
    result = env.ask("Should this post be flagged?", {"threadId": TERMINAL_ROOT})
    after = env.repo.work.snapshot()
    assert_contract(result)
    assert result.answer.startswith(ADVISORY_LABEL + ": ")
    assert "No post or report was changed" in result.answer
    assert set(env.tools.names) <= {"list_boards", "get_thread", "search_posts"}
    assert after["write"] == before["write"] and after["transact_write"] == before["transact_write"]
    assert classify_question("Please report this spam post", []).intent == "moderation"


def test_repeat_runs_are_deterministic() -> None:
    questions = [
        ("What is everyone discussing today?", None),
        ("Summarize the latest Cloud Lab discussions", None),
        ("Find discussions about serverless", None),
        ("Help me with this thread", {"threadId": TERMINAL_ROOT}),
        ("Which board should I visit to discuss AI agents?", None),
        ("Find discussions about quantum knitting", None),
    ]
    first, second = Env(), Env()
    second.clock.advance(hours=5)  # observedAt is excluded from the comparison
    for question, context in questions:
        a = first.ask(question, context)
        b = second.ask(question, context)
        again = first.ask(question, context)
        assert (a.answer, a.citations) == (b.answer, b.citations) == (again.answer, again.citations)
        assert a.observedAt != b.observedAt


def test_budget_exhaustion_propagates(env: Env) -> None:
    with pytest.raises(BudgetExhausted):
        env.ask("Find discussions about serverless", tool_calls=1)


def test_cap_words_keeps_limit() -> None:
    capped = cap_words(" ".join(["w"] * 500))
    assert len(capped.split()) == MAX_ANSWER_WORDS and capped.endswith(" ...")
