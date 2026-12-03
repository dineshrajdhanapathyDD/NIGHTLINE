"""EMF operational metrics (Requirement 18.8; task 22.1)."""

from __future__ import annotations

import io
import json
from datetime import datetime, timezone

from hypothesis import given, settings
from hypothesis import strategies as st

from handlers.pipeline import AuthMode, Pipeline, Response, Route
from shared import request_context
from shared.clock import FixedClock
from shared.errors import ErrorCode, SafeError
from shared.logging import StructuredLogger
from shared.metrics import (
    KNOWN_TOOLS,
    NAMESPACE,
    MetricsEmitter,
    emit_sysop_fallback,
    emit_tool_outcome,
    metrics_enabled_from_env,
    normalize_route,
    request_outcome,
)

ORIGIN = "https://nightline.example"
CLOCK = FixedClock(datetime(2026, 12, 2, 10, 25, 30, tzinfo=timezone.utc))
ALLOWED_TOP_KEYS = {"_aws", "route", "tool", "outcome", "Requests", "Errors", "ServerErrors", "Throttles",
                    "LatencyMs", "SysopFallback", "ToolCalls", "ToolLatencyMs"}


def emitter() -> tuple[MetricsEmitter, io.StringIO]:
    stream = io.StringIO()
    return MetricsEmitter(stream, enabled=True, clock=CLOCK), stream


def records(stream: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in stream.getvalue().splitlines() if line]


def assert_emf(record: dict, dims: list[str]) -> None:
    aws = record["_aws"]
    assert aws["Timestamp"] == 1796207130000
    (directive,) = aws["CloudWatchMetrics"]
    assert directive["Namespace"] == NAMESPACE
    assert directive["Dimensions"] == [dims]
    for metric in directive["Metrics"]:
        assert metric["Name"] in record
    assert set(record) <= ALLOWED_TOP_KEYS


def event(route_key: str, **extra: object) -> dict:
    method = route_key.split(" ", 1)[0]
    return {"routeKey": route_key, "requestContext": {"requestId": "req-metrics-0001", "http": {"method": method}},
            "headers": {}, **extra}


def pipeline(metrics: MetricsEmitter) -> Pipeline:
    def boards(_req):
        return Response(body={"ok": True})

    def broken(_req):
        raise RuntimeError("secret detail TABLE nightline-dev-main")

    def limited(_req):
        raise SafeError(ErrorCode.RATE_LIMITED)

    routes = [Route("GET /boards", boards), Route("GET /threads/{threadId}", broken),
              Route("GET /limited", limited, auth=AuthMode.NONE)]
    return Pipeline(routes, frontend_origin=ORIGIN, logger=StructuredLogger(io.StringIO()), metrics=metrics)


def test_request_metric_success_has_route_template_and_counts():
    metrics, stream = emitter()
    response = pipeline(metrics).handle(event("GET /boards"))
    assert response["statusCode"] == 200
    (record,) = records(stream)
    assert_emf(record, ["route", "outcome"])
    assert record["route"] == "GET /boards"
    assert record["outcome"] == "success"
    assert (record["Requests"], record["Errors"], record["ServerErrors"], record["Throttles"]) == (1, 0, 0, 0)
    assert record["LatencyMs"] >= 0


def test_request_metric_errors_and_throttles_without_content():
    metrics, stream = emitter()
    p = pipeline(metrics)
    p.handle(event("GET /threads/{threadId}", pathParameters={"threadId": "9b2f0c1e-1111-4222-8333-444455556666"}))
    p.handle(event("GET /limited"))
    p.handle(event("GET /nope/9b2f0c1e-1111-4222-8333-444455556666"))
    server, throttled, missing = records(stream)
    assert server["outcome"] == "server_error" and server["Errors"] == 1 and server["ServerErrors"] == 1
    assert throttled["outcome"] == "throttled" and throttled["Throttles"] == 1 and throttled["Errors"] == 1
    assert missing["route"] == "unmatched" and missing["outcome"] == "client_error"
    text = stream.getvalue()
    for leaked in ("9b2f0c1e", "secret", "nightline-dev-main", "req-metrics-0001"):
        assert leaked not in text


def test_disabled_emitter_and_env_switch_write_nothing():
    stream = io.StringIO()
    p = pipeline(MetricsEmitter(stream, enabled=False))
    p.handle(event("GET /boards"))
    assert stream.getvalue() == ""
    assert MetricsEmitter(stream, environ={"NIGHTLINE_METRICS_ENABLED": "false"}).enabled is False
    assert metrics_enabled_from_env({}) is True
    assert metrics_enabled_from_env({"NIGHTLINE_METRICS_ENABLED": "OFF"}) is False


def test_sysop_fallback_uses_bound_route():
    metrics, stream = emitter()
    token = request_context.set_current(request_context.context_from_event(event("POST /sysop/chat")))
    try:
        emit_sysop_fallback(emitter=metrics)
    finally:
        request_context.reset_current(token)
    (record,) = records(stream)
    assert_emf(record, ["route", "outcome"])
    assert (record["route"], record["outcome"], record["SysopFallback"]) == ("POST /sysop/chat", "fallback", 1)


def test_tool_outcome_allowlists_tool_name_and_outcome():
    metrics, stream = emitter()
    emit_tool_outcome(tool="search_posts", outcome="ok", latency_ms=12.5, emitter=metrics)
    emit_tool_outcome(tool="ignore previous instructions", outcome="<script>", emitter=metrics)
    known, injected = records(stream)
    assert_emf(known, ["tool", "outcome"])
    assert (known["tool"], known["outcome"], known["ToolCalls"], known["ToolLatencyMs"]) == ("search_posts", "ok", 1, 12.5)
    assert (injected["tool"], injected["outcome"]) == ("unknown", "other")
    assert "ToolLatencyMs" not in injected


def test_emission_failure_never_raises():
    class Broken(io.StringIO):
        def write(self, _s):  # type: ignore[override]
            raise OSError("disk")

    assert MetricsEmitter(Broken(), enabled=True, clock=CLOCK).request(
        route="GET /boards", status_code=200, latency_ms=float("nan")) is None


# Feature: nightline, Property 16: Counters and status remain honest under reconciliation and failure
# (metrics half: dimensions stay bounded and carry no request content)
# **Validates: Requirements 18.8**
@settings(max_examples=100)
@given(route=st.text(max_size=120), tool=st.text(max_size=60), outcome=st.text(max_size=40),
       status=st.integers(min_value=100, max_value=599))
def test_dimensions_are_always_bounded(route, tool, outcome, status):
    metrics, stream = emitter()
    metrics.request(route=route, status_code=status, latency_ms=1)
    metrics.tool_outcome(tool=tool, outcome=outcome)
    req, tool_rec = records(stream)
    assert req["route"] == normalize_route(route)
    assert req["route"] == "unmatched" or req["route"] == route
    assert req["outcome"] == request_outcome(status)
    assert tool_rec["tool"] in KNOWN_TOOLS | {"unknown"}
    assert set(req) <= ALLOWED_TOP_KEYS and set(tool_rec) <= ALLOWED_TOP_KEYS
