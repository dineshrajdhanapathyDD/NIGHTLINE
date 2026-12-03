"""Task 10.6: Sysop orchestrator and ``POST /sysop/chat`` handler (design 10.3-10.7).

The orchestrator runs against ``InMemoryRepository`` seeded from ``sample-data/``
through the real services and tools. The live model is a scripted
``AgentFactory`` (no Bedrock, no network). Handler tests go through the real
Lambda ``handler(event, context)``. Requirements 7.1, 7.6-7.9, 8.8, 8.9, 9.7, 18.3.
"""

from __future__ import annotations

import io
import json
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable

import pytest

from agents.orchestrator import (REASON_LIVE_BUDGET, REASON_LIVE_DISABLED, REASON_LIVE_NOT_VERIFIED,
                                 SysopOrchestrator)
from agents.strands_adapter import AgentSpec, LivePlanner, model_fingerprint
from handlers import composition, maintenance, session, sysop
from handlers.composition import Dependencies
from repositories.memory import InMemoryRepository
from repositories.ports import AiHealth
from shared import request_context
from services.boards import BoardService
from services.search import SearchService
from services.threads import ThreadService
from shared.clock import FixedClock, format_timestamp
from shared.config import AiConfig, AppConfig
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError
from shared.logging import StructuredLogger
from shared.secrets import FakeSecretProvider
from tools.budget import BudgetBound, BudgetExhausted, ToolBudget
from tools.community_tools import CommunityTools

KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})
NOW = datetime(2025, 3, 20, 12, 0, tzinfo=timezone.utc)
REGION = "us-west-2"
MODEL_ID = "example.text-model-v1:0"  # test-only identifier, not a real model
LIVE = AiConfig(live_ai_enabled=True, bedrock_model_id=MODEL_ID)
TERMINAL_ROOT = "5eed0000-0000-4000-8000-000000000001"
SECRET_QUESTION = "Find discussions about terminal zebrafishquasar"
RESPONSE_KEYS = {"answer", "mode", "citations", "observedAt", "availability"}


# --------------------------------------------------------------------------- scripted live model


class ScriptedRun:
    def __init__(self, spec: AgentSpec, script: Callable[[dict[str, Any]], str]) -> None:
        self.spec = spec
        self._script = script

    def run(self, prompt: list[dict[str, Any]]) -> str:
        return self._script({t.name: t.handler for t in self.spec.tools})

    def cancel(self) -> None:
        pass


def scripted(script: Callable[[dict[str, Any]], str]) -> tuple[Callable[[AgentSpec], ScriptedRun], list]:
    runs: list[ScriptedRun] = []

    def factory(spec: AgentSpec) -> ScriptedRun:
        run = ScriptedRun(spec, script)
        runs.append(run)
        return run
    return factory, runs


def search_then_cite(tools: dict[str, Any]) -> str:
    status, text = tools["search_posts"]({"query": "terminal"})
    assert status == "success"
    first = json.loads(text.split("\n")[1])["results"][0]
    return json.dumps({"answer": "Posts discuss terminal setups (observed).",
                       "citations": [{"postId": first["postId"], "threadId": first["threadId"]}]})


def boards_then_invent(tools: dict[str, Any]) -> str:
    tools["list_boards"]({})
    return json.dumps({"answer": "See this post.",
                       "citations": [{"postId": "00000000-0000-4000-8000-0000000000ff"}]})


# --------------------------------------------------------------------------- orchestrator env


class Env:
    def __init__(self, ai: AiConfig = LIVE, *, healthy: bool = True) -> None:
        self.repo = InMemoryRepository.from_sample_data()
        self.clock = FixedClock(NOW)
        self.log = io.StringIO()
        self.logger = StructuredLogger(self.log)
        self.ai = ai
        self.tool_names: list[str] = []
        community = CommunityTools(BoardService(self.repo, KEYRING), ThreadService(self.repo, KEYRING),
                                   SearchService(self.repo, KEYRING, clock=self.clock),
                                   clock=self.clock, logger=self.logger)
        env = self

        class Recording:
            def call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
                env.tool_names.append(name)
                return community.call(name, arguments, budget)

        self.tools = Recording()
        if healthy:
            self.repo.put_ai_health(AiHealth("live", format_timestamp(NOW),
                                             model_fingerprint(MODEL_ID, REGION)))

    def orchestrator(self, factory: Any = None, *, live: Any = "default",
                     **live_kw: Any) -> SysopOrchestrator:
        if live == "default":
            live = LivePlanner(self.ai, agent_factory=factory, clock=self.clock, logger=self.logger,
                               region_name=REGION, **live_kw)
        return SysopOrchestrator(self.tools, self.repo.work, ai_config=self.ai, status_repo=self.repo,
                                 region=REGION, live_planner=live, clock=self.clock,
                                 logger=self.logger)

    def log_entries(self) -> list[dict[str, Any]]:
        return [json.loads(line) for line in self.log.getvalue().splitlines()]

    def request_log(self) -> dict[str, Any]:
        return [e for e in self.log_entries() if e["event"] == "sysop.request"][-1]


def assert_grounded(env: Env, body: dict[str, Any]) -> None:
    assert set(body) == RESPONSE_KEYS
    assert body["observedAt"] == format_timestamp(NOW)
    for citation in body["citations"]:
        post_id = citation.get("postId")
        if post_id is not None:
            post = env.repo.get_post(post_id)
            assert post is not None and post.thread_id == citation["threadId"]


# --------------------------------------------------------------------------- orchestrator


def test_live_success_returns_live_mode_with_grounded_citations() -> None:
    env = Env()
    factory, runs = scripted(search_then_cite)
    writes_before = (env.repo.work.write, env.repo.work.transact_write)
    body = env.orchestrator(factory).answer("What do people say about terminals?")
    assert len(runs) == 1
    assert body["mode"] == "live"
    assert body["availability"] == {"status": "available", "reason": None}
    assert len(body["citations"]) == 1
    assert_grounded(env, body)
    assert (env.repo.work.write, env.repo.work.transact_write) == writes_before  # no write path
    entry = env.request_log()
    assert entry["mode"] == "live" and entry["fallback"] is False and entry["outcome"] == "ok"


def test_live_timeout_falls_back_within_the_request() -> None:
    env = Env()
    release = threading.Event()

    def hang(tools: dict[str, Any]) -> str:
        release.wait(5)
        return "{}"

    factory, _ = scripted(hang)
    started = time.monotonic()
    try:
        body = env.orchestrator(factory, live_deadline_seconds=0.2).answer(SECRET_QUESTION)
    finally:
        release.set()
    assert time.monotonic() - started < 14.0
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": "LIVE_AI_TIMEOUT"}
    assert_grounded(env, body)


def test_live_invalid_citations_fall_back_and_reuse_retrieved_results() -> None:
    env = Env()
    factory, runs = scripted(boards_then_invent)
    body = env.orchestrator(factory).answer("Find discussions about terminal")
    assert len(runs) == 1
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": "LIVE_AI_INVALID_CITATIONS"}
    assert "00000000-0000-4000-8000-0000000000ff" not in json.dumps(body)
    # fallback's list_boards was served from the live result, not executed again
    assert env.tool_names.count("list_boards") == 1
    assert body["citations"]
    assert_grounded(env, body)


@pytest.mark.parametrize("ai, healthy, reason", [
    (AiConfig(), True, REASON_LIVE_DISABLED),
    (LIVE, False, REASON_LIVE_NOT_VERIFIED),
])
def test_live_not_ready_uses_fallback_without_calling_the_model(ai, healthy, reason) -> None:
    env = Env(ai, healthy=healthy)
    factory, runs = scripted(search_then_cite)
    body = env.orchestrator(factory).answer("Find discussions about terminal")
    assert runs == []
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": reason}


def test_fallback_answers_with_real_seeded_citations() -> None:
    env = Env(AiConfig())
    body = env.orchestrator(live=None).answer("Find discussions about terminal")
    assert body["mode"] == "fallback"
    assert 1 <= len(body["citations"]) <= 5
    assert any(c.get("threadId") == TERMINAL_ROOT for c in body["citations"])
    assert_grounded(env, body)


def test_thread_context_answers_from_that_thread() -> None:
    env = Env(AiConfig())
    body = env.orchestrator(live=None).answer("Help me with this thread", "TECH_TALK", TERMINAL_ROOT)
    assert body["citations"] and all(c["threadId"] == TERMINAL_ROOT for c in body["citations"])


def test_budget_exhaustion_during_live_falls_back() -> None:
    class ExhaustingLive:
        def plan(self, *args: Any) -> Any:
            raise BudgetExhausted(BudgetBound.TOOL_CALLS)

    env = Env()
    body = env.orchestrator(live=ExhaustingLive()).answer("Find discussions about terminal")
    assert body["mode"] == "fallback"
    assert body["availability"]["reason"] == REASON_LIVE_BUDGET


def test_total_failure_raises_retryable_sysop_unavailable(monkeypatch) -> None:
    env = Env()

    def provider_down(tools: dict[str, Any]) -> str:
        raise RuntimeError("provider internals arn:aws:iam::123456789012:role/x")

    def storage_down(*_: Any) -> Any:
        raise RuntimeError("storage internals")

    monkeypatch.setattr(env.repo, "get_boards", storage_down)
    factory, _ = scripted(provider_down)
    with pytest.raises(SafeError) as info:
        env.orchestrator(factory).answer("Find discussions about terminal")
    err = info.value
    assert err.code is ErrorCode.SYSOP_UNAVAILABLE and err.status == 503
    assert err.retryable and err.headers("r")["Retry-After"] == str(err.retry_after)
    assert "123456789012" not in env.log.getvalue() and "internals" not in env.log.getvalue()
    assert env.request_log()["outcome"] == "unavailable"


@pytest.mark.parametrize("question, board, thread, field", [
    ("", None, None, "question"),
    ("x" * 1001, None, None, "question"),
    ("ok", "NOT_A_BOARD", None, "boardId"),
    ("ok", None, "not-an-id", "threadId"),
])
def test_invalid_question_or_context_is_rejected_before_retrieval(question, board, thread, field) -> None:
    env = Env()
    factory, runs = scripted(search_then_cite)
    with pytest.raises(SafeError) as info:
        env.orchestrator(factory).answer(question, board, thread)
    assert info.value.code is ErrorCode.VALIDATION_ERROR and field in info.value.fields
    assert runs == [] and env.tool_names == []


def test_question_of_exactly_1000_characters_is_accepted() -> None:
    env = Env(AiConfig())
    body = env.orchestrator(live=None).answer("terminal " + "a" * 991)
    assert body["mode"] == "fallback"


def test_logs_contain_no_question_answer_or_retrieved_text() -> None:
    env = Env()
    factory, _ = scripted(boards_then_invent)
    token = request_context.set_current(request_context.context_from_event(
        {"requestContext": {"requestId": "req-0123456789abcdef"}}))
    try:
        body = env.orchestrator(factory).answer(SECRET_QUESTION)
    finally:
        request_context.reset_current(token)
    text = env.log.getvalue()
    assert "zebrafishquasar" not in text
    assert body["answer"][:40] not in text
    entries = env.log_entries()
    assert {e.get("toolName") for e in entries if e["event"] == "sysop.tool"} >= {"list_boards"}
    for entry in entries:
        assert entry["requestId"] == "req-0123456789abcdef"
        assert set(entry) <= {"timestamp", "level", "event", "requestId", "route", "latencyMs",
                              "outcome", "errorCode", "reasonCategory", "toolName",
                              "toolLatencyMs", "resultCount", "fallback", "mode", "bounded"}


# --------------------------------------------------------------------------- handler

ORIGIN = "https://nightline.example.com"
PEPPER = "/nightline/dev/session-pepper"
CURSOR_KEY = "/nightline/dev/cursor-key"


def make_deps(ai: AiConfig = AiConfig(), factory: Any = None) -> Dependencies:
    config = AppConfig(env="dev", frontend_origin=ORIGIN, table_name="nightline-dev-main",
                       session_hash_pepper_parameter=PEPPER, cursor_signing_key_parameter=CURSOR_KEY,
                       ai=ai)
    return Dependencies(config=config, repository=InMemoryRepository(),
                        secrets=FakeSecretProvider({PEPPER: "p" * 48, CURSOR_KEY: "c" * 48}),
                        clock=FixedClock(NOW), logger=StructuredLogger(io.StringIO()),
                        version="0.1.0", region=REGION, sysop_agent_factory=factory)


@pytest.fixture
def deps():
    d = make_deps()
    composition.set_dependencies(d)
    assert maintenance.handler({"action": "seed"})["ok"] is True
    yield d
    composition.reset_dependencies()


def event(route_key: str, *, body: Any = None, cookie: str | None = None,
          origin: str | None = ORIGIN) -> dict[str, Any]:
    headers = {"content-type": "application/json"} if body is not None else {}
    if origin is not None:
        headers["origin"] = origin
    ev: dict[str, Any] = {"version": "2.0", "routeKey": route_key, "headers": headers,
                          "requestContext": {"requestId": "req-0123456789abcdef",
                                             "http": {"method": route_key.split(" ", 1)[0]}}}
    if body is not None:
        ev["body"] = json.dumps(body)
    if cookie:
        ev["cookies"] = [cookie]
    return ev


def call(module, ev) -> tuple[int, Any, dict[str, Any]]:
    res = module.handler(ev, None)
    body = json.loads(res["body"]) if res.get("body") else None
    assert res["headers"]["X-Request-Id"] == "req-0123456789abcdef"
    assert res["headers"]["Cache-Control"] == "no-store"
    return res["statusCode"], body, res


def guest(handle: str = "NightOwl_7") -> str:
    status, body, res = call(session, event("POST /sessions",
                                            body={"handle": handle, "accountType": "guest"}))
    assert status == 201, body
    return res["cookies"][0].split(";", 1)[0]


def chat(cookie: str | None, body: Any, origin: str | None = ORIGIN):
    return call(sysop, event("POST /sysop/chat", body=body, cookie=cookie, origin=origin))


def test_handler_end_to_end_fallback_with_in_memory_repository(deps) -> None:
    cookie = guest()
    status, body, _ = chat(cookie, {"question": "Find discussions about terminal"})
    assert status == 200, body
    assert set(body) == RESPONSE_KEYS and body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": REASON_LIVE_DISABLED}
    assert body["citations"]
    for c in body["citations"]:
        if "postId" in c:
            assert deps.repository.get_post(c["postId"]) is not None

    status, body, _ = chat(cookie, {"question": "Summarize this thread", "boardId": "TECH_TALK",
                                    "threadId": TERMINAL_ROOT})
    assert status == 200 and all(c["threadId"] == TERMINAL_ROOT for c in body["citations"])


def test_handler_live_mode_end_to_end() -> None:
    factory, runs = scripted(search_then_cite)
    d = make_deps(LIVE, factory)
    composition.set_dependencies(d)
    try:
        assert maintenance.handler({"action": "seed"})["ok"] is True
        d.repository.put_ai_health(AiHealth("live", format_timestamp(NOW),
                                            model_fingerprint(MODEL_ID, REGION)))
        status, body, _ = chat(guest(), {"question": "What do people say about terminals?"})
    finally:
        composition.reset_dependencies()
    assert status == 200 and body["mode"] == "live" and len(runs) == 1
    assert body["availability"] == {"status": "available", "reason": None}


def test_handler_requires_session(deps) -> None:
    status, body, _ = chat(None, {"question": "hello"})
    assert status == 401 and body["error"]["code"] == "UNAUTHENTICATED"


def test_handler_rejects_wrong_origin(deps) -> None:
    cookie = guest()
    status, body, _ = chat(cookie, {"question": "hello"}, origin="https://evil.example.com")
    assert status == 403 and body["error"]["code"] == "FORBIDDEN"
    status, _, _ = chat(cookie, {"question": "hello"}, origin=None)
    assert status == 403


def test_handler_rejects_unknown_fields_and_invalid_question(deps) -> None:
    cookie = guest()
    status, body, _ = chat(cookie, {"question": "hi", "flag": True})
    assert status == 400 and "flag" in body["error"]["fields"]
    status, body, _ = chat(cookie, {"boardId": "TECH_TALK"})
    assert status == 400 and "question" in body["error"]["fields"]
    status, body, _ = chat(cookie, {"question": "x" * 1001})
    assert status == 400 and "question" in body["error"]["fields"]


def test_handler_rate_limits_after_30_requests_per_hour(deps) -> None:
    cookie = guest()
    for _ in range(30):
        status, _, _ = chat(cookie, {"question": "What is new?"})
        assert status == 200
    status, body, res = chat(cookie, {"question": "What is new?"})
    assert status == 429 and body["error"]["code"] == "RATE_LIMITED"
    assert "Retry-After" in res["headers"]


def test_handler_total_failure_returns_503_retryable(deps, monkeypatch) -> None:
    cookie = guest()

    def storage_down(*_: Any) -> Any:
        raise RuntimeError("storage internals")

    monkeypatch.setattr(deps.repository, "get_boards", storage_down)
    status, body, res = chat(cookie, {"question": "Find discussions about terminal"})
    assert status == 503 and body["error"]["code"] == "SYSOP_UNAVAILABLE"
    assert res["headers"]["Retry-After"]
    assert "internals" not in res["body"]
