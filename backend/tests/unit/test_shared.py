"""Unit and property tests for backend/shared (task 2.1).

Covers requirements 6.4, 6.5, 8.3, 17.6, 17.7, 17.9.
"""

import io
import json

import pytest
from hypothesis import given
from hypothesis import strategies as st

from shared import request_context
from shared.config import (
    DEFAULT_SESSION_TTL_SECONDS,
    ConfigError,
    load_config,
)
from shared.errors import CATALOG, ErrorCode, SafeError, to_safe_error
from shared.logging import StructuredLogger

BASE_ENV = {
    "NIGHTLINE_ENV": "dev",
    "FRONTEND_ORIGIN": "https://app.example.com",
    "TABLE_NAME": "nightline-dev-community",
    "SESSION_HASH_PEPPER_PARAMETER": "/nightline/dev/session-pepper",
    "CURSOR_SIGNING_KEY_PARAMETER": "/nightline/dev/cursor-key",
}

FLAG_VARS = [
    "DEMO_AUTH_ENABLED", "DEMO_NON_PRIVILEGED_ENABLED", "DEMO_PRIVILEGED_ENABLED",
    "MODERATION_ENABLED", "STATUS_ENABLED", "GAME_ENABLED", "LIVE_AI_ENABLED",
    "FILE_LIBRARY_ENABLED", "MCP_ENABLED",
]


def env(**overrides):
    merged = dict(BASE_ENV)
    merged.update(overrides)
    return {k: v for k, v in merged.items() if v is not None}


# ---------------------------------------------------------------- config


def test_flags_default_false_and_no_model_default():
    cfg = load_config(env())
    assert cfg.session_ttl_seconds == DEFAULT_SESSION_TTL_SECONDS
    assert not any(vars(cfg.features).values())
    assert not cfg.demo.enabled and cfg.demo.role_for("anyone") is None
    assert cfg.ai.live_ai_enabled is False
    assert cfg.ai.bedrock_model_id is None
    assert cfg.ai.live_ai_configured is False


def test_live_ai_without_model_id_stays_unconfigured():
    cfg = load_config(env(LIVE_AI_ENABLED="true"))
    assert cfg.ai.live_ai_configured is False
    assert cfg.ai.unavailable_reason == "model_identifier_not_configured"
    cfg = load_config(env(LIVE_AI_ENABLED="true", BEDROCK_MODEL_ID="example.model-v1:0"))
    assert cfg.ai.live_ai_configured is True
    assert cfg.ai.bedrock_model_id == "example.model-v1:0"


@pytest.mark.parametrize("name", ["NIGHTLINE_ENV", "FRONTEND_ORIGIN", "TABLE_NAME",
                                  "SESSION_HASH_PEPPER_PARAMETER", "CURSOR_SIGNING_KEY_PARAMETER"])
def test_required_values(name):
    with pytest.raises(ConfigError) as exc:
        load_config(env(**{name: None}))
    assert exc.value.variable == name


@pytest.mark.parametrize("origin", ["*", "https://app.example.com/", "https://app.example.com/path",
                                    "http://app.example.com", "ftp://app.example.com",
                                    "https://user@app.example.com", "https://app.example.com?x=1"])
def test_origin_must_be_exact(origin):
    with pytest.raises(ConfigError):
        load_config(env(FRONTEND_ORIGIN=origin))


def test_origin_allows_local_http_in_dev_only():
    assert load_config(env(FRONTEND_ORIGIN="http://localhost:5173")).frontend_origin == "http://localhost:5173"
    with pytest.raises(ConfigError):
        load_config(env(NIGHTLINE_ENV="prod", FRONTEND_ORIGIN="http://localhost:5173"))


@pytest.mark.parametrize("ttl", ["0", "86401", "-5", "abc"])
def test_session_ttl_bounds(ttl):
    with pytest.raises(ConfigError):
        load_config(env(SESSION_TTL_SECONDS=ttl))
    assert load_config(env(SESSION_TTL_SECONDS="86400")).session_ttl_seconds == 86400


def test_invalid_flag_value_rejected_without_echoing_value():
    with pytest.raises(ConfigError) as exc:
        load_config(env(MODERATION_ENABLED="sneaky-secret-value"))
    assert "sneaky-secret-value" not in str(exc.value)


def test_demo_roles_come_only_from_server_mapping():
    cfg = load_config(env(
        DEMO_AUTH_ENABLED="true", DEMO_NON_PRIVILEGED_ENABLED="true", DEMO_PRIVILEGED_ENABLED="true",
        DEMO_HANDLE_ALLOWLIST="Alice,ModBob",
        DEMO_HANDLE_ROLE_MAP=json.dumps({"Alice": "member", "ModBob": "moderator"}),
        DEMO_CREDENTIAL_PARAMETER="/nightline/dev/demo-credential",
    ))
    assert cfg.demo.valid
    assert cfg.demo.role_for("alice") == "member"
    assert cfg.demo.role_for("MODBOB") == "moderator"
    assert cfg.demo.role_for("stranger") is None


@pytest.mark.parametrize("overrides", [
    {"DEMO_HANDLE_ROLE_MAP": json.dumps({"Alice": "admin"})},           # role outside vocabulary
    {"DEMO_HANDLE_ROLE_MAP": json.dumps({"Mallory": "member"})},        # not allowlisted
    {"DEMO_HANDLE_ROLE_MAP": "not json"},
    {"DEMO_PRIVILEGED_ENABLED": "true"},                                # no credential parameter
    {"DEMO_NON_PRIVILEGED_ENABLED": "maybe"},
])
def test_invalid_demo_config_disables_demo_without_crashing(overrides):
    base = {"DEMO_AUTH_ENABLED": "true", "DEMO_NON_PRIVILEGED_ENABLED": "true",
            "DEMO_HANDLE_ALLOWLIST": "Alice", "DEMO_HANDLE_ROLE_MAP": json.dumps({"Alice": "member"})}
    base.update(overrides)
    cfg = load_config(env(**base))
    assert cfg.demo.valid is False
    assert cfg.demo.role_for("Alice") is None


def test_safe_diagnostics_exclude_names_and_identifiers():
    cfg = load_config(env(LIVE_AI_ENABLED="true", BEDROCK_MODEL_ID="example.model-v1:0"))
    dumped = json.dumps(cfg.safe_diagnostics())
    for secretish in ["nightline-dev-community", "session-pepper", "cursor-key", "example.model"]:
        assert secretish not in dumped


@given(st.dictionaries(st.sampled_from(FLAG_VARS), st.sampled_from(["", "false", "FALSE", "0"])))
def test_property_flags_false_when_absent_or_false(flags):
    """**Validates: Requirements 8.3, 17.6** - every flag is off unless explicitly true."""
    cfg = load_config(env(**flags))
    assert not any(vars(cfg.features).values())
    assert not cfg.demo.enabled
    assert not cfg.ai.live_ai_enabled


# ---------------------------------------------------------------- errors

EXPECTED_STATUS = {
    "VALIDATION_ERROR": {400}, "ROOT_POST_REQUIRED": {400}, "INVALID_CURSOR": {400},
    "HANDLE_UNAVAILABLE": {400, 409}, "UNAUTHENTICATED": {401}, "FORBIDDEN": {403},
    "DEMO_ACCESS_DENIED": {403}, "NOT_FOUND": {404}, "IDEMPOTENCY_CONFLICT": {409},
    "REPORT_VERSION_CONFLICT": {409}, "PAYLOAD_TOO_LARGE": {413}, "RATE_LIMITED": {429},
    "DEPENDENCY_UNAVAILABLE": {503}, "SYSOP_UNAVAILABLE": {503},
}


def test_catalog_matches_design_7_2():
    assert {c.value: set(e.statuses) for c, e in CATALOG.items()} == EXPECTED_STATUS


@pytest.mark.parametrize("code", list(ErrorCode))
def test_every_code_maps_to_common_envelope(code):
    resp = SafeError(code).to_response("req-12345678")
    body = json.loads(resp["body"])
    assert set(body) == {"error"}
    assert set(body["error"]) == {"code", "message", "requestId"}
    assert body["error"]["code"] == code.value
    assert body["error"]["requestId"] == "req-12345678"
    assert resp["headers"]["X-Request-Id"] == "req-12345678"
    assert resp["headers"]["Cache-Control"] == "no-store"
    assert resp["statusCode"] in EXPECTED_STATUS[code.value]


def test_fields_included_and_status_variant():
    err = SafeError(ErrorCode.HANDLE_UNAVAILABLE, status=409, fields={"handle": "Already in use"})
    assert err.status == 409
    assert err.envelope("r" * 8)["error"]["fields"] == {"handle": "Already in use"}
    with pytest.raises(ValueError):
        SafeError(ErrorCode.NOT_FOUND, status=400)


def test_retry_guidance_for_429_and_retryable_503():
    assert SafeError(ErrorCode.RATE_LIMITED, retry_after=42).headers("r" * 8)["Retry-After"] == "42"
    assert "Retry-After" in SafeError(ErrorCode.SYSOP_UNAVAILABLE).headers("r" * 8)
    assert "Retry-After" in SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE, retryable=True).headers("r" * 8)
    assert "Retry-After" not in SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE).headers("r" * 8)
    assert "Retry-After" not in SafeError(ErrorCode.NOT_FOUND).headers("r" * 8)


def test_demo_denied_message_is_fixed():
    assert SafeError("DEMO_ACCESS_DENIED").message == SafeError("DEMO_ACCESS_DENIED").message
    with pytest.raises(ValueError):
        SafeError(ErrorCode.DEMO_ACCESS_DENIED, message="handle not allowlisted")


def test_unexpected_exception_is_generic():
    leak = RuntimeError("Table nightline-dev-community KeyConditionExpression PK = :pk arn:aws:dynamodb")
    err = to_safe_error(leak)
    body = err.to_response("r" * 8)["body"]
    assert err.code is ErrorCode.DEPENDENCY_UNAVAILABLE and err.status == 503
    for fragment in ["nightline-dev-community", "KeyCondition", "arn:aws", "Traceback"]:
        assert fragment not in body


# ---------------------------------------------------------------- request IDs


def test_request_id_generation_and_resolution():
    rid = request_context.new_request_id()
    assert len(rid) == 32 and rid != request_context.new_request_id()
    assert request_context.resolve_request_id("abcDEF12-3456") == "abcDEF12-3456"
    for bad in [None, "", "short", "a\nb-injected-0000", "x" * 65, 123]:
        assert request_context.REQUEST_ID_RE.fullmatch(request_context.resolve_request_id(bad))


def test_http_api_request_id_with_padding_is_reused():
    # API Gateway HTTP API $context.requestId values may contain "=" padding.
    for upstream in ["Abc1DEfGhIjK2Lm=", "AbCdEfGhIjKlMnO=", "a1b2c3d4==", "x" * 63 + "="]:
        assert request_context.resolve_request_id(upstream) == upstream
        ctx = request_context.context_from_event({"requestContext": {"requestId": upstream}})
        assert ctx.request_id == upstream
    # "=" is the only new character: no leading "=", still bounded, no other symbols.
    for bad in ["=Abc1DEfGhIjK2Lm", "x" * 64 + "=", "Abc1DEf+hIjK2Lm=", "Abc1DEf/hIjK2Lm=",
                "Abc1DEf hIjK2Lm=", "Abc1DEfGh=\r\nX-Evil: 1", "Abc1DEf;GhIjK2Lm=", "abc=def"]:
        resolved = request_context.resolve_request_id(bad)
        assert resolved != bad and len(resolved) == 32


def test_context_from_event_ignores_body_and_binds():
    ctx = request_context.context_from_event(
        {"routeKey": "GET /boards", "requestContext": {"requestId": "Abc123-xyz789"}, "body": "secret"})
    assert ctx.request_id == "Abc123-xyz789" and ctx.route == "GET /boards"
    token = request_context.set_current(ctx)
    try:
        assert request_context.current_request_id() == "Abc123-xyz789"
    finally:
        request_context.reset_current(token)
    assert request_context.current_request_id() is None


# ---------------------------------------------------------------- logging


def test_log_entry_has_required_fields_and_drops_sensitive_ones():
    stream = io.StringIO()
    logger = StructuredLogger(stream, clock=lambda: "2025-01-01T00:00:00.000Z")
    ctx = request_context.RequestContext(request_id="Req-00000001", route="POST /posts")
    token = request_context.set_current(ctx)
    try:
        logger.request_completed(
            status_code=400, outcome="rejected", error_code="VALIDATION_ERROR",
            body='{"content":"private post"}', cookie="nl_session=abc", headers={"Authorization": "x"},
            secret="pepper", sessionId="s-1", content="private post", prompt="system prompt",
        )
    finally:
        request_context.reset_current(token)
    line = stream.getvalue()
    entry = json.loads(line)
    assert {"timestamp", "level", "requestId", "route", "latencyMs", "outcome", "errorCode"} <= set(entry)
    assert entry["requestId"] == "Req-00000001" and entry["level"] == "WARNING"
    for leaked in ["private post", "nl_session", "pepper", "Authorization", "s-1", "system prompt"]:
        assert leaked not in line


def test_log_strips_control_characters_and_non_scalars():
    stream = io.StringIO()
    entry = StructuredLogger(stream).info("evt", outcome="ok\nFAKE ENTRY", resultCount={"nested": 1})
    assert stream.getvalue().count("\n") == 1
    assert entry["outcome"] == "ok FAKE ENTRY"
    assert "resultCount" not in entry


@given(st.dictionaries(st.text(min_size=1, max_size=20).filter(lambda k: k not in {"self", "level", "event"}),
                       st.text(max_size=50), max_size=10))
def test_property_only_allowlisted_keys_logged(fields):
    """**Validates: Requirements 17.6, 17.9** - unknown keys never reach the log."""
    from shared.logging import ALLOWED_FIELDS
    entry = StructuredLogger(io.StringIO()).build("INFO", "evt", **fields)
    assert set(entry) <= ALLOWED_FIELDS | {"timestamp", "level", "event", "requestId"}
