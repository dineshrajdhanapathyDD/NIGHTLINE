"""Sysop request orchestration (design 10.3, 10.5, 10.7; Requirements 7.1, 7.6-7.9, 8.8, 8.9,
9.7, 18.3).

``SysopOrchestrator.answer`` runs one Sysop request:

1. Validates the question (1-1,000 characters after trimming) and the optional
   explicit context: ``boardId`` from the board allowlist and ``threadId`` in
   public ID format. Root-ness of ``threadId`` is checked by the ``get_thread``
   tool when it is used.
2. Creates exactly one ``ToolBudget`` for the request. Its deadline is 12.5 s
   after request start; the live planner derives its 8.5 s live window from it.
3. Uses the live planner only when ``use_live_planner`` says yes (live AI is
   configured and stored health is ``live`` for this model and Region).
   Otherwise the model is never called.
4. On ``LiveUnavailable`` (any reason), on ``BudgetExhausted`` during live, or
   on any other live failure, runs ``FallbackPlanner`` in the same request with
   the same budget. Tool results that live already retrieved are reused: the
   ``_ReusingTools`` runner returns the stored result for an identical
   validated tool call instead of executing it again, so reuse costs no budget.
5. Returns ``{answer, mode, citations, observedAt, availability}``. ``mode`` is
   ``live`` or ``fallback``; ``availability`` is ``{"status": "available",
   "reason": None}`` for live or ``{"status": "degraded", "reason": <safe code>}``.
6. If fallback retrieval also fails, raises retryable ``SYSOP_UNAVAILABLE``
   (503 with ``Retry-After``). User-input errors from explicit context (a reply
   ID or another board's thread) stay 400; an unknown thread is a 400 on
   ``threadId``, because the route contract has no 404.

P0 has no report or flag write path: only the five read tools exist. P1
(``moderation`` passed and enabled, design 10.6): the orchestrator parses a
``FlagIntent`` deterministically from the user question and explicit
``threadId`` only (``tools.flag_post.extract_flag_intent``), never from
retrieved data or model output, and wraps the tools in ``SysopTools`` so
``flag_post`` is callable but denied without a matching grant.

* No intent: the normal path; moderation questions stay advisory-only.
* Intent without a valid reason: the answer asks for one; no tool runs.
* Complete intent: live (when ready) may call ``flag_post`` with exactly the
  intent's arguments; if it did not, the orchestrator calls it itself through
  the same budgeted runner. The answer is server-composed from the report
  result (report ID and state); it never comes from model text.

Logging: one ``sysop.request`` entry with mode, outcome, fallback state, safe
reason code, latency and citation count. Tool names, tool latency and result
counts come from ``CommunityTools``. Question text, prompts, answers and
retrieved content are never logged; ``StructuredLogger`` also drops any field
outside its allowlist.
"""

from __future__ import annotations

import copy
import json
import threading
import time
from typing import Any, Callable

from models.validation import invalid, validate_board, validate_public_id, validate_question
from repositories.ports import StatusRepository, WorkCounters
from shared import request_context
from shared.clock import Clock, SystemClock, now_timestamp
from shared.config import AiConfig
from shared.errors import ErrorCode, SafeError
from shared.logging import StructuredLogger
from shared.metrics import MetricsEmitter, emit_sysop_fallback
from tools.budget import BudgetBound, BudgetExhausted, ToolBudget
from tools.community_tools import _REGISTRY as TOOL_REGISTRY
from tools.flag_post import FLAG_POST, FlagIntent, FlagPostTool, SysopTools, extract_flag_intent

from .fallback import FallbackPlanner
from .planner import AnswerPlanner, PlanContext, PlannedAnswer, ToolRunner
from .strands_adapter import LiveUnavailable, LiveUnavailableReason, use_live_planner

REQUEST_DEADLINE_SECONDS = 14.0

# Safe availability reasons for a degraded (fallback) answer.
REASON_LIVE_DISABLED = "LIVE_AI_DISABLED"
REASON_LIVE_NOT_VERIFIED = "LIVE_AI_NOT_VERIFIED"
REASON_LIVE_BUDGET = "LIVE_AI_BUDGET_EXHAUSTED"
REASON_FLAG_SERVER = "FLAG_REQUEST_SERVER_HANDLED"  # live did not make the matching call

# Errors caused by the caller's explicit context; returned as-is instead of 503.
_CLIENT_ERRORS = frozenset({ErrorCode.VALIDATION_ERROR, ErrorCode.ROOT_POST_REQUIRED})

PlannerFactory = Callable[[str], AnswerPlanner]  # availability reason -> fallback planner


class _UngroundedCitation(Exception):
    """A planner returned a citation that is not in its own grounding set."""


def _lower(value: Any) -> str | None:
    return value.lower() if isinstance(value, str) else None


def citations_grounded(planned: PlannedAnswer) -> bool:
    """Every post citation names a retrieved post with the same thread (and board);
    every board-only citation names a retrieved board."""
    posts = {item.postId.lower(): item for item in planned.grounding.posts}
    for citation in planned.citations:
        post_id = _lower(citation.get("postId"))
        if post_id is None:
            if citation.get("threadId") is not None \
                    or not planned.grounding.has_board(citation.get("boardId", "")):
                return False
            continue
        item = posts.get(post_id)
        if item is None or item.threadId.lower() != _lower(citation.get("threadId")) \
                or item.boardId != citation.get("boardId"):
            return False
    return True


class _ReusingTools:
    """Wraps the request's tools: serializes calls and reuses identical earlier results.

    Calls are serialized with a lock so a live tool call still running after the
    live deadline cannot interleave with fallback calls on the shared budget.
    Waiting for the lock is bounded by the budget's remaining time.
    """

    def __init__(self, tools: ToolRunner) -> None:
        self._tools = tools
        self._lock = threading.Lock()
        self._results: dict[str, dict[str, Any]] = {}
        # Live tool calls run on the live planner's worker thread, which does not
        # inherit context variables; rebind the request context so tool logs keep
        # the request ID.
        self._request_context = request_context.current()
        self.reused = 0

    @staticmethod
    def _key(name: Any, arguments: Any) -> str | None:
        spec = TOOL_REGISTRY.get(name) if isinstance(name, str) else None
        if spec is None:
            return None
        try:
            args = spec.validate(arguments)
        except SafeError:
            return None  # an invalid call is executed (and counted) by the tools
        return name + "\n" + json.dumps(args, sort_keys=True, separators=(",", ":"),
                                        default=lambda v: getattr(v, "value", str(v)))

    def call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
        if request_context.current() is None and self._request_context is not None:
            token = request_context.set_current(self._request_context)
            try:
                return self._call(name, arguments, budget)
            finally:
                request_context.reset_current(token)
        return self._call(name, arguments, budget)

    def _call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
        if not self._lock.acquire(timeout=budget.remaining_seconds()):
            raise BudgetExhausted(BudgetBound.DEADLINE)
        try:
            key = self._key(name, arguments)
            if key is not None and key in self._results:
                self.reused += 1
                return copy.deepcopy(self._results[key])
            result = self._tools.call(name, arguments, budget)
            if key is not None:
                self._results[key] = copy.deepcopy(result)
            return result
        finally:
            self._lock.release()


class SysopOrchestrator:
    def __init__(self, tools: ToolRunner, work: WorkCounters, *, ai_config: AiConfig,
                 status_repo: StatusRepository, region: str | None,
                 live_planner: AnswerPlanner | None = None,
                 fallback_factory: PlannerFactory | None = None,
                 clock: Clock | None = None, logger: StructuredLogger | None = None,
                 monotonic: Callable[[], float] = time.monotonic,
                 moderation: Any = None, identity: Any = None,
                 metrics: MetricsEmitter | None = None) -> None:
        self._tools = tools
        self._metrics = metrics
        # P1 flag_post only with an enabled ModerationService (design 10.6).
        self._moderation = moderation if moderation is not None and moderation.enabled else None
        self._identity = identity
        self._work = work
        self._config = ai_config
        self._status = status_repo
        self._region = region
        self._live = live_planner
        self._clock = clock or SystemClock()
        self._fallback_factory = fallback_factory or (
            lambda reason: FallbackPlanner(clock=self._clock, availability_reason=reason))
        self._log = logger or StructuredLogger()
        self._monotonic = monotonic

    # ---------------------------------------------------------------- public

    def answer(self, question: Any, board_id: Any = None, thread_id: Any = None) -> dict[str, Any]:
        started = self._monotonic()
        text = validate_question(question)
        ctx = PlanContext(
            boardId=validate_board(board_id).value if board_id is not None else None,
            threadId=validate_public_id(thread_id, "threadId") if thread_id is not None else None)
        budget = ToolBudget(self._work, monotonic=self._monotonic)
        flag: FlagPostTool | None = None
        runner: ToolRunner = self._tools
        if self._moderation is not None:
            # User channel and explicit context only; retrieved data never reaches this.
            intent = extract_flag_intent(text, ctx.threadId)
            flag = FlagPostTool(self._moderation, self._identity, intent, clock=self._clock,
                                logger=self._log, metrics=self._metrics)
            runner = SysopTools(self._tools, flag)
        tools = _ReusingTools(runner)
        if flag is not None and flag.intent is not None:
            return self._flag_request(flag, flag.intent, text, ctx, tools, budget, started)

        reason = self._live_skip_reason()
        if reason is None:
            assert self._live is not None
            try:
                planned = self._live.plan(text, ctx, tools, budget)
                return self._done(planned, started, tools, fallback=False, reason=None)
            except LiveUnavailable as exc:
                reason = exc.reason.value
            except _UngroundedCitation:
                reason = LiveUnavailableReason.INVALID_CITATIONS.value
            except BudgetExhausted:
                reason = REASON_LIVE_BUDGET
            except Exception:  # never let a live failure escape; fall back instead
                reason = LiveUnavailableReason.PROVIDER_ERROR.value

        try:
            planned = self._fallback_factory(reason).plan(text, ctx, tools, budget)
        except SafeError as exc:
            if exc.code in _CLIENT_ERRORS:
                self._log_outcome(started, tools, outcome="invalid_context", reason=reason,
                                  error=exc.code.value)
                raise
            if exc.code is ErrorCode.NOT_FOUND and ctx.threadId is not None:
                self._log_outcome(started, tools, outcome="invalid_context", reason=reason,
                                  error=ErrorCode.NOT_FOUND.value)
                raise invalid("threadId", "The thread was not found.") from None
            raise self._unavailable(started, tools, reason, exc.code.value) from None
        except Exception:
            raise self._unavailable(started, tools, reason, "UNHANDLED") from None
        return self._done(planned, started, tools, fallback=True, reason=reason)

    # ---------------------------------------------------------------- P1 flag

    def _flag_request(self, flag: FlagPostTool, intent: FlagIntent, text: str, ctx: PlanContext,
                      tools: _ReusingTools, budget: ToolBudget, started: float) -> dict[str, Any]:
        reason = self._live_skip_reason()
        if not intent.complete:
            problem = ("The reason must be 10-500 characters." if intent.reason_supplied
                       else "A reason is required.")
            answer = (f"{problem} To flag post {intent.post_id}, send: FLAG POST {intent.post_id} "
                      "REASON <your reason, 10-500 characters>. Nothing was reported.")
            return self._flag_done(answer, "fallback", reason or REASON_FLAG_SERVER, started,
                                   "flag_reason_required")
        mode = "fallback"
        if reason is None:
            assert self._live is not None
            try:
                self._live.plan(text, ctx, tools, budget)
                if flag.result is not None:
                    mode = "live"  # the model made exactly the granted call
                else:
                    reason = REASON_FLAG_SERVER
            except LiveUnavailable as exc:
                reason = exc.reason.value
            except BudgetExhausted:
                reason = REASON_LIVE_BUDGET
            except Exception:
                reason = LiveUnavailableReason.PROVIDER_ERROR.value
        if flag.result is None:
            try:
                tools.call(FLAG_POST, intent.arguments(), budget)
            except SafeError as exc:
                if exc.code is ErrorCode.NOT_FOUND:
                    answer = (f"No matching NIGHTLINE post was found for {intent.post_id}. "
                              "Nothing was reported.")
                    return self._flag_done(answer, "fallback", reason or REASON_FLAG_SERVER,
                                           started, "flag_not_found")
                raise self._unavailable(started, tools, reason, exc.code.value) from None
            except Exception:
                raise self._unavailable(started, tools, reason, "UNHANDLED") from None
        result = flag.result
        assert result is not None
        state = "already reported" if result["existing"] else "created"
        answer = (f"Report {result['reportId']} for post {result['postId']} is "
                  f"{result['status']} ({state}). A human moderator will review it; "
                  "no post was changed.")
        return self._flag_done(answer, mode, reason, started,
                               "flag_existing" if result["existing"] else "flag_created")

    def _flag_done(self, answer: str, mode: str, reason: str | None, started: float,
                   outcome: str) -> dict[str, Any]:
        availability = ({"status": "available", "reason": None} if mode == "live"
                        else {"status": "degraded", "reason": reason})
        self._log.info("sysop.request", mode=mode, outcome=outcome, fallback=mode != "live",
                       reasonCategory=reason, resultCount=0, latencyMs=self._elapsed_ms(started))
        if mode != "live":
            emit_sysop_fallback(emitter=self._metrics)
        return {"answer": answer, "mode": mode, "citations": [],
                "observedAt": now_timestamp(self._clock), "availability": availability}

    # ---------------------------------------------------------------- helpers

    def _live_skip_reason(self) -> str | None:
        """None when the live planner should run; otherwise the safe degraded reason."""
        if self._live is None or not self._config.live_ai_configured:
            return REASON_LIVE_DISABLED
        if not use_live_planner(self._config, self._status, region=self._region, clock=self._clock):
            return REASON_LIVE_NOT_VERIFIED
        return None

    def _done(self, planned: PlannedAnswer, started: float, tools: _ReusingTools, *,
              fallback: bool, reason: str | None) -> dict[str, Any]:
        if not citations_grounded(planned):
            if not fallback:
                raise _UngroundedCitation()  # answer() runs the fallback instead
            raise self._unavailable(started, tools, reason, "UNGROUNDED_CITATION")
        response = planned.to_response()
        self._log.info("sysop.request", mode=planned.mode, outcome="ok", fallback=fallback,
                       reasonCategory=reason, resultCount=len(response["citations"]),
                       latencyMs=self._elapsed_ms(started))
        if response["mode"] != "live":
            emit_sysop_fallback(emitter=self._metrics)  # counts only; no content
        return response

    def _unavailable(self, started: float, tools: _ReusingTools, reason: str | None,
                     error: str) -> SafeError:
        self._log_outcome(started, tools, outcome="unavailable", reason=reason, error=error)
        return SafeError(ErrorCode.SYSOP_UNAVAILABLE)

    def _log_outcome(self, started: float, tools: _ReusingTools, *, outcome: str,
                     reason: str | None, error: str) -> None:
        self._log.warning("sysop.request", mode="fallback", outcome=outcome, fallback=True,
                          reasonCategory=reason, errorCode=error, resultCount=0,
                          latencyMs=self._elapsed_ms(started))

    def _elapsed_ms(self, started: float) -> int:
        return int((self._monotonic() - started) * 1000)
