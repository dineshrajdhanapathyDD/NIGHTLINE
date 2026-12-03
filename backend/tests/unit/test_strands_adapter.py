"""Task 10.5: Strands Bedrock adapter and model verification job (design 10.2-10.7).

No Bedrock or network calls: the live planner runs either with a scripted
``AgentFactory`` or with a real Strands ``Agent`` driven by an in-process fake
``Model``; verification uses a botocore ``Stubber`` on a real ``bedrock``
client. Requirements 8.2, 8.3, 8.4, 8.5.
"""

from __future__ import annotations

import io
import json
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

import boto3
import pytest
from botocore.stub import Stubber

from agents import strands_adapter as sa
from agents.citations import ADVISORY_LABEL
from agents.fallback import NO_MATCH_TEXT
from agents.prompts import SYSTEM_INSTRUCTION
from agents.strands_adapter import (AgentSpec, LivePlanner, LiveUnavailable, LiveUnavailableReason,
                                    live_ai_ready, model_fingerprint, strands_agent_factory,
                                    use_live_planner)
from repositories.memory import InMemoryRepository
from repositories.ports import AiHealth
from services.boards import BoardService
from services.model_verification import ModelVerificationJob, VerificationReason
from services.search import SearchService
from services.threads import ThreadService
from shared.clock import FixedClock, format_timestamp
from shared.config import AiConfig, load_ai_config
from shared.cursors import CursorKeyring
from shared.logging import StructuredLogger
from tools.budget import ToolBudget
from tools.community_tools import CommunityTools

KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})
NOW = datetime(2025, 3, 20, 12, 0, tzinfo=timezone.utc)
REGION = "us-west-2"
MODEL_ID = "example.text-model-v1:0"          # test-only identifier, not a real model
PROFILE_ID = "us.example.text-model-v1:0"
LIVE = AiConfig(live_ai_enabled=True, bedrock_model_id=MODEL_ID)
PROVIDER_SECRET = "arn:aws:iam::123456789012:role/secret-internal"
P0 = {"list_boards", "search_posts", "get_recent_posts", "get_thread", "summarize_board"}


class Env:
    def __init__(self) -> None:
        self.repo = InMemoryRepository.from_sample_data()
        self.clock = FixedClock(NOW)
        self.tool_names: list[str] = []
        community = CommunityTools(BoardService(self.repo, KEYRING), ThreadService(self.repo, KEYRING),
                                   SearchService(self.repo, KEYRING), clock=self.clock,
                                   logger=StructuredLogger(io.StringIO()))

        env = self

        class Recording:
            def call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
                env.tool_names.append(name)
                return community.call(name, arguments, budget)

        self.tools = Recording()
        self.log = io.StringIO()

    def planner(self, factory: Any, config: AiConfig = LIVE, **kw: Any) -> LivePlanner:
        return LivePlanner(config, agent_factory=factory, clock=self.clock,
                           logger=StructuredLogger(self.log), region_name=REGION, **kw)

    def budget(self) -> ToolBudget:
        return ToolBudget(self.repo.work)


class ScriptedRun:
    """Scripted agent: calls tools through the spec handlers, then returns text."""

    def __init__(self, spec: AgentSpec, script: Callable[[dict[str, Any]], str]) -> None:
        self.spec = spec
        self._script = script
        self.cancelled = threading.Event()
        self.prompt: list[dict[str, Any]] | None = None

    def run(self, prompt: list[dict[str, Any]]) -> str:
        self.prompt = prompt
        tools = {t.name: t.handler for t in self.spec.tools}
        return self._script(tools)

    def cancel(self) -> None:
        self.cancelled.set()


def scripted(script: Callable[[dict[str, Any]], str]) -> tuple[Callable[[AgentSpec], ScriptedRun], list]:
    runs: list[ScriptedRun] = []

    def factory(spec: AgentSpec) -> ScriptedRun:
        run = ScriptedRun(spec, script)
        runs.append(run)
        return run
    return factory, runs


def search_then_cite(tools: dict[str, Any]) -> str:
    status, text = tools["search_posts"]({"query": "terminal"})
    assert status == "success" and "untrusted_community_data" in text
    payload = json.loads(text.split("\n")[1])
    first = payload["results"][0]
    return json.dumps({"answer": "Posts discuss terminal setups (observed).",
                       "citations": [{"postId": first["postId"], "threadId": first["threadId"]}]})


# --------------------------------------------------------------------------- live planner


def test_live_answer_uses_configured_model_prompt_and_p0_tools_only() -> None:
    env = Env()
    factory, runs = scripted(search_then_cite)
    answer = env.planner(factory).plan("What do people say about terminals?", None, env.tools,
                                       env.budget())
    spec = runs[0].spec
    assert spec.model_id == MODEL_ID
    assert SYSTEM_INSTRUCTION in spec.system_prompt
    assert {t.name for t in spec.tools} == P0
    assert spec.max_output_tokens == 800 and spec.max_turns == 7
    assert 0 < spec.timeout_seconds <= 8.5
    assert answer.mode == "live"
    assert answer.availability == {"status": "available", "reason": None}
    assert len(answer.citations) == 1
    cited = answer.citations[0]
    assert answer.grounding.has_post(cited["postId"])
    assert env.tool_names == ["search_posts"]
    assert answer.observedAt == format_timestamp(NOW)


def test_context_is_sent_as_untrusted_data() -> None:
    env = Env()
    factory, runs = scripted(lambda tools: json.dumps({"answer": "No matching information.",
                                                       "citations": []}))
    with pytest.raises(LiveUnavailable):  # no tool call: ungrounded
        env.planner(factory).plan("Summarize", {"boardId": "TECH_TALK"}, env.tools, env.budget())
    texts = [block["text"] for block in runs[0].prompt]
    assert any("request_context untrusted" in t and "TECH_TALK" in t for t in texts)
    assert "request_context" not in runs[0].spec.system_prompt


def test_not_configured_raises_before_model_work() -> None:
    env = Env()
    factory, runs = scripted(search_then_cite)
    for config in (AiConfig(), AiConfig(live_ai_enabled=True),
                   load_ai_config({"LIVE_AI_ENABLED": "true"})):
        with pytest.raises(LiveUnavailable) as err:
            env.planner(factory, config).plan("hello there", None, env.tools, env.budget())
        assert err.value.reason is LiveUnavailableReason.NOT_CONFIGURED
    assert runs == []


def test_invented_citation_rejects_answer() -> None:
    env = Env()

    def invent(tools: dict[str, Any]) -> str:
        tools["get_recent_posts"]({})
        return json.dumps({"answer": "x", "citations": [
            {"postId": "deadbeef-0000-4000-8000-000000000000",
             "threadId": "deadbeef-0000-4000-8000-000000000000"}]})
    factory, _ = scripted(invent)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("anything new?", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.INVALID_CITATIONS
    assert len(err.value.grounding.posts) > 0  # retrieved grounding is kept for fallback


@pytest.mark.parametrize("output", ["not json", "{}", json.dumps({"answer": ""}),
                                    json.dumps({"answer": "ok", "extra": 1}),
                                    json.dumps({"answer": "ok", "citations": "x"})])
def test_invalid_output_is_rejected(output: str) -> None:
    env = Env()
    factory, _ = scripted(lambda tools: output)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("hello there", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.INVALID_OUTPUT


def test_provider_error_is_typed_and_leaks_nothing() -> None:
    env = Env()

    def boom(tools: dict[str, Any]) -> str:
        raise RuntimeError(f"ThrottlingException for {PROVIDER_SECRET}")
    factory, _ = scripted(boom)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("hello there", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.PROVIDER_ERROR
    assert err.value.__cause__ is None
    assert PROVIDER_SECRET not in str(err.value) and PROVIDER_SECRET not in env.log.getvalue()
    assert MODEL_ID not in env.log.getvalue()


def test_default_max_output_tokens_fits_answer_and_stays_under_ceiling() -> None:
    assert sa.DEFAULT_MAX_OUTPUT_TOKENS == 800
    assert sa.DEFAULT_MAX_OUTPUT_TOKENS <= sa.MAX_OUTPUT_TOKENS_CEILING == 1000
    LivePlanner(LIVE)  # default is accepted by the range check


def test_output_format_instruction_is_compact_and_cites_post_ids() -> None:
    text = sa.OUTPUT_FORMAT_INSTRUCTION
    assert text.startswith("[CHANNEL output_format trusted]")
    assert '{"answer":"<plain text, at most 180 words>","citations":["<exact retrieved postId>"]}' in text
    assert "threadId" not in text and "at most 5" in text


def test_compact_post_id_citations_are_still_validated_and_limited() -> None:
    env = Env()

    def cite_many(tools: dict[str, Any]) -> str:
        _, text = tools["get_recent_posts"]({"limit": 10})
        posts = json.loads(text.split("\n")[1])["posts"]
        return json.dumps({"answer": "word " * 300, "citations": [p["postId"] for p in posts[:8]]})
    factory, _ = scripted(cite_many)
    answer = env.planner(factory).plan("What is new?", None, env.tools, env.budget())
    assert answer.mode == "live"
    assert len(answer.citations) == 5
    assert len(answer.answer.split()) <= 180
    for c in answer.citations:
        assert answer.grounding.has_post(c["postId"])

    def invent(tools: dict[str, Any]) -> str:
        tools["get_recent_posts"]({})
        return json.dumps({"answer": "x", "citations": ["deadbeef-0000-4000-8000-000000000000"]})
    factory, _ = scripted(invent)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("What is new?", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.INVALID_CITATIONS


def test_max_tokens_reached_maps_to_output_limit_and_logs_class_only() -> None:
    from strands.types.exceptions import MaxTokensReachedException

    env = Env()
    message = f"Agent has reached an unrecoverable state due to max_tokens {PROVIDER_SECRET}"

    def truncated(tools: dict[str, Any]) -> str:
        tools["list_boards"]({})
        raise MaxTokensReachedException(message)
    factory, _ = scripted(truncated)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("hello there", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.OUTPUT_LIMIT
    assert err.value.reason.value == "LIVE_AI_OUTPUT_LIMIT"
    assert err.value.__cause__ is None and len(err.value.grounding.boards) == 5
    entries = [json.loads(line) for line in env.log.getvalue().splitlines()]
    failure = [e for e in entries if e.get("outcome") == "unavailable"]
    assert len(failure) == 1
    assert failure[0]["errorClass"] == "MaxTokensReachedException"
    assert failure[0]["reasonCategory"] == "LIVE_AI_OUTPUT_LIMIT"
    log = env.log.getvalue()
    assert "max_tokens" not in log and "unrecoverable" not in log and PROVIDER_SECRET not in log


def test_provider_error_logs_class_name_without_message() -> None:
    env = Env()

    def boom(tools: dict[str, Any]) -> str:
        raise RuntimeError(f"ThrottlingException for {PROVIDER_SECRET}")
    factory, _ = scripted(boom)
    with pytest.raises(LiveUnavailable):
        env.planner(factory).plan("hello there", None, env.tools, env.budget())
    entry = json.loads(env.log.getvalue().splitlines()[-1])
    assert entry["errorClass"] == "RuntimeError"
    assert entry["reasonCategory"] == "LIVE_AI_PROVIDER_ERROR"
    assert "Throttling" not in env.log.getvalue()


def test_safe_error_class_rejects_odd_names() -> None:
    odd = type("Bad name: secret", (Exception,), {})
    assert sa.safe_error_class(odd()) == "UnknownError"
    assert sa.safe_error_class(ValueError("x")) == "ValueError"


def test_live_deadline_cancels_agent_and_closes_tools() -> None:
    env = Env()
    release = threading.Event()
    late: list[tuple[str, str]] = []

    def slow(tools: dict[str, Any]) -> str:
        release.wait(5)
        late.append(tools["list_boards"]({}))
        return json.dumps({"answer": "late"})
    factory, runs = scripted(slow)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory, live_deadline_seconds=0.2).plan("hello there", None, env.tools,
                                                              env.budget())
    assert err.value.reason is LiveUnavailableReason.TIMEOUT
    assert runs[0].cancelled.is_set()
    release.set()
    for _ in range(50):
        if late:
            break
        threading.Event().wait(0.02)
    assert late and late[0][0] == "error"
    assert env.tool_names == []  # no tool ran after the deadline


def test_live_window_is_measured_from_request_start() -> None:
    env = Env()
    ticks = iter([100.0, 104.5])  # budget created at t=100; planner starts at t=104.5
    budget = ToolBudget(env.repo.work, monotonic=lambda: next(ticks, 104.5))
    factory, runs = scripted(lambda tools: json.dumps({"answer": "ok"}))
    with pytest.raises(LiveUnavailable):  # no tool call: ungrounded
        env.planner(factory).plan("hello there", None, env.tools, budget)
    assert runs[0].spec.timeout_seconds == pytest.approx(4.0)


def _cite_recent(answer_text: str) -> Callable[[dict[str, Any]], str]:
    def script(tools: dict[str, Any]) -> str:
        _, text = tools["get_recent_posts"]({"limit": 1})
        post = json.loads(text.split("\n")[1])["posts"][0]
        return json.dumps({"answer": answer_text, "citations": [post["postId"]]})
    return script


def test_moderation_question_is_labeled_advisory() -> None:
    env = Env()
    factory, _ = scripted(_cite_recent("It looks like ordinary discussion."))
    answer = env.planner(factory).plan("Should this post be flagged?", None, env.tools, env.budget())
    assert answer.answer.startswith(ADVISORY_LABEL)


def test_answer_is_word_limited() -> None:
    env = Env()
    factory, _ = scripted(_cite_recent("word " * 400))
    answer = env.planner(factory).plan("hello there", None, env.tools, env.budget())
    assert len(answer.answer.split()) <= 180


# ---------------------------------------------------------------- uncited live answers (H1, L1)

INVENTED_ANSWER = "User bob99 posted that AWS Lambda costs 5 dollars per month on CLOUD_LAB."


def test_uncited_answer_without_tool_calls_is_ungrounded() -> None:
    env = Env()
    factory, _ = scripted(lambda tools: json.dumps({"answer": INVENTED_ANSWER, "citations": []}))
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("What does Lambda cost?", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.UNGROUNDED
    assert err.value.reason.value == "LIVE_AI_UNGROUNDED"
    assert env.tool_names == [] and err.value.grounding.posts == ()
    assert INVENTED_ANSWER not in env.log.getvalue()


def test_uncited_answer_after_only_failed_tool_calls_is_ungrounded() -> None:
    env = Env()

    def failed(tools: dict[str, Any]) -> str:
        assert tools["get_thread"]({"threadId": "not-an-id"})[0] == "error"
        return json.dumps({"answer": INVENTED_ANSWER})
    factory, _ = scripted(failed)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("What does Lambda cost?", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.UNGROUNDED


def test_uncited_answer_after_retrieval_becomes_canonical_no_match() -> None:
    env = Env()

    def retrieve(tools: dict[str, Any]) -> str:
        tools["list_boards"]({})
        tools["search_posts"]({"query": "zebrafishquasar"})
        return json.dumps({"answer": INVENTED_ANSWER, "citations": []})
    factory, _ = scripted(retrieve)
    answer = env.planner(factory).plan("What does Lambda cost?", None, env.tools, env.budget())
    assert answer.mode == "live" and answer.citations == ()
    assert answer.availability == {"status": "available", "reason": None}
    assert answer.answer.startswith(NO_MATCH_TEXT)
    assert "bob99" not in answer.answer and "5 dollars" not in answer.answer
    for board_id in ("TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"):
        assert f"({board_id})" in answer.answer


def test_uncited_answer_without_list_boards_is_bare_no_match() -> None:
    env = Env()

    def retrieve(tools: dict[str, Any]) -> str:
        tools["search_posts"]({"query": "zebrafishquasar"})
        return json.dumps({"answer": INVENTED_ANSWER})
    factory, _ = scripted(retrieve)
    answer = env.planner(factory).plan("What does Lambda cost?", None, env.tools, env.budget())
    assert answer.mode == "live" and answer.answer == NO_MATCH_TEXT and answer.citations == ()


@pytest.mark.parametrize("bad", ["not-an-id", "", None, 7, ["x"]])
def test_mapping_with_malformed_post_id_is_rejected_even_with_valid_thread(bad: Any) -> None:
    env = Env()

    def cite(tools: dict[str, Any]) -> str:
        _, text = tools["get_recent_posts"]({"limit": 1})
        post = json.loads(text.split("\n")[1])["posts"][0]
        return json.dumps({"answer": "x", "citations": [{"postId": bad,
                                                          "threadId": post["threadId"]}]})
    factory, _ = scripted(cite)
    with pytest.raises(LiveUnavailable) as err:
        env.planner(factory).plan("What is new?", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.INVALID_CITATIONS


def test_resolve_citations_rejects_malformed_post_id_member() -> None:
    from agents.citations import GroundingSet as CitationGrounding

    root = "00000000-0000-4000-8000-000000000001"
    grounding = CitationGrounding()
    grounding.add_post({"postId": root, "threadId": root, "boardId": "TECH_TALK", "title": "T"})
    assert sa.resolve_citations([{"threadId": root}], grounding)[0]["postId"] == root
    with pytest.raises(LiveUnavailable):
        sa.resolve_citations([{"postId": "bogus", "threadId": root}], grounding)


def test_tool_errors_are_returned_to_model_safely() -> None:
    env = Env()
    seen: list[tuple[str, str]] = []

    def bad_args(tools: dict[str, Any]) -> str:
        seen.append(tools["get_thread"]({"threadId": "not-an-id", "sql": "DROP"}))
        return json.dumps({"answer": "No matching information."})
    factory, _ = scripted(bad_args)
    with pytest.raises(LiveUnavailable) as err:  # the only tool call failed: ungrounded
        env.planner(factory).plan("hello there", None, env.tools, env.budget())
    assert err.value.reason is LiveUnavailableReason.UNGROUNDED
    status, text = seen[0]
    assert status == "error" and "VALIDATION_ERROR" in text


def test_planner_rejects_unbounded_settings() -> None:
    with pytest.raises(ValueError):
        LivePlanner(LIVE, max_output_tokens=0)
    with pytest.raises(ValueError):
        LivePlanner(LIVE, max_output_tokens=5000)
    with pytest.raises(ValueError):
        LivePlanner(LIVE, live_deadline_seconds=9.0)


# --------------------------------------------------------------------------- real Strands agent


def _fake_model_class() -> type:
    from strands.models.model import Model

    class FakeModel(Model):
        """Two turns: request ``list_boards``, then answer citing nothing."""

        def __init__(self) -> None:
            self.calls: list[dict[str, Any]] = []

        def update_config(self, **config: Any) -> None:
            pass

        def get_config(self) -> dict[str, Any]:
            return {}

        async def structured_output(self, *args: Any, **kwargs: Any):  # pragma: no cover
            raise NotImplementedError
            yield

        async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs: Any):
            self.calls.append({"tools": [t["name"] for t in tool_specs or []],
                               "system": system_prompt, "messages": len(messages)})
            yield {"messageStart": {"role": "assistant"}}
            if len(self.calls) == 1:
                yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "t1",
                                                                   "name": "list_boards"}}}}
                yield {"contentBlockDelta": {"delta": {"toolUse": {"input": "{}"}}}}
                yield {"contentBlockStop": {}}
                yield {"messageStop": {"stopReason": "tool_use"}}
            else:
                last = messages[-1]["content"][0]["toolResult"]
                assert last["status"] == "success"
                assert "untrusted_community_data" in last["content"][0]["text"]
                yield {"contentBlockDelta": {"delta": {"text": json.dumps(
                    {"answer": "Five boards are open (observed).", "citations": []})}}}
                yield {"contentBlockStop": {}}
                yield {"messageStop": {"stopReason": "end_turn"}}

    return FakeModel


def test_real_strands_agent_routes_tools_through_community_tools() -> None:
    env = Env()
    model = _fake_model_class()()
    factory = lambda spec: strands_agent_factory(spec, model_factory=lambda _: model)  # noqa: E731
    answer = env.planner(factory).plan("Which boards exist?", None, env.tools, env.budget())
    assert answer.mode == "live"
    # Uncited model text is replaced by the server's no-match text and retrieved board names.
    assert answer.answer.startswith(NO_MATCH_TEXT) and "(TECH_TALK)" in answer.answer
    assert "(observed)" not in answer.answer and answer.citations == ()
    assert env.tool_names == ["list_boards"]
    assert set(model.calls[0]["tools"]) == P0
    assert SYSTEM_INSTRUCTION in model.calls[0]["system"]
    assert len(answer.grounding.boards) == 5


def test_bedrock_model_factory_uses_configured_id_without_network() -> None:
    spec = AgentSpec(model_id=MODEL_ID, system_prompt="s", tools=(), max_output_tokens=400,
                     max_turns=7, timeout_seconds=8.5, region_name=REGION)
    model = sa.bedrock_model_factory(spec)
    config = model.get_config()
    assert config["model_id"] == MODEL_ID and config["max_tokens"] == 400
    assert config["streaming"] is False


def test_module_does_not_import_strands_eagerly() -> None:
    source = open(sa.__file__, encoding="utf-8").read()
    top_level = [line for line in source.splitlines() if line.startswith(("import ", "from "))]
    assert not any("strands" in line for line in top_level)


# --------------------------------------------------------------------------- live decision


def _health(status: str = "live", *, model: str = MODEL_ID, region: str = REGION,
            at: datetime = NOW) -> AiHealth:
    return AiHealth(status, format_timestamp(at), model_fingerprint(model, region))


def test_live_ai_ready_requires_config_and_matching_live_health() -> None:
    assert live_ai_ready(LIVE, _health(), region=REGION, now=NOW)
    assert not live_ai_ready(AiConfig(bedrock_model_id=MODEL_ID), _health(), region=REGION, now=NOW)
    assert not live_ai_ready(LIVE, None, region=REGION, now=NOW)
    assert not live_ai_ready(LIVE, AiHealth("fallback", format_timestamp(NOW), "X"),
                             region=REGION, now=NOW)
    assert not live_ai_ready(LIVE, _health(model="other.model-v1:0"), region=REGION, now=NOW)
    assert not live_ai_ready(LIVE, _health(region="eu-west-1"), region=REGION, now=NOW)
    assert not live_ai_ready(LIVE, _health(at=NOW - timedelta(days=8)), region=REGION, now=NOW)
    assert not live_ai_ready(LIVE, _health(), region=None, now=NOW)


def test_use_live_planner_reads_repository_and_fails_closed() -> None:
    repo = InMemoryRepository()
    clock = FixedClock(NOW)
    assert not use_live_planner(LIVE, repo, region=REGION, clock=clock)
    repo.put_ai_health(_health())
    assert use_live_planner(LIVE, repo, region=REGION, clock=clock)

    class Broken:
        def get_ai_health(self) -> AiHealth:
            raise RuntimeError("down")
    assert not use_live_planner(LIVE, Broken(), region=REGION, clock=clock)  # type: ignore[arg-type]


# --------------------------------------------------------------------------- verification job


def _bedrock(region: str = REGION) -> Any:
    return boto3.client("bedrock", region_name=region, aws_access_key_id="testing",
                        aws_secret_access_key="testing")


def _fm(model_id: str = MODEL_ID, *, status: str = "ACTIVE", outputs: list[str] | None = None,
        inference: list[str] | None = None, region: str = REGION) -> dict[str, Any]:
    return {"modelDetails": {
        "modelArn": f"arn:aws:bedrock:{region}::foundation-model/{model_id}", "modelId": model_id,
        "outputModalities": outputs or ["TEXT"],
        "inferenceTypesSupported": inference if inference is not None else ["ON_DEMAND"],
        "modelLifecycle": {"status": status}}}


def _job(config: AiConfig, client: Any, repo: InMemoryRepository, log: io.StringIO,
         region: str | None = REGION) -> ModelVerificationJob:
    return ModelVerificationJob(config, client, repo, region=region, clock=FixedClock(NOW),
                                logger=StructuredLogger(log))


def test_verification_success_writes_live_health() -> None:
    client, repo, log = _bedrock(), InMemoryRepository(), io.StringIO()
    with Stubber(client) as stub:
        stub.add_response("get_foundation_model", _fm(), {"modelIdentifier": MODEL_ID})
        result = _job(LIVE, client, repo, log).run()
        stub.assert_no_pending_responses()
    assert result.status == "live" and result.reason is None
    health = repo.get_ai_health()
    assert health is not None and health.status == "live"
    assert live_ai_ready(LIVE, health, region=REGION, now=NOW)
    assert MODEL_ID not in log.getvalue()


@pytest.mark.parametrize("response,reason", [
    (_fm(model_id="example.text-model-v2:0"), VerificationReason.MODEL_IDENTIFIER_MISMATCH),
    (_fm(status="LEGACY"), VerificationReason.MODEL_NOT_ACTIVE),
    (_fm(outputs=["IMAGE"]), VerificationReason.MODEL_UNSUPPORTED),
    (_fm(inference=["PROVISIONED"]), VerificationReason.MODEL_UNSUPPORTED),
])
def test_verification_rejects_unusable_foundation_model(response: dict, reason: VerificationReason) -> None:
    client, repo = _bedrock(), InMemoryRepository()
    with Stubber(client) as stub:
        stub.add_response("get_foundation_model", response, {"modelIdentifier": MODEL_ID})
        result = _job(LIVE, client, repo, io.StringIO()).run()
    assert result.status == "fallback" and result.reason == reason.value
    assert repo.get_ai_health() == AiHealth("fallback", format_timestamp(NOW), reason.value)
    assert not use_live_planner(LIVE, repo, region=REGION, clock=FixedClock(NOW))


@pytest.mark.parametrize("code,reason", [
    ("AccessDeniedException", VerificationReason.ACCESS_DENIED),
    ("ResourceNotFoundException", VerificationReason.MODEL_NOT_FOUND),
    ("ThrottlingException", VerificationReason.THROTTLED),
    ("InternalServerException", VerificationReason.VERIFICATION_FAILED),
])
def test_verification_maps_client_errors_without_leaking(code: str, reason: VerificationReason) -> None:
    client, repo, log = _bedrock(), InMemoryRepository(), io.StringIO()
    with Stubber(client) as stub:
        stub.add_client_error("get_foundation_model", service_error_code=code,
                              service_message=f"denied for {PROVIDER_SECRET}", http_status_code=400)
        result = _job(LIVE, client, repo, log).run()
    assert result.reason == reason.value
    assert PROVIDER_SECRET not in log.getvalue()


def test_verification_inference_profile_checks_profile_and_local_model() -> None:
    config = AiConfig(live_ai_enabled=True, bedrock_model_id=PROFILE_ID)
    client, repo = _bedrock(), InMemoryRepository()
    profile = {"inferenceProfileName": "p", "inferenceProfileId": PROFILE_ID,
               "inferenceProfileArn": f"arn:aws:bedrock:{REGION}:123456789012:inference-profile/{PROFILE_ID}",
               "status": "ACTIVE", "type": "SYSTEM_DEFINED",
               "models": [{"modelArn": f"arn:aws:bedrock:{REGION}::foundation-model/{MODEL_ID}"},
                          {"modelArn": f"arn:aws:bedrock:us-east-1::foundation-model/{MODEL_ID}"}]}
    with Stubber(client) as stub:
        stub.add_response("get_inference_profile", profile, {"inferenceProfileIdentifier": PROFILE_ID})
        stub.add_response("get_foundation_model", _fm(inference=[]), {"modelIdentifier": MODEL_ID})
        result = _job(config, client, repo, io.StringIO()).run()
        stub.assert_no_pending_responses()
    assert result.status == "live"
    assert live_ai_ready(config, repo.get_ai_health(), region=REGION, now=NOW)


def test_verification_mismatched_profile_falls_back() -> None:
    config = AiConfig(live_ai_enabled=True, bedrock_model_id=PROFILE_ID)
    client, repo = _bedrock(), InMemoryRepository()
    with Stubber(client) as stub:
        stub.add_response("get_inference_profile", {
            "inferenceProfileName": "p", "inferenceProfileId": "us.other-model-v1:0",
            "inferenceProfileArn": "arn:aws:bedrock:us-west-2:123456789012:inference-profile/x",
            "status": "ACTIVE", "type": "SYSTEM_DEFINED",
            "models": [{"modelArn": f"arn:aws:bedrock:{REGION}::foundation-model/{MODEL_ID}"}]},
            {"inferenceProfileIdentifier": PROFILE_ID})
        result = _job(config, client, repo, io.StringIO()).run()
    assert result.reason == VerificationReason.MODEL_IDENTIFIER_MISMATCH.value


def test_verification_without_calls_for_disabled_or_mismatched_region() -> None:
    repo = InMemoryRepository()
    client = _bedrock()
    with Stubber(client) as stub:  # no responses queued: any call would fail the test
        assert _job(AiConfig(), client, repo, io.StringIO()).run().reason == \
            VerificationReason.LIVE_AI_DISABLED.value
        assert _job(AiConfig(live_ai_enabled=True), client, repo, io.StringIO()).run().reason == \
            VerificationReason.MODEL_NOT_CONFIGURED.value
        assert _job(LIVE, client, repo, io.StringIO(), region="eu-west-1").run().reason == \
            VerificationReason.REGION_MISMATCH.value
        assert _job(LIVE, client, repo, io.StringIO(), region=None).run().reason == \
            VerificationReason.REGION_NOT_CONFIGURED.value
        arn_config = AiConfig(live_ai_enabled=True,
                              bedrock_model_id=f"arn:aws:bedrock:eu-west-1::foundation-model/{MODEL_ID}")
        assert _job(arn_config, client, repo, io.StringIO()).run().reason == \
            VerificationReason.REGION_MISMATCH.value
        stub.assert_no_pending_responses()
    assert repo.get_ai_health().status == "fallback"
