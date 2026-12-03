"""Task 10.1: ToolBudget and P0 Sysop tool adapters (design 10.3, 10.4, 11.2).

Runs against the in-memory repository seeded from ``sample-data/`` and the real
Board/Thread/Search services. Requirements 7.2, 9.3, 9.4, 9.5.
"""

from __future__ import annotations

import io
import json
from datetime import datetime, timezone
from typing import Any

import pytest

from repositories.memory import InMemoryRepository
from services.boards import BoardService
from services.search import SearchService
from services.threads import ThreadService
from shared.clock import FixedClock
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError
from shared.logging import ALLOWED_FIELDS, StructuredLogger
from tools.budget import DEFAULT_LIMITS, BudgetBound, BudgetExhausted, BudgetLimits, ToolBudget
from tools.community_tools import TOOL_NAMES, UNTRUSTED_LABEL, CommunityTools, _truncate

KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})
NOW = datetime(2025, 1, 15, 12, 0, tzinfo=timezone.utc)
ROOT_ID = "5eed0000-0000-4000-8000-000000000001"

ITEM_KEYS = {"postId", "threadId", "boardId", "handle", "title", "excerpt", "content", "createdAt"}
BOARD_KEYS = {"boardId", "name", "description", "threadCount", "messageCount", "latestActivityAt"}
ENVELOPE_KEYS = {"tool", "dataLabel", "observedAt", "bounded", "boards", "unavailable", "results",
                 "hasMore", "search", "posts", "root", "replies", "hasMoreReplies", "board",
                 "counts", "recentRoots"}
OTHER_KEYS = {"partial", "truncated", "reason", "rootsReturned"}
ALLOWED_KEYS = ITEM_KEYS | BOARD_KEYS | ENVELOPE_KEYS | OTHER_KEYS
FORBIDDEN_KEYS = {"userId", "user_id", "PK", "SK", "GSI1PK", "GSI1SK", "GSI2PK", "GSI2SK",
                  "thread_title", "nextCursor", "sessionId", "credentialHash", "status", "score"}


class Recorder:
    """Pass-through proxy that records which service methods were called."""

    def __init__(self, target: Any, calls: list[str]) -> None:
        self._target = target
        self._calls = calls

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._target, name)
        if not callable(attr):
            return attr

        def wrapped(*args: Any, **kwargs: Any) -> Any:
            self._calls.append(name)
            return attr(*args, **kwargs)
        return wrapped


@pytest.fixture
def repo() -> InMemoryRepository:
    return InMemoryRepository.from_sample_data()


@pytest.fixture
def env(repo: InMemoryRepository) -> dict[str, Any]:
    calls: list[str] = []
    stream = io.StringIO()
    tools = CommunityTools(
        Recorder(BoardService(repo, KEYRING), calls),
        Recorder(ThreadService(repo, KEYRING), calls),
        Recorder(SearchService(repo, KEYRING), calls),
        clock=FixedClock(NOW), logger=StructuredLogger(stream))
    return {"tools": tools, "calls": calls, "stream": stream, "repo": repo}


def budget(repo: InMemoryRepository, **limits: int) -> ToolBudget:
    return ToolBudget(repo.work, limits=BudgetLimits(**limits) if limits else DEFAULT_LIMITS)


def keys_in(value: Any) -> set[str]:
    if isinstance(value, dict):
        return set(value) | {k for v in value.values() for k in keys_in(v)}
    if isinstance(value, list):
        return {k for v in value for k in keys_in(v)}
    return set()


def log_entries(stream: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


def a_reply_id(repo: InMemoryRepository) -> str:
    return ThreadService(repo, KEYRING).get_thread(ROOT_ID)["replies"][0]["postId"]


# --------------------------------------------------------------------------- registry


def test_registry_has_exactly_the_five_p0_tools() -> None:
    assert TOOL_NAMES == ("list_boards", "search_posts", "get_recent_posts", "get_thread",
                          "summarize_board")
    schemas = CommunityTools.schemas()
    assert [s["name"] for s in schemas] == list(TOOL_NAMES)
    assert "flag_post" not in TOOL_NAMES
    for s in schemas:
        assert s["parameters"]["type"] == "object"
        assert s["parameters"]["additionalProperties"] is False
    by_name = {s["name"]: s["parameters"] for s in schemas}
    assert by_name["search_posts"]["properties"]["query"] == {"type": "string", "minLength": 2,
                                                               "maxLength": 100}
    assert by_name["search_posts"]["required"] == ["query"]
    assert by_name["get_thread"]["required"] == ["threadId"]
    assert by_name["summarize_board"]["required"] == ["boardId"]


def test_default_limits_match_design() -> None:
    assert DEFAULT_LIMITS == BudgetLimits(tool_calls=6, posts=100, content_chars=24_000,
                                          queries=20, search_entries=1_000, search_term_queries=10)


# --------------------------------------------------------------------------- results


def test_each_tool_returns_labeled_public_data_only(env: dict[str, Any], repo) -> None:
    tools: CommunityTools = env["tools"]
    b = budget(repo)
    results = [
        tools.call("list_boards", {}, b),
        tools.call("search_posts", {"query": "first"}, b),
        tools.call("get_recent_posts", {"limit": 5}, b),
        tools.call("get_thread", {"threadId": ROOT_ID}, b),
        tools.call("summarize_board", {"boardId": "CLOUD_LAB"}, b),
    ]
    for result, name in zip(results, TOOL_NAMES):
        assert result["tool"] == name
        assert result["dataLabel"] == UNTRUSTED_LABEL
        assert result["observedAt"] == "2025-01-15T12:00:00.000Z"
        assert isinstance(result["bounded"], bool)
        found = keys_in(result)
        assert found <= ALLOWED_KEYS, found - ALLOWED_KEYS
        assert not found & FORBIDDEN_KEYS
    boards, search, recent, thread, summary = results
    assert len(boards["boards"]) == 5 and not boards["bounded"]
    assert search["results"] and all(len(r["excerpt"]) <= 240 for r in search["results"])
    assert len(recent["posts"]) == 5 and recent["bounded"] is True  # more roots exist
    created = [p["createdAt"] for p in recent["posts"]]
    assert created == sorted(created, reverse=True)
    assert thread["root"]["postId"] == ROOT_ID and len(thread["replies"]) == 2
    assert all(r["threadId"] == ROOT_ID for r in thread["replies"])
    assert summary["counts"] == {"threadCount": 3, "messageCount": 7, "rootsReturned": 3}
    assert all(p["postId"] == p["threadId"] and p["boardId"] == "CLOUD_LAB"
               for p in summary["recentRoots"])


def test_get_thread_reply_limit_zero_reads_root_without_reply_query(env, repo) -> None:
    b = budget(repo)
    result = env["tools"].call("get_thread", {"threadId": ROOT_ID, "replyLimit": 0}, b)
    assert result["replies"] == [] and result["root"]["postId"] == ROOT_ID
    assert b.queries == 0


def test_get_thread_rejects_a_reply_id(env, repo) -> None:
    reply = a_reply_id(repo)
    with pytest.raises(SafeError) as err:
        env["tools"].call("get_thread", {"threadId": reply}, budget(repo))
    assert err.value.code is ErrorCode.ROOT_POST_REQUIRED


def test_truncate_caps_length_and_collapses_whitespace() -> None:
    assert _truncate("a  b\n c", 240) == "a b c"
    out = _truncate("x" * 900, 800)
    assert len(out) == 800 and out.endswith("...")


# --------------------------------------------------------------------------- validation


INVALID_CALLS = [
    ("list_boards", {"extra": 1}),
    ("list_boards", ["not", "an", "object"]),
    ("search_posts", {}),
    ("search_posts", {"query": "a"}),
    ("search_posts", {"query": "x" * 101}),
    ("search_posts", {"query": 42}),
    ("search_posts", {"query": "aws", "boardId": "SECRET_BOARD"}),
    ("search_posts", {"query": "aws", "limit": 21}),
    ("search_posts", {"query": "aws", "limit": True}),
    ("search_posts", {"query": "aws", "limit": "5"}),
    ("search_posts", {"query": "aws", "url": "http://169.254.169.254/"}),
    ("get_recent_posts", {"limit": 0}),
    ("get_recent_posts", {"boardId": None}),
    ("get_thread", {}),
    ("get_thread", {"threadId": "THREAD#1"}),
    ("get_thread", {"threadId": ROOT_ID, "replyLimit": 31}),
    ("summarize_board", {}),
    ("summarize_board", {"boardId": "cloud_lab"}),
    ("summarize_board", {"boardId": "CLOUD_LAB", "postLimit": 50}),
]


@pytest.mark.parametrize(("name", "args"), INVALID_CALLS)
def test_invalid_arguments_rejected_before_any_service_call(env, repo, name, args) -> None:
    b = budget(repo)
    before = repo.work.snapshot()
    with pytest.raises(SafeError) as err:
        env["tools"].call(name, args, b)
    assert err.value.code is ErrorCode.VALIDATION_ERROR
    assert env["calls"] == []
    assert repo.work.snapshot() == before
    assert b.tool_calls == 1  # invalid calls still count


def test_unknown_tool_is_denied_counted_and_not_logged_verbatim(env, repo) -> None:
    b = budget(repo)
    with pytest.raises(SafeError) as err:
        env["tools"].call("read_env_secrets", {}, b)
    assert err.value.code is ErrorCode.VALIDATION_ERROR and env["calls"] == []
    assert b.tool_calls == 1
    (entry,) = log_entries(env["stream"])
    assert entry["toolName"] == "unknown" and entry["outcome"] == "invalid"
    assert "read_env_secrets" not in env["stream"].getvalue()


# --------------------------------------------------------------------------- bounds


def test_seventh_tool_call_is_not_executed(env, repo) -> None:
    b = budget(repo)
    with pytest.raises(SafeError):
        env["tools"].call("search_posts", {"query": "a"}, b)  # invalid, still counted
    for _ in range(5):
        env["tools"].call("get_thread", {"threadId": ROOT_ID, "replyLimit": 0}, b)
    calls_before, work_before = list(env["calls"]), repo.work.snapshot()
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("list_boards", {}, b)
    assert err.value.bound is BudgetBound.TOOL_CALLS
    assert err.value.code is ErrorCode.SYSOP_UNAVAILABLE and err.value.retryable
    assert env["calls"] == calls_before and repo.work.snapshot() == work_before
    assert b.tool_calls == 6


def test_post_bound_truncates_then_stops(env, repo) -> None:
    b = budget(repo, posts=3)
    result = env["tools"].call("get_recent_posts", {"limit": 10}, b)
    assert len(result["posts"]) == 3 and result["bounded"] is True
    assert b.posts == 3
    calls_before = list(env["calls"])
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("search_posts", {"query": "first"}, b)
    assert err.value.bound is BudgetBound.POSTS and env["calls"] == calls_before


def test_repeated_posts_are_counted_once(env, repo) -> None:
    b = budget(repo)
    env["tools"].call("get_thread", {"threadId": ROOT_ID}, b)
    env["tools"].call("get_thread", {"threadId": ROOT_ID}, b)
    assert b.posts == 3


def test_content_character_bound_truncates_then_stops(env, repo) -> None:
    b = budget(repo, content_chars=300)
    result = env["tools"].call("get_recent_posts", {"limit": 10}, b)
    assert result["bounded"] is True and 0 < len(result["posts"]) < 10
    assert b.content_chars <= 300
    b.content_chars = 300  # exactly at the limit
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("list_boards", {}, b)
    assert err.value.bound is BudgetBound.CONTENT_CHARS


def test_get_thread_root_over_content_bound_raises(env, repo) -> None:
    b = budget(repo, content_chars=10)
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("get_thread", {"threadId": ROOT_ID}, b)
    assert err.value.bound is BudgetBound.CONTENT_CHARS


def test_repository_query_bound_measured_from_work_counters(env, repo) -> None:
    b = budget(repo)
    for _ in range(4):
        env["tools"].call("list_boards", {}, b)  # five activity Queries each
    assert b.queries == 20
    calls_before = list(env["calls"])
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("get_recent_posts", {"boardId": "TECH_TALK"}, b)
    assert err.value.bound is BudgetBound.REPOSITORY_QUERIES and env["calls"] == calls_before


def test_search_entry_bound_and_measured_delta(env, repo) -> None:
    b = budget(repo)
    before = repo.work.entries_inspected
    env["tools"].call("search_posts", {"query": "first"}, b)
    inspected = repo.work.entries_inspected - before
    assert inspected > 0 and b.search_entries == inspected
    tight = budget(repo, search_entries=449)  # below one search's worst case (3 x 150)
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("search_posts", {"query": "first"}, tight)
    assert err.value.bound is BudgetBound.SEARCH_ENTRIES


def test_search_term_query_bound(env, repo) -> None:
    b = budget(repo)
    for _ in range(3):
        env["tools"].call("search_posts", {"query": "first board every"}, b)
    assert b.search_term_queries == 9
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("search_posts", {"query": "first"}, b)
    assert err.value.bound is BudgetBound.SEARCH_TERM_QUERIES


def test_deadline_stops_retrieval(env, repo) -> None:
    now = [100.0]
    b = ToolBudget(repo.work, deadline_seconds=12.5, monotonic=lambda: now[0])
    env["tools"].call("list_boards", {}, b)
    now[0] = 112.5
    calls_before = list(env["calls"])
    with pytest.raises(BudgetExhausted) as err:
        env["tools"].call("list_boards", {}, b)
    assert err.value.bound is BudgetBound.DEADLINE and env["calls"] == calls_before
    assert b.remaining_seconds() == 0.0


# --------------------------------------------------------------------------- logging


def test_logs_contain_only_non_sensitive_metadata(env, repo) -> None:
    b = budget(repo, posts=2)
    thread = env["tools"].call("get_thread", {"threadId": ROOT_ID}, b)
    with pytest.raises(BudgetExhausted):
        env["tools"].call("get_recent_posts", {}, b)
    entries = log_entries(env["stream"])
    assert [e["outcome"] for e in entries] == ["bounded", "budget_exhausted"]
    first, second = entries
    assert first["toolName"] == "get_thread" and first["resultCount"] == 2
    assert first["bounded"] is True and isinstance(first["toolLatencyMs"], (int, float))
    assert second["reasonCategory"] == "POSTS" and second["errorCode"] == "SYSOP_UNAVAILABLE"
    allowed = ALLOWED_FIELDS | {"timestamp", "level", "event", "requestId"}
    assert all(set(e) <= allowed for e in entries)
    text = env["stream"].getvalue()
    root = thread["root"]
    for secret in (root["title"], root["handle"], root["content"][:40], ROOT_ID):
        assert secret not in text
