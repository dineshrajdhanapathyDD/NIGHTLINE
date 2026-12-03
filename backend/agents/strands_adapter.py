"""Live Sysop planner on the Strands Agents SDK and Amazon Bedrock (design 10.1-10.5, 10.7;
Requirements 8.2-8.5).

``LivePlanner`` implements ``AnswerPlanner`` with ``mode: "live"``:

* The model identifier comes only from ``AiConfig.bedrock_model_id``. There is no
  default and no hardcoded identifier; an unconfigured planner raises
  ``LiveUnavailable`` before any model work.
* The system prompt is ``build_prompt``'s trusted channels plus a fixed output
  format instruction. The question (and any explicit request context) goes in
  the untrusted user turn.
* Only the five P0 tools are exposed, plus the P1 ``flag_post`` schema when the
  handler passes it (Moderation_Enabled); its calls are authorized by the
  orchestrator's ``FlagIntent`` grant, never by the model. Each Strands tool routes through
  ``CommunityTools.call`` with the request's shared ``ToolBudget`` and returns
  the result wrapped by ``wrap_tool_result``. Tools run sequentially.
* The live phase ends 8.5 s after request start (derived from the budget's
  retrieval deadline) and never later than ``live_deadline_seconds``. Model
  output per call is capped by ``max_output_tokens`` (default 800) and the loop
  by a turn limit. Retries inside the SDK are disabled so the deadline holds.
* The model must answer with a compact JSON object ``{"answer", "citations"}`` where
  citations are postId strings (optional ``advisory`` for moderation recommendations).
  Every proposed citation must resolve, via ``validate_citations``, to a record
  retrieved in this request; one unresolved citation rejects the whole answer.
  A mapping proposal whose ``postId`` member is not a public ID is rejected. An
  answer with no citations raises ``LIVE_AI_UNGROUNDED`` when no tool succeeded;
  otherwise its text is replaced by the fallback module's ``NO_MATCH_TEXT`` plus
  the board names from a retrieved ``list_boards`` result. The text is bounded by ``enforce_answer_limits`` and moderation output is
  labeled by ``label_advisory``.

Any provider error, timeout, or invalid output raises ``LiveUnavailable`` with a
reason from ``LiveUnavailableReason``. A Strands ``MaxTokensReachedException``
(matched by class name, so the SDK is not imported here) maps to ``LIVE_AI_OUTPUT_LIMIT``.
Provider messages are never copied into the exception, logs, or response; the log
entry carries only the exception class name as ``errorClass``. The orchestrator then uses the fallback.

Strands is imported lazily inside ``strands_agent_factory`` so importing this
module needs neither the SDK at import time, AWS credentials, nor network.
Tests inject an ``AgentFactory`` or a Strands ``Model`` through
``strands_agent_factory(model_factory=...)``.

``live_ai_ready`` decides whether the live planner may be used: live AI must be
configured AND the stored AI health must be ``live`` for the same model
identifier and Region (fingerprint written by ``services.model_verification``)
and not stale.
"""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Any, Callable, Mapping, Protocol, Sequence

from models.validation import PUBLIC_ID_PATTERN, validate_board, validate_public_id, validate_question
from repositories.ports import AiHealth, StatusRepository
from shared.clock import Clock, SystemClock, now_timestamp, parse_timestamp
from shared.config import AiConfig
from shared.errors import SafeError
from shared.logging import StructuredLogger
from tools.budget import RETRIEVAL_DEADLINE_SECONDS, ToolBudget
from tools.community_tools import CommunityTools

from .citations import (ADVISORY_LABEL, GroundingSet as CitationGrounding, enforce_answer_limits,
                        label_advisory, validate_citations)
from .fallback import NO_MATCH_TEXT, classify_question
from .planner import GroundingItem, GroundingSet, PlanContext, PlannedAnswer, ToolRunner
from .prompts import build_prompt, serialize_untrusted, wrap_tool_result

LIVE_DEADLINE_SECONDS = 8.5
# Per model call. The answer turn needs about 410 tokens at the limits (180 words is about
# 240-270 tokens, five postId citations about 125, the JSON wrapper about 15), which is more
# than the previous cap of 400 that cut answers off on the live deployment
# (docs/evidence/deployment-live.md). 800 leaves room for a short preamble before a tool call
# while staying under the 1,000 ceiling. The 180-word and 5-citation limits are still enforced
# after the model answers (enforce_answer_limits, resolve_citations).
DEFAULT_MAX_OUTPUT_TOKENS = 800
MAX_OUTPUT_TOKENS_CEILING = 1000
MAX_TURNS = 7  # six tool calls plus the final answer
MAX_OUTPUT_CHARS = 8000
MAX_PROPOSED_CITATIONS = 10
HEALTH_MAX_AGE = timedelta(days=7)

P0_TOOL_NAMES: tuple[str, ...] = ("list_boards", "search_posts", "get_recent_posts",
                                  "get_thread", "summarize_board")

OUTPUT_FORMAT_INSTRUCTION = """\
[CHANNEL output_format trusted]
After retrieving, reply with only this compact JSON object and no other text:
{"answer":"<plain text, at most 180 words>","citations":["<exact retrieved postId>"]}
Cite at most 5 postIds, or use [] when nothing retrieved matches.
Add "advisory":true only for a moderation recommendation."""

# Exception class name (not message) that Strands raises when a model call stops at max_tokens.
_OUTPUT_LIMIT_CLASS = "MaxTokensReachedException"
_CLASS_NAME_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_")
_MAX_CLASS_NAME = 64


def safe_error_class(exc: BaseException) -> str:
    """Exception class name only, for logs. Never the message, args, or cause."""
    name = type(exc).__name__
    if not name or len(name) > _MAX_CLASS_NAME or not set(name) <= _CLASS_NAME_CHARS:
        return "UnknownError"
    return name


def _is_output_limit(exc: BaseException) -> bool:
    return any(cls.__name__ == _OUTPUT_LIMIT_CLASS for cls in type(exc).__mro__)


# --------------------------------------------------------------------------- errors


class LiveUnavailableReason(StrEnum):
    NOT_CONFIGURED = "LIVE_AI_NOT_CONFIGURED"
    SDK_UNAVAILABLE = "LIVE_AI_SDK_UNAVAILABLE"
    TIMEOUT = "LIVE_AI_TIMEOUT"
    PROVIDER_ERROR = "LIVE_AI_PROVIDER_ERROR"
    OUTPUT_LIMIT = "LIVE_AI_OUTPUT_LIMIT"
    INVALID_OUTPUT = "LIVE_AI_INVALID_OUTPUT"
    INVALID_CITATIONS = "LIVE_AI_INVALID_CITATIONS"
    UNGROUNDED = "LIVE_AI_UNGROUNDED"  # uncited answer and no tool succeeded


class LiveUnavailable(Exception):
    """Live AI could not produce a valid answer. ``reason`` is safe to log and return.

    ``grounding`` holds the records already retrieved through validated tools in
    this request, so the orchestrator can reuse them.
    """

    def __init__(self, reason: LiveUnavailableReason,
                 grounding: GroundingSet | None = None) -> None:
        self.reason = LiveUnavailableReason(reason)
        self.grounding = grounding or GroundingSet()
        super().__init__(self.reason.value)


# --------------------------------------------------------------------------- agent seam


@dataclass(frozen=True)
class LiveTool:
    """One model-facing tool: Converse ``toolSpec`` and a handler returning a tool result."""

    name: str
    spec: Mapping[str, Any]
    handler: Callable[[Any], tuple[str, str]]  # arguments -> (status, text)


@dataclass(frozen=True)
class AgentSpec:
    model_id: str
    system_prompt: str
    tools: tuple[LiveTool, ...]
    max_output_tokens: int
    max_turns: int
    timeout_seconds: float
    region_name: str | None = None


class AgentRun(Protocol):
    def run(self, prompt: list[dict[str, Any]]) -> str:
        """Run the agent loop and return the final assistant text."""
        ...

    def cancel(self) -> None: ...


AgentFactory = Callable[[AgentSpec], AgentRun]
ModelFactory = Callable[[AgentSpec], Any]


def bedrock_model_factory(spec: AgentSpec) -> Any:
    """Strands ``BedrockModel`` for the configured identifier with bounded timeouts."""
    from botocore.config import Config
    from strands.models.bedrock import BedrockModel

    read_timeout = max(1, int(spec.timeout_seconds + 0.999))
    client_config = Config(connect_timeout=2, read_timeout=read_timeout,
                           retries={"max_attempts": 1, "mode": "standard"})
    return BedrockModel(model_id=spec.model_id, max_tokens=spec.max_output_tokens,
                        streaming=False, region_name=spec.region_name,
                        boto_client_config=client_config)


class _StrandsRun:
    def __init__(self, agent: Any, max_turns: int) -> None:
        self._agent = agent
        self._max_turns = max_turns

    def run(self, prompt: list[dict[str, Any]]) -> str:
        result = self._agent(prompt, limits={"turns": self._max_turns})
        if getattr(result, "stop_reason", None) != "end_turn":
            raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
        message = getattr(result, "message", None) or {}
        parts = [block["text"] for block in message.get("content", [])
                 if isinstance(block, Mapping) and isinstance(block.get("text"), str)]
        return "".join(parts)

    def cancel(self) -> None:
        self._agent.cancel()


def strands_agent_factory(spec: AgentSpec, *, model_factory: ModelFactory | None = None) -> AgentRun:
    """Build a Strands ``Agent`` with only the given tools. Imports Strands lazily."""
    try:
        from strands import Agent
        from strands.tools.executors import SequentialToolExecutor
        from strands.tools.tools import PythonAgentTool
    except ImportError:  # pragma: no cover - exercised only without the SDK installed
        raise LiveUnavailable(LiveUnavailableReason.SDK_UNAVAILABLE) from None

    def to_strands(tool: LiveTool) -> Any:
        def tool_func(tool_use: Mapping[str, Any], **_: Any) -> dict[str, Any]:
            status, text = tool.handler(tool_use.get("input"))
            return {"toolUseId": tool_use["toolUseId"], "status": status,
                    "content": [{"text": text}]}
        return PythonAgentTool(tool.name, dict(tool.spec), tool_func)

    model = (model_factory or bedrock_model_factory)(spec)
    agent = Agent(model=model, tools=[to_strands(t) for t in spec.tools],
                  system_prompt=spec.system_prompt, callback_handler=None,
                  tool_executor=SequentialToolExecutor(), retry_strategy=None,
                  record_direct_tool_call=False)
    return _StrandsRun(agent, spec.max_turns)


# --------------------------------------------------------------------------- request state


class _LiveRun:
    """Tool calls and grounding for one live request. Thread-safe; closes at the deadline."""

    def __init__(self, tools: ToolRunner, budget: ToolBudget, deadline_at: float,
                 monotonic: Callable[[], float]) -> None:
        self._tools = tools
        self._budget = budget
        self._deadline_at = deadline_at
        self._monotonic = monotonic
        self._lock = threading.Lock()
        self._closed = False
        self._index = 0
        self.citation_grounding = CitationGrounding()
        self._posts: dict[str, GroundingItem] = {}
        self._boards: list[str] = []
        self._board_names: dict[str, str] = {}  # from list_boards results only
        self._succeeded = 0  # tool calls that returned a validated result

    @property
    def succeeded(self) -> int:
        with self._lock:
            return self._succeeded

    def board_names(self) -> list[str]:
        with self._lock:
            return [f"{name} ({board_id})" for board_id, name in self._board_names.items()]

    def close(self) -> None:
        with self._lock:
            self._closed = True

    def handler(self, name: str) -> Callable[[Any], tuple[str, str]]:
        def handle(arguments: Any) -> tuple[str, str]:
            return self.call(name, arguments)
        return handle

    def call(self, name: str, arguments: Any) -> tuple[str, str]:
        with self._lock:
            if self._closed or self._monotonic() >= self._deadline_at:
                self._closed = True
                return "error", serialize_untrusted({"error": "LIVE_DEADLINE_REACHED"})
            try:
                result = self._tools.call(name, arguments, self._budget)
            except SafeError as exc:
                return "error", serialize_untrusted({"error": exc.code.value,
                                                     "fields": dict(exc.fields or {})})
            except Exception:
                return "error", serialize_untrusted({"error": "TOOL_UNAVAILABLE"})
            index = self._index
            self._index += 1
            self._succeeded += 1
            self._record(result)
            if name == "list_boards":
                self._record_board_names(result)
            return "success", wrap_tool_result(result, index=index)

    def _record_board_names(self, result: Mapping[str, Any]) -> None:
        for board in result.get("boards") or ():
            if isinstance(board, Mapping) and isinstance(board.get("boardId"), str) \
                    and isinstance(board.get("name"), str):
                self._board_names.setdefault(board["boardId"], board["name"])

    # ---------------------------------------------------------------- grounding

    def _record(self, result: Mapping[str, Any]) -> None:
        self.citation_grounding.add_tool_result(result)
        for board in result.get("boards") or ():
            self._add_board(board.get("boardId"))
        board = result.get("board")
        if isinstance(board, Mapping):
            self._add_board(board.get("boardId"))
        root = result.get("root")
        root_title = root.get("title") if isinstance(root, Mapping) else None
        if isinstance(root, Mapping):
            self._add_post(root, None)
        for key in ("results", "posts", "replies", "recentRoots"):
            for item in result.get(key) or ():
                self._add_post(item, root_title if key == "replies" else None)

    def _add_board(self, board_id: Any) -> None:
        if isinstance(board_id, str) and board_id not in self._boards:
            self._boards.append(board_id)

    def _add_post(self, item: Any, root_title: str | None) -> None:
        if not isinstance(item, Mapping):
            return
        try:
            post_id = item["postId"]
            text = item.get("excerpt") if item.get("excerpt") is not None else item.get("content")
            title = item.get("title") if item.get("title") is not None else root_title
            grounded = GroundingItem(post_id, item["threadId"], item["boardId"], item["handle"],
                                     title, text or "", item["createdAt"])
        except (KeyError, TypeError):
            return
        self._posts.setdefault(post_id, grounded)
        self._add_board(grounded.boardId)

    def grounding(self) -> GroundingSet:
        with self._lock:
            return GroundingSet(tuple(self._boards), tuple(self._posts.values()))


# --------------------------------------------------------------------------- output validation


def _json_object(text: Any) -> dict[str, Any]:
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_OUTPUT_CHARS:
        raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
    try:
        value = json.loads(text[start:end + 1])
    except ValueError:
        raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT) from None
    if not isinstance(value, dict):
        raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
    return value


@dataclass(frozen=True)
class ParsedAnswer:
    answer: str
    citations: tuple[Any, ...]
    advisory: bool


def parse_model_output(text: Any) -> ParsedAnswer:
    """Closed output contract: ``answer`` string, optional ``citations`` list and ``advisory`` bool."""
    value = _json_object(text)
    if set(value) - {"answer", "citations", "advisory"}:
        raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
    answer = value.get("answer")
    citations = value.get("citations", [])
    advisory = value.get("advisory", False)
    if (not isinstance(answer, str) or not answer.strip() or not isinstance(citations, list)
            or len(citations) > MAX_PROPOSED_CITATIONS or not isinstance(advisory, bool)):
        raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
    for proposal in citations:
        if not isinstance(proposal, (str, Mapping)):
            raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
    return ParsedAnswer(answer, tuple(citations), advisory)


def _proposal_key(proposal: Any) -> str | None:
    if isinstance(proposal, str):
        return proposal.lower()
    post_id, thread_id = proposal.get("postId"), proposal.get("threadId")
    value = post_id if post_id is not None else thread_id
    return value.lower() if isinstance(value, str) else None


def resolve_citations(proposals: Sequence[Any], grounding: Mapping[str, Any]) -> list[dict[str, str]]:
    """All proposals must resolve to this request's grounding; otherwise the answer is rejected."""
    for proposal in proposals:
        # A malformed postId must not be rescued by a valid threadId in the same proposal.
        if isinstance(proposal, Mapping) and "postId" in proposal and not (
                isinstance(proposal["postId"], str) and PUBLIC_ID_PATTERN.fullmatch(proposal["postId"])):
            raise LiveUnavailable(LiveUnavailableReason.INVALID_CITATIONS)
    unique = {_proposal_key(p) for p in proposals}
    if None in unique:
        raise LiveUnavailable(LiveUnavailableReason.INVALID_CITATIONS)
    resolved = validate_citations(list(proposals), grounding, limit=len(proposals) or 1) \
        if proposals else []
    if len(resolved) != len(unique):
        raise LiveUnavailable(LiveUnavailableReason.INVALID_CITATIONS)
    for proposal, citation in zip(_dedupe(proposals), resolved):
        if isinstance(proposal, Mapping) and isinstance(proposal.get("threadId"), str) \
                and proposal["threadId"].lower() != citation["threadId"]:
            raise LiveUnavailable(LiveUnavailableReason.INVALID_CITATIONS)
    return resolved[:5]


def no_match_answer(board_names: Sequence[str]) -> str:
    """Server-composed answer for a live request that retrieved data but cited nothing."""
    if not board_names:
        return NO_MATCH_TEXT
    return f"{NO_MATCH_TEXT} Available boards: {', '.join(board_names)}."


def _dedupe(proposals: Sequence[Any]) -> list[Any]:
    seen: set[str | None] = set()
    out = []
    for p in proposals:
        key = _proposal_key(p)
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


# --------------------------------------------------------------------------- planner


def _context_block(ctx: PlanContext) -> dict[str, str] | None:
    data = {k: v for k, v in (("boardId", ctx.boardId), ("threadId", ctx.threadId)) if v is not None}
    if not data:
        return None
    return {"text": "[CHANNEL request_context untrusted]\nExplicit client context as JSON data:\n"
                    + serialize_untrusted(data)}


class LivePlanner:
    """``AnswerPlanner`` backed by a Strands agent on the configured Bedrock model."""

    def __init__(self, ai_config: AiConfig, *, agent_factory: AgentFactory | None = None,
                 clock: Clock | None = None, logger: StructuredLogger | None = None,
                 region_name: str | None = None,
                 max_output_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS,
                 live_deadline_seconds: float = LIVE_DEADLINE_SECONDS,
                 monotonic: Callable[[], float] = time.monotonic,
                 extra_tool_schemas: Sequence[Mapping[str, Any]] = ()) -> None:
        if not 1 <= max_output_tokens <= MAX_OUTPUT_TOKENS_CEILING:
            raise ValueError("max_output_tokens out of range")
        if not 0 < live_deadline_seconds <= LIVE_DEADLINE_SECONDS:
            raise ValueError("live_deadline_seconds out of range")
        self._config = ai_config
        self._factory = agent_factory or strands_agent_factory
        self._clock = clock or SystemClock()
        self._logger = logger or StructuredLogger()
        self._region = region_name
        self._max_tokens = max_output_tokens
        self._live_seconds = live_deadline_seconds
        self._monotonic = monotonic
        # P1 only: the guarded flag_post schema when Moderation_Enabled (design 10.6).
        for extra in extra_tool_schemas:
            if extra.get("name") != "flag_post":
                raise ValueError("only flag_post may be added to the P0 tools")
        self._extra_schemas = [dict(s) for s in extra_tool_schemas]

    def _live_window(self, budget: ToolBudget) -> float:
        # The budget's deadline is RETRIEVAL_DEADLINE_SECONDS after request start, so the
        # live phase ends LIVE_DEADLINE_SECONDS after request start.
        from_start = budget.remaining_seconds() - (RETRIEVAL_DEADLINE_SECONDS - LIVE_DEADLINE_SECONDS)
        return min(self._live_seconds, from_start)

    def plan(self, question: str, context: PlanContext | Mapping[str, Any] | None,
             tools: ToolRunner, budget: ToolBudget) -> PlannedAnswer:
        text = validate_question(question)
        ctx = PlanContext.coerce(context)
        ctx = PlanContext(
            boardId=validate_board(ctx.boardId).value if ctx.boardId is not None else None,
            threadId=validate_public_id(ctx.threadId, "threadId") if ctx.threadId is not None else None)
        started = self._monotonic()
        model_id = self._config.bedrock_model_id
        if not self._config.live_ai_configured or model_id is None:
            raise self._fail(LiveUnavailableReason.NOT_CONFIGURED, started, None)
        window = self._live_window(budget)
        if window <= 0:
            raise self._fail(LiveUnavailableReason.TIMEOUT, started, None)

        run_state = _LiveRun(tools, budget, started + window, self._monotonic)
        schemas = [s for s in CommunityTools.schemas() if s["name"] in P0_TOOL_NAMES]
        schemas += [json.loads(json.dumps(s)) for s in self._extra_schemas]
        payload = build_prompt(text, tool_schemas=schemas)
        prompt = list(payload.messages[0]["content"])
        ctx_block = _context_block(ctx)
        if ctx_block is not None:
            prompt.append(ctx_block)
        live_tools = tuple(LiveTool(spec["name"], spec, run_state.handler(spec["name"]))
                           for spec in payload.tool_specs)
        spec = AgentSpec(model_id=model_id,
                         system_prompt=f"{payload.system_prompt}\n\n{OUTPUT_FORMAT_INSTRUCTION}",
                         tools=live_tools, max_output_tokens=self._max_tokens,
                         max_turns=MAX_TURNS, timeout_seconds=window, region_name=self._region)

        raw = self._run(spec, prompt, window, run_state, started)
        try:
            parsed = parse_model_output(raw)
            citations = resolve_citations(parsed.citations, run_state.citation_grounding)
            body = parsed.answer
            if not citations:
                if run_state.succeeded == 0:
                    # Nothing was retrieved, so the uncited text cannot be grounded.
                    raise LiveUnavailable(LiveUnavailableReason.UNGROUNDED)
                # Retrieval ran but nothing was cited: the server states the no-match result
                # itself instead of passing through uncited model text.
                body = no_match_answer(run_state.board_names())
            advisory = (parsed.advisory or parsed.answer.lstrip().startswith(ADVISORY_LABEL)
                        or classify_question(text, [], ctx).intent == "moderation")
            answer = label_advisory(body) if advisory else enforce_answer_limits(body)
            if not answer.strip():
                raise LiveUnavailable(LiveUnavailableReason.INVALID_OUTPUT)
        except LiveUnavailable as exc:
            raise self._fail(exc.reason, started, run_state) from None

        self._logger.info("sysop_live", mode="live", outcome="ok", latencyMs=self._elapsed_ms(started),
                          resultCount=len(citations))
        return PlannedAnswer(answer=answer, citations=tuple(citations), mode="live",
                             observedAt=now_timestamp(self._clock),
                             availability={"status": "available", "reason": None},
                             grounding=run_state.grounding())

    def _run(self, spec: AgentSpec, prompt: list[dict[str, Any]], window: float,
             run_state: _LiveRun, started: float) -> str:
        agent: AgentRun | None = None
        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sysop-live")
        try:
            agent = self._factory(spec)
            future = executor.submit(agent.run, prompt)
            remaining = max(0.0, started + window - self._monotonic())
            return future.result(timeout=remaining)
        except FutureTimeout:
            run_state.close()
            if agent is not None:
                try:
                    agent.cancel()
                except Exception:
                    pass
            raise self._fail(LiveUnavailableReason.TIMEOUT, started, run_state) from None
        except LiveUnavailable as exc:
            run_state.close()
            raise self._fail(exc.reason, started, run_state) from None
        except Exception as exc:
            run_state.close()
            reason = (LiveUnavailableReason.OUTPUT_LIMIT if _is_output_limit(exc)
                      else LiveUnavailableReason.PROVIDER_ERROR)
            raise self._fail(reason, started, run_state,
                             error_class=safe_error_class(exc)) from None
        finally:
            executor.shutdown(wait=False, cancel_futures=True)

    def _elapsed_ms(self, started: float) -> int:
        return int((self._monotonic() - started) * 1000)

    def _fail(self, reason: LiveUnavailableReason, started: float,
              run_state: _LiveRun | None, *, error_class: str | None = None) -> LiveUnavailable:
        fields: dict[str, object] = {}
        if error_class is not None:
            fields["errorClass"] = error_class
        self._logger.warning("sysop_live", mode="live", outcome="unavailable", fallback=True,
                             reasonCategory=reason.value, latencyMs=self._elapsed_ms(started),
                             **fields)
        return LiveUnavailable(reason, run_state.grounding() if run_state is not None else None)


# --------------------------------------------------------------------------- live decision


def model_fingerprint(model_id: str, region: str) -> str:
    """Non-secret reference binding a verification result to an identifier and Region."""
    import hashlib

    digest = hashlib.sha256(f"{region}\n{model_id}".encode("utf-8")).hexdigest()[:24]
    return f"verified:{digest}"


def live_ai_ready(ai_config: AiConfig, health: AiHealth | None, *, region: str | None,
                  now: datetime, max_age: timedelta = HEALTH_MAX_AGE) -> bool:
    """True only when live AI is configured AND stored health is ``live`` for this
    identifier and Region and was checked within ``max_age``."""
    if not ai_config.live_ai_configured or ai_config.bedrock_model_id is None or not region:
        return False
    if health is None or health.status != "live":
        return False
    if health.reason != model_fingerprint(ai_config.bedrock_model_id, region):
        return False
    try:
        checked = parse_timestamp(health.checked_at)
    except (TypeError, ValueError):
        return False
    return timedelta(0) <= now - checked <= max_age


def use_live_planner(ai_config: AiConfig, status_repo: StatusRepository, *, region: str | None,
                     clock: Clock | None = None, max_age: timedelta = HEALTH_MAX_AGE) -> bool:
    """Read the stored AI health and apply ``live_ai_ready``. A read failure means fallback."""
    if not ai_config.live_ai_configured:
        return False
    try:
        health = status_repo.get_ai_health()
    except Exception:
        return False
    return live_ai_ready(ai_config, health, region=region,
                         now=(clock or SystemClock()).now(), max_age=max_age)
