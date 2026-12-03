"""P1 guarded ``flag_post`` Sysop tool (design 10.4, 10.6; Requirements 7.3, 7.10, 7.12, 9.6).

``flag_post`` exists only when Moderation_Enabled is active: the orchestrator
builds a ``FlagPostTool`` and wraps the request's tools in ``SysopTools`` only
then, and the live planner receives ``FLAG_POST_SCHEMA`` only then. With
moderation disabled the registry is exactly the five P0 read tools and a
``flag_post`` call is an unknown tool (rejected and counted).

Two-channel authorization. The model's wish to call the tool is never enough:

1. ``extract_flag_intent`` reads only the current user question and the
   explicit root ``threadId`` request context. It never sees retrieved posts,
   handles, search results, or model output, so stored text cannot create
   intent. It accepts one documented, anchored command form (case-insensitive)::

       FLAG POST <postId> [REASON <reason>]
       REPORT POST <postId> [REASON <reason>]
       FLAG THIS POST|THREAD [REASON <reason>]   (target = request threadId)

   ``post`` is optional before the ID, ``please`` may lead, and ``because`` is
   accepted for ``REASON``. Anything else is not an explicit flag request and
   gets the normal (advisory-only) Sysop path.
2. The resulting ``FlagIntent`` is request scoped (one ``FlagPostTool`` per
   request, bound to the request ID and actor). A call is executed only when the
   intent is complete (reason 10-500 characters after trimming) and the call's
   ``postId`` and trimmed ``reason`` equal the intent exactly. Any other call is
   denied with ``FORBIDDEN``, logged by safe metadata, and still counts toward
   the six-call ``ToolBudget``.
3. The report is created only through ``ModerationService.create_report`` with
   the server-resolved identity and a deterministic ``Idempotency-Key`` derived
   from actor, post, and reason, so retries and repeats return the same report
   (idempotent replay or 24-hour dedupe). The grant is single use: after one
   successful call, later calls in the request return the stored result.

The tool never changes post content or visibility and never changes report
disposition. No pending intent is stored between requests: a missing reason
gets a request for it and the user repeats the full command.
"""

from __future__ import annotations

import copy
import hashlib
import re
import time
from dataclasses import dataclass
from typing import Any, Mapping

from models.validation import (REASON_MAX, REASON_MIN, invalid, validate_public_id,
                               validate_report_reason)
from services.identity import Identity
from services.moderation import ModerationService
from shared import request_context
from shared.clock import Clock, SystemClock, now_timestamp
from shared.errors import ErrorCode, SafeError, to_safe_error
from shared.logging import StructuredLogger
from shared.metrics import MetricsEmitter, emit_tool_outcome

from .budget import BudgetExhausted, CallCost, ToolBudget
from .community_tools import _ID_PROP, UNTRUSTED_LABEL

FLAG_POST = "flag_post"
IDEMPOTENCY_PREFIX = "sysop-flag-"

FLAG_POST_SCHEMA: Mapping[str, Any] = {
    "name": FLAG_POST,
    "description": (
        "Submit one report on a post for human moderator review. Changes no post. "
        "The server accepts it only for an explicit flag request in the visitor's own "
        "question, with exactly that postId and reason; any other call is rejected."),
    "parameters": {
        "type": "object",
        "properties": {"postId": dict(_ID_PROP),
                       "reason": {"type": "string", "minLength": REASON_MIN,
                                  "maxLength": REASON_MAX}},
        "required": ["postId", "reason"],
        "additionalProperties": False,
    },
}

_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_FLAG_COMMAND = re.compile(
    r"\A\s*(?:please\s+)?(?:flag|report)\s+"
    r"(?:(?:post\s+)?(?P<id>" + _UUID + r")|(?P<this>this\s+(?:post|thread)))"
    r"(?:\s*[,.;:-]?\s*(?:reason|because)\b\s*[:=-]?(?P<reason>.*))?\s*\Z",
    re.IGNORECASE | re.DOTALL)


# --------------------------------------------------------------------------- intent


@dataclass(frozen=True)
class FlagIntent:
    """Explicit, user-channel flag request for one request.

    ``reason`` is the validated, trimmed reason, or ``None`` when it was missing
    (``reason_supplied=False``) or outside 10-500 characters (``True``).
    """

    post_id: str
    reason: str | None
    reason_supplied: bool = False

    @property
    def complete(self) -> bool:
        return self.reason is not None

    def arguments(self) -> dict[str, str]:
        if self.reason is None:
            raise ValueError("incomplete flag intent")
        return {"postId": self.post_id, "reason": self.reason}


def extract_flag_intent(question: str, thread_id: str | None = None) -> FlagIntent | None:
    """Deterministic parse of the user question; ``None`` unless it is an explicit flag command.

    Receives only the user channel and the explicit root ``threadId`` context.
    """
    if not isinstance(question, str):
        return None
    match = _FLAG_COMMAND.fullmatch(question)
    if match is None:
        return None
    if match.group("id") is not None:
        target = match.group("id").lower()
    elif thread_id is not None:
        target = validate_public_id(thread_id, "threadId")
    else:
        return None  # "flag this post" without an explicit thread context names no target
    raw = match.group("reason")
    if raw is None or not raw.strip():
        return FlagIntent(target, None, reason_supplied=False)
    try:
        return FlagIntent(target, validate_report_reason(raw))
    except SafeError:
        return FlagIntent(target, None, reason_supplied=True)


def flag_idempotency_key(actor_id: str, post_id: str, reason: str) -> str:
    """Deterministic key: the same actor, post, and reason always map to one report request."""
    digest = hashlib.sha256(f"{actor_id}\n{post_id}\n{reason}".encode("utf-8")).hexdigest()
    return IDEMPOTENCY_PREFIX + digest[:48]


def _validate_arguments(arguments: Any) -> dict[str, str]:
    if not isinstance(arguments, Mapping):
        raise invalid("arguments", "Must be an object.")
    for key in arguments:
        if key not in ("postId", "reason"):
            raise invalid("arguments", "Contains an unsupported argument.")
    if "postId" not in arguments or "reason" not in arguments:
        raise invalid("arguments", "Required: postId and reason.")
    return {"postId": validate_public_id(arguments["postId"], "postId"),
            "reason": validate_report_reason(arguments["reason"])}


def flag_denied() -> SafeError:
    return SafeError(ErrorCode.FORBIDDEN)


# --------------------------------------------------------------------------- tool


class FlagPostTool:
    """Request-scoped ``flag_post`` executor holding the request's ``FlagIntent`` grant."""

    def __init__(self, moderation: ModerationService, identity: Identity | None,
                 intent: FlagIntent | None, *, clock: Clock | None = None,
                 logger: StructuredLogger | None = None,
                 metrics: MetricsEmitter | None = None) -> None:
        self._metrics = metrics
        self._moderation = moderation
        self._identity = identity
        self.intent = intent
        self._request_id = request_context.current_request_id()
        self._clock = clock or SystemClock()
        self._log = logger or StructuredLogger()
        self.result: dict[str, Any] | None = None
        self.denied = 0

    def _authorized(self, args: Mapping[str, str]) -> bool:
        intent = self.intent
        return (intent is not None and intent.complete and self._moderation.enabled
                and isinstance(self._identity, Identity)
                and request_context.current_request_id() == self._request_id
                and args["postId"] == intent.post_id and args["reason"] == intent.reason)

    def call(self, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
        started = time.perf_counter()
        try:
            budget.begin_call()
            try:
                args = _validate_arguments(arguments)
            except SafeError:
                raise flag_denied() from None
            if not self._authorized(args):
                raise flag_denied()
            if self.result is not None:  # single-use grant: no second write
                self._record(started, "ok")
                return copy.deepcopy(self.result)
            budget.reserve(CallCost(), posts=False)
            assert self._identity is not None
            outcome = self._moderation.create_report(
                self._identity, args["postId"], {"reason": args["reason"]},
                flag_idempotency_key(self._identity.user_id, args["postId"], args["reason"]))
        except BudgetExhausted as exc:
            self._record(started, "budget_exhausted", error=exc, reason=exc.bound.value)
            raise
        except SafeError as exc:
            if exc.code is ErrorCode.FORBIDDEN:
                self.denied += 1
                self._record(started, "denied", error=exc)
            else:
                self._record(started, "error", error=exc)
            raise
        except Exception as exc:
            safe = to_safe_error(exc)
            self._record(started, "error", error=safe)
            raise safe from None
        report = outcome.body["report"]
        self.result = {"tool": FLAG_POST, "dataLabel": UNTRUSTED_LABEL,
                       "observedAt": now_timestamp(self._clock), "bounded": False,
                       "reportId": report["reportId"], "postId": report["postId"],
                       "status": report["status"],
                       "existing": bool(outcome.existing or outcome.replayed)}
        self._record(started, "ok", count=1)
        return copy.deepcopy(self.result)

    def _record(self, started: float, outcome: str, *, count: int | None = None,
                error: SafeError | None = None, reason: str | None = None) -> None:
        latency_ms = round((time.perf_counter() - started) * 1000, 1)
        self._log.info("sysop.tool", toolName=FLAG_POST, toolLatencyMs=latency_ms,
                       resultCount=count, outcome=outcome, bounded=False,
                       errorCode=None if error is None else error.code.value,
                       reasonCategory=reason)
        # Tool name, fixed outcome, and latency only; never the post ID or reason.
        emit_tool_outcome(tool=FLAG_POST, outcome=outcome, latency_ms=latency_ms,
                          emitter=self._metrics)


class SysopTools:
    """P1 registry: the P0 tool runner plus ``flag_post``. Built only when moderation is on."""

    def __init__(self, community: Any, flag: FlagPostTool) -> None:
        self._community = community
        self.flag = flag

    def call(self, name: Any, arguments: Any, budget: ToolBudget) -> dict[str, Any]:
        if name == FLAG_POST:
            return self.flag.call(arguments, budget)
        return self._community.call(name, arguments, budget)


__all__ = [
    "FLAG_POST",
    "FLAG_POST_SCHEMA",
    "FlagIntent",
    "FlagPostTool",
    "SysopTools",
    "extract_flag_intent",
    "flag_denied",
    "flag_idempotency_key",
]
