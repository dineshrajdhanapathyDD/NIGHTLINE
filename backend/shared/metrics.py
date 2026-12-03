"""Operational metrics as CloudWatch Embedded Metric Format (EMF) JSON lines.

Design 18 / Requirement 18.8. Each metric record is one JSON line written to
stdout; the Lambda log pipeline turns it into CloudWatch metrics. There is no
AWS SDK call and nothing touches AWS at import time.

Content rules (security steering, logging):

* Namespace ``NIGHTLINE``. Request and fallback metrics use only the
  dimensions ``route`` and ``outcome``. Tool metrics use ``tool`` and
  ``outcome``, where ``tool`` comes from a fixed allowlist of Sysop tool names
  (anything else, such as a model-invented name, becomes ``unknown``).
* Dimension values are normalized to bounded, allowlisted shapes: a route is a
  route template such as ``GET /threads/{threadId}`` (never a concrete path
  with IDs), and outcomes come from fixed sets. Unknown values collapse to
  ``unmatched``/``other`` so cardinality stays bounded.
* No user, session, handle, post, or request IDs; no bodies, questions,
  prompts, model output, or error messages. Only the numbers below.

Metrics:

========================  =====================  ============================
Metric                    Unit                   Emitted by
========================  =====================  ============================
``Requests``              Count                  ``request()`` (pipeline)
``Errors``                Count (0/1, >= 400)    ``request()``
``ServerErrors``          Count (0/1, >= 500)    ``request()``
``Throttles``             Count (0/1, 429)       ``request()``
``LatencyMs``             Milliseconds           ``request()``
``SysopFallback``         Count                  ``sysop_fallback()``
``ToolCalls``             Count                  ``tool_outcome()``
``ToolLatencyMs``         Milliseconds           ``tool_outcome()`` (optional)
========================  =====================  ============================

Emission is on by default and is disabled with ``NIGHTLINE_METRICS_ENABLED``
set to ``false``/``0``/``no``/``off``, or by constructing
``MetricsEmitter(enabled=False)``. Emission never raises into a request.
"""

from __future__ import annotations

import json
import os
import re
import sys
from typing import Mapping, TextIO

from shared import request_context
from shared.clock import Clock, SystemClock, to_epoch_ms

NAMESPACE = "NIGHTLINE"
ENABLED_ENV = "NIGHTLINE_METRICS_ENABLED"
_DISABLED_VALUES = frozenset({"false", "0", "no", "off"})

UNMATCHED_ROUTE = "unmatched"
UNKNOWN_TOOL = "unknown"
OTHER_OUTCOME = "other"

_ROUTE_RE = re.compile(r"^(GET|HEAD|POST|PUT|PATCH|DELETE) /[A-Za-z0-9/{}_.-]{0,80}$")

REQUEST_OUTCOMES = frozenset({"success", "client_error", "throttled", "server_error"})
TOOL_OUTCOMES = frozenset({"ok", "bounded", "invalid", "error", "denied", "rejected", "budget_exhausted",
                           "timeout"})
# Sysop tools (design 10.4; P1 flag_post). Kept here, not imported from tools/,
# so shared/ stays independent of agents and tools.
KNOWN_TOOLS = frozenset({
    "list_boards",
    "search_posts",
    "get_recent_posts",
    "get_thread",
    "summarize_board",
    "flag_post",
})


def metrics_enabled_from_env(environ: Mapping[str, str] | None = None) -> bool:
    raw = (os.environ if environ is None else environ).get(ENABLED_ENV)
    return raw is None or raw.strip().lower() not in _DISABLED_VALUES


def normalize_route(value: object) -> str:
    """A route template from the allowlisted shape, else ``unmatched``."""
    return value if isinstance(value, str) and _ROUTE_RE.fullmatch(value) else UNMATCHED_ROUTE


def normalize_tool(value: object) -> str:
    return value if isinstance(value, str) and value in KNOWN_TOOLS else UNKNOWN_TOOL


def normalize_tool_outcome(value: object) -> str:
    return value if isinstance(value, str) and value in TOOL_OUTCOMES else OTHER_OUTCOME


def request_outcome(status_code: int) -> str:
    if status_code == 429:
        return "throttled"
    if status_code >= 500:
        return "server_error"
    if status_code >= 400:
        return "client_error"
    return "success"


def _non_negative(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value != value or value < 0 or value == float("inf"):  # NaN, negative, inf
        return None
    return value


class MetricsEmitter:
    """Writes EMF records. ``stream`` defaults to ``sys.stdout`` at write time."""

    def __init__(
        self,
        stream: TextIO | None = None,
        *,
        enabled: bool | None = None,
        clock: Clock | None = None,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self._stream = stream
        self._enabled = metrics_enabled_from_env(environ) if enabled is None else enabled
        self._clock = clock or SystemClock()

    @property
    def enabled(self) -> bool:
        return self._enabled

    # ---------------------------------------------------------------- record

    def build(self, dimensions: Mapping[str, str], metrics: Mapping[str, tuple[float, str]]) -> dict[str, object]:
        """One EMF record. ``metrics`` maps name -> (value, unit)."""
        record: dict[str, object] = {
            "_aws": {
                "Timestamp": to_epoch_ms(self._clock.now()),
                "CloudWatchMetrics": [{
                    "Namespace": NAMESPACE,
                    "Dimensions": [list(dimensions)],
                    "Metrics": [{"Name": name, "Unit": unit} for name, (_, unit) in metrics.items()],
                }],
            },
        }
        record.update(dimensions)
        for name, (value, _) in metrics.items():
            record[name] = value
        return record

    def _emit(self, dimensions: Mapping[str, str], metrics: Mapping[str, tuple[float, str]]) -> dict[str, object] | None:
        if not self._enabled:
            return None
        try:
            record = self.build(dimensions, metrics)
            stream = self._stream if self._stream is not None else sys.stdout
            stream.write(json.dumps(record, ensure_ascii=True, separators=(",", ":"), allow_nan=False) + "\n")
            return record
        except Exception:  # metrics are additive; never fail a request
            return None

    # ---------------------------------------------------------------- helpers

    def request(self, *, route: object, status_code: int, latency_ms: object) -> dict[str, object] | None:
        """Per-request metric (pipeline). ``route`` must be a matched route template."""
        outcome = request_outcome(status_code)
        metrics: dict[str, tuple[float, str]] = {
            "Requests": (1, "Count"),
            "Errors": (1 if status_code >= 400 else 0, "Count"),
            "ServerErrors": (1 if status_code >= 500 else 0, "Count"),
            "Throttles": (1 if status_code == 429 else 0, "Count"),
        }
        latency = _non_negative(latency_ms)
        if latency is not None:
            metrics["LatencyMs"] = (latency, "Milliseconds")
        return self._emit({"route": normalize_route(route), "outcome": outcome}, metrics)

    def sysop_fallback(self, *, route: object = None) -> dict[str, object] | None:
        """One Deterministic_Fallback use. Route defaults to the bound request route."""
        return self._emit({"route": normalize_route(route if route is not None else _current_route()),
                           "outcome": "fallback"},
                          {"SysopFallback": (1, "Count")})

    def tool_outcome(self, *, tool: object, outcome: object,
                     latency_ms: object = None) -> dict[str, object] | None:
        """One Sysop tool call by allowlisted tool name and fixed outcome."""
        metrics: dict[str, tuple[float, str]] = {"ToolCalls": (1, "Count")}
        latency = _non_negative(latency_ms)
        if latency is not None:
            metrics["ToolLatencyMs"] = (latency, "Milliseconds")
        return self._emit({"tool": normalize_tool(tool), "outcome": normalize_tool_outcome(outcome)}, metrics)


def _current_route() -> str | None:
    ctx = request_context.current()
    return ctx.route if ctx is not None else None


_default: MetricsEmitter | None = None


def default_emitter() -> MetricsEmitter:
    """Process-wide emitter configured from the environment on first use."""
    global _default
    if _default is None:
        _default = MetricsEmitter()
    return _default


def emit_sysop_fallback(*, route: object = None, emitter: MetricsEmitter | None = None) -> None:
    """Called by ``agents.orchestrator`` for every answer returned in fallback mode."""
    (emitter or default_emitter()).sysop_fallback(route=route)


def emit_tool_outcome(*, tool: object, outcome: object, latency_ms: object = None,
                      emitter: MetricsEmitter | None = None) -> None:
    """Called by ``CommunityTools`` and ``FlagPostTool`` for every tool call."""
    (emitter or default_emitter()).tool_outcome(tool=tool, outcome=outcome, latency_ms=latency_ms)


__all__ = [
    "ENABLED_ENV",
    "KNOWN_TOOLS",
    "MetricsEmitter",
    "NAMESPACE",
    "default_emitter",
    "emit_sysop_fallback",
    "emit_tool_outcome",
    "metrics_enabled_from_env",
    "normalize_route",
    "request_outcome",
]
