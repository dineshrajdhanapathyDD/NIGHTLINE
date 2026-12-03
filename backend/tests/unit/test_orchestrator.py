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


INVENTED_ANSWER = "User bob99 posted that AWS Lambda costs 5 dollars per month on CLOUD_LAB."


def test_uncited_live_answer_without_tools_falls_back_as_ungrounded() -> None:
    env = Env()
    factory, runs = scripted(lambda tools: json.dumps({"answer": INVENTED_ANSWER, "citations": []}))
    body = env.orchestrator(factory).answer("What does AWS Lambda cost?")
    assert len(runs) == 1
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": "LIVE_AI_UNGROUNDED"}
    assert "bob99" not in body["answer"] and "5 dollars" not in body["answer"]
    assert_grounded(env, body)
    entry = env.request_log()
    assert entry["fallback"] is True and entry["reasonCategory"] == "LIVE_AI_UNGROUNDED"


def test_uncited_live_answer_after_retrieval_is_canonical_no_match() -> None:
    from agents.fallback import NO_MATCH_TEXT

    env = Env()

    def retrieve(tools: dict[str, Any]) -> str:
        tools["list_boards"]({})
        tools["search_posts"]({"query": "zebrafishquasar"})
        return json.dumps({"answer": INVENTED_ANSWER, "citations": []})
    factory, _ = scripted(retrieve)
    body = env.orchestrator(factory).answer("What does AWS Lambda cost?")
    assert body["mode"] == "live" and body["citations"] == []
    assert body["availability"] == {"status": "available", "reason": None}
    assert body["answer"].startswith(NO_MATCH_TEXT) and "bob99" not in body["answer"]
    assert "(CLOUD_LAB)" in body["answer"]


class _FixedPlanner:
    """Planner returning a prepared answer, for the orchestrator's citation guard."""

    def __init__(self, mode: str, citations: tuple[dict[str, str], ...], grounding: Any) -> None:
        self._mode, self._citations, self._grounding = mode, citations, grounding
        self.calls = 0

    def plan(self, question: str, context: Any, tools: Any, budget: Any) -> Any:
        from agents.planner import PlannedAnswer

        self.calls += 1
        availability = ({"status": "available", "reason": None} if self._mode == "live"
                        else {"status": "degraded", "reason": "X"})
        return PlannedAnswer("answer", self._citations, self._mode, format_timestamp(NOW),
                             availability, self._grounding)


def _grounding() -> Any:
    from agents.planner import GroundingItem, GroundingSet

    item = GroundingItem(TERMINAL_ROOT, TERMINAL_ROOT, "TECH_TALK", "h", "T", "x",
                         format_timestamp(NOW))
    return GroundingSet(("TECH_TALK",), (item,))


GOOD = {"boardId": "TECH_TALK", "threadId": TERMINAL_ROOT, "postId": TERMINAL_ROOT, "label": "T"}
UNGROUNDED_CITATIONS = [
    {**GOOD, "postId": "00000000-0000-4000-8000-0000000000ff"},          # not retrieved
    {**GOOD, "threadId": "00000000-0000-4000-8000-0000000000ff"},        # thread mismatch
    {**GOOD, "boardId": "CLOUD_LAB"},                                    # board mismatch
    {"boardId": "CLOUD_LAB", "label": "Cloud Lab board"},                # board not retrieved
    {"boardId": "TECH_TALK", "threadId": TERMINAL_ROOT, "label": "T"},   # thread without post
]


def test_citation_guard_accepts_grounded_post_and_board_citations() -> None:
    from agents.orchestrator import citations_grounded
    from agents.planner import PlannedAnswer

    board = {"boardId": "TECH_TALK", "label": "Tech Talk board"}
    upper = {**GOOD, "postId": TERMINAL_ROOT.upper(), "threadId": TERMINAL_ROOT.upper()}
    planned = PlannedAnswer("a", (GOOD, board, upper), "live", format_timestamp(NOW),
                            {"status": "available", "reason": None}, _grounding())
    assert citations_grounded(planned)


@pytest.mark.parametrize("citation", UNGROUNDED_CITATIONS)
def test_citation_guard_sends_ungrounded_live_citation_to_fallback(citation: dict[str, str]) -> None:
    env = Env()
    live = _FixedPlanner("live", (citation,), _grounding())
    body = env.orchestrator(live=live).answer("What do people say about terminals?")
    assert live.calls == 1
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": "LIVE_AI_INVALID_CITATIONS"}
    assert_grounded(env, body)


@pytest.mark.parametrize("citation", UNGROUNDED_CITATIONS)
def test_citation_guard_makes_ungrounded_fallback_unavailable(citation: dict[str, str]) -> None:
    env = Env(AiConfig())
    fallback = _FixedPlanner("fallback", (citation,), _grounding())
    orchestrator = SysopOrchestrator(env.tools, env.repo.work, ai_config=env.ai, status_repo=env.repo,
                                     region=REGION, live_planner=None, clock=env.clock,
                                     logger=env.logger, fallback_factory=lambda reason: fallback)
    with pytest.raises(SafeError) as err:
        orchestrator.answer("What do people say about terminals?")
    assert err.value.code is ErrorCode.SYSOP_UNAVAILABLE
    entry = env.request_log()
    assert entry["outcome"] == "unavailable" and entry["errorCode"] == "UNGROUNDED_CITATION"


def test_live_output_limit_falls_back_with_distinct_reason() -> None:
    from strands.types.exceptions import MaxTokensReachedException

    env = Env()

    def truncated(tools: dict[str, Any]) -> str:
        tools["search_posts"]({"query": "terminal"})
        raise MaxTokensReachedException("max_tokens reached zebrafishquasar")
    factory, runs = scripted(truncated)
    body = env.orchestrator(factory).answer("Find discussions about terminal")
    assert len(runs) == 1
    assert body["mode"] == "fallback"
    assert body["availability"] == {"status": "degraded", "reason": "LIVE_AI_OUTPUT_LIMIT"}
    assert body["citations"]
    assert_grounded(env, body)
    assert env.tool_names.count("search_posts") == 1  # fallback reused the live search result
    live_failure = [e for e in env.log_entries() if e["event"] == "sysop_live"][-1]
    assert live_failure["errorClass"] == "MaxTokensReachedException"
    assert "max_tokens" not in env.log.getvalue() and "zebrafishquasar" not in env.log.getvalue()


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


# --------------------------------------------------------------------------- metrics wiring


def _metrics() -> tuple[Any, io.StringIO]:
    from shared.metrics import MetricsEmitter

    stream = io.StringIO()
    return MetricsEmitter(stream, enabled=True, clock=FixedClock(NOW)), stream


def _metric_records(stream: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in stream.getvalue().splitlines() if line]


def _metered_orchestrator(env: Env, metrics: Any, factory: Any = None) -> SysopOrchestrator:
    tools = CommunityTools(BoardService(env.repo, KEYRING), ThreadService(env.repo, KEYRING),
                           SearchService(env.repo, KEYRING, clock=env.clock),
                           clock=env.clock, logger=env.logger, metrics=metrics)
    live = (LivePlanner(env.ai, agent_factory=factory, clock=env.clock, logger=env.logger,
                        region_name=REGION) if factory is not None else None)
    return SysopOrchestrator(tools, env.repo.work, ai_config=env.ai, status_repo=env.repo,
                             region=REGION, live_planner=live, clock=env.clock,
                             logger=env.logger, metrics=metrics)


def test_fallback_answer_emits_one_sysop_fallback_metric_without_content() -> None:
    env = Env(AiConfig(), healthy=False)
    metrics, stream = _metrics()
    token = request_context.set_current(request_context.RequestContext("req-metrics-0001",
                                                                       route="POST /sysop/chat"))
    try:
        body = _metered_orchestrator(env, metrics).answer(SECRET_QUESTION)
    finally:
        request_context.reset_current(token)
    assert body["mode"] == "fallback"
    recs = _metric_records(stream)
    fallback = [r for r in recs if "SysopFallback" in r]
    assert len(fallback) == 1
    assert fallback[0]["route"] == "POST /sysop/chat" and fallback[0]["outcome"] == "fallback"
    text = stream.getvalue()
    assert "zebrafishquasar" not in text and "req-metrics-0001" not in text
    for citation in body["citations"]:
        assert citation["postId"] not in text


def test_live_answer_emits_no_fallback_metric_and_tool_metrics_per_call() -> None:
    env = Env()
    metrics, stream = _metrics()
    factory, _ = scripted(search_then_cite)
    body = _metered_orchestrator(env, metrics, factory).answer("What do people say about terminals?")
    assert body["mode"] == "live"
    recs = _metric_records(stream)
    assert not [r for r in recs if "SysopFallback" in r]
    tools = [r for r in recs if "ToolCalls" in r]
    assert [(r["tool"], r["outcome"]) for r in tools] == [("search_posts", "ok")]
    assert "terminal" not in stream.getvalue().replace("ToolCalls", "")


def test_tool_metrics_cover_invalid_and_unknown_calls() -> None:
    env = Env(AiConfig(), healthy=False)
    metrics, stream = _metrics()
    tools = CommunityTools(BoardService(env.repo, KEYRING), ThreadService(env.repo, KEYRING),
                           SearchService(env.repo, KEYRING, clock=env.clock),
                           clock=env.clock, logger=env.logger, metrics=metrics)
    budget = ToolBudget(env.repo.work)
    tools.call("list_boards", {}, budget)
    for name, args in (("read_env", {"name": "SECRET_X"}), ("search_posts", {"query": "x"})):
        with pytest.raises(SafeError):
            tools.call(name, args, budget)
    recs = [r for r in _metric_records(stream) if "ToolCalls" in r]
    assert [(r["tool"], r["outcome"]) for r in recs] == [
        ("list_boards", "ok"), ("unknown", "invalid"), ("search_posts", "invalid")]
    assert all(r["ToolCalls"] == 1 and r["ToolLatencyMs"] >= 0 for r in recs)
    assert "read_env" not in stream.getvalue() and "SECRET_X" not in stream.getvalue()
    assert budget.tool_calls == 3  # invalid and unknown calls still count
