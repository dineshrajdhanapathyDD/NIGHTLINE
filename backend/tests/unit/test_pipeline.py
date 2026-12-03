"""Shared HTTP pipeline (task 8.1; Requirements 2.16, 6.2-6.5, 17.2, 17.4)."""

from __future__ import annotations

import base64
import io
import json
from datetime import datetime, timezone

import pytest

from handlers.pipeline import (
    MAX_BODY_BYTES,
    AuthMode,
    Pipeline,
    Request,
    Response,
    Route,
    clear_session_cookie,
    session_cookie,
)
from models.validation import CONTENT_MAX
from repositories.memory import InMemoryRepository
from services.identity import SESSION_COOKIE_NAME, IdentityService
from services.rate_limit import RateLimiter, RateOperation
from shared.clock import FixedClock
from shared.logging import StructuredLogger
from shared.secrets import FakeSecretProvider

ORIGIN = "https://nightline.example.com"
PEPPER_NAME = "/nightline/dev/session-pepper"
NOW = datetime(2026, 12, 2, 22, 15, 30, tzinfo=timezone.utc)
REQUEST_ID = "req-0123456789abcdef"
POST_FIELDS = frozenset({"boardId", "title", "content"})


class Harness:
    def __init__(self, *, feature_on: bool = True) -> None:
        self.repo = InMemoryRepository()
        self.clock = FixedClock(NOW)
        self.log = io.StringIO()
        logger = StructuredLogger(self.log)
        self.identity = IdentityService(
            self.repo, FakeSecretProvider({PEPPER_NAME: "p" * 48}),
            pepper_parameter=PEPPER_NAME, clock=self.clock, logger=logger,
        )
        self.limiter = RateLimiter(self.repo, clock=self.clock)
        self.calls: list[Request] = []
        self.feature_on = feature_on

        def ok(request: Request) -> Response:
            self.calls.append(request)
            identity = request.identity
            return Response(201 if request.method == "POST" else 200,
                            {"handle": identity.handle if identity else None,
                             "body": dict(request.body) if request.body else None})

        def boom(request: Request) -> Response:
            self.calls.append(request)
            raise RuntimeError("Table nightline-dev-main key PK=SESSION#abc failed")

        def create_session(request: Request) -> Response:
            issued = self.identity.create_session(request.body or {})
            return Response(201, issued.public(), cookies=[self.pipeline.session_cookie(issued)])

        self.pipeline = Pipeline(
            [
                Route("GET /boards", ok, query_fields=frozenset({"limit"})),
                Route("GET /feed", ok, auth=AuthMode.OPTIONAL),
                Route("GET /sessions/current", ok, auth=AuthMode.REQUIRED),
                Route("POST /sessions", create_session, body_fields=frozenset({"handle", "accountType"}),
                      required_fields=frozenset({"handle"}), check_origin=True),
                Route("POST /posts", ok, auth=AuthMode.REQUIRED, body_fields=POST_FIELDS,
                      required_fields=frozenset({"content"}), rate_operation=RateOperation.CREATE),
                Route("POST /sessions/logout", ok, auth=AuthMode.REQUIRED),
                Route("GET /reports", ok, enabled=lambda: self.feature_on),
                Route("GET /boom", boom),
            ],
            frontend_origin=ORIGIN, identity=self.identity, rate_limiter=self.limiter, logger=logger,
        )

    def credential(self, handle: str = "NightOwl") -> str:
        return self.identity.create_session({"handle": handle}).credential

    def call(self, route_key: str, *, body: str | None = None, headers: dict[str, str] | None = None,
             cookies: list[str] | None = None, query: dict[str, str] | None = None,
             base64_body: bool = False) -> dict:
        method, path = route_key.split(" ", 1)
        event: dict = {
            "version": "2.0",
            "routeKey": route_key,
            "rawPath": path,
            "headers": headers or {},
            "requestContext": {"requestId": REQUEST_ID, "http": {"method": method, "path": path}},
        }
        if body is not None:
            event["body"] = base64.b64encode(body.encode("utf-8")).decode() if base64_body else body
            event["isBase64Encoded"] = base64_body
        if cookies is not None:
            event["cookies"] = cookies
        if query is not None:
            event["queryStringParameters"] = query
        return self.pipeline.handle(event)

    def post(self, body: str, *, credential: str | None, origin: str | None = ORIGIN,
             content_type: str | None = "application/json", base64_body: bool = False) -> dict:
        headers = {}
        if origin is not None:
            headers["origin"] = origin
        if content_type is not None:
            headers["content-type"] = content_type
        cookies = [f"{SESSION_COOKIE_NAME}={credential}"] if credential else None
        return self.call("POST /posts", body=body, headers=headers, cookies=cookies,
                         base64_body=base64_body)


def error_code(response: dict) -> str:
    return json.loads(response["body"])["error"]["code"]


def assert_common_headers(response: dict) -> None:
    headers = response["headers"]
    assert headers["Cache-Control"] == "no-store"
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["X-Request-Id"] == REQUEST_ID


# --------------------------------------------------------------------------- headers, routes


def test_success_and_error_responses_carry_security_headers_and_request_id():
    h = Harness()
    ok = h.call("GET /boards")
    missing = h.call("GET /nope")
    assert ok["statusCode"] == 200 and missing["statusCode"] == 404
    for response in (ok, missing):
        assert_common_headers(response)
    assert json.loads(missing["body"])["error"]["requestId"] == REQUEST_ID


def test_unknown_route_method_mismatch_and_disabled_feature_are_404_without_handler_call():
    h = Harness(feature_on=False)
    assert error_code(h.call("DELETE /boards")) == "NOT_FOUND"
    mismatched = h.pipeline.handle({"routeKey": "GET /boards",
                                    "requestContext": {"http": {"method": "POST"}}})
    assert mismatched["statusCode"] == 404
    assert h.call("GET /reports")["statusCode"] == 404
    assert h.calls == []


# --------------------------------------------------------------------------- body size


def _post_body(content: str, **extra: str) -> str:
    # Browsers send JSON.stringify output: non-ASCII characters are raw UTF-8.
    return json.dumps({"boardId": "TECH_TALK", "title": "Hello there", "content": content, **extra},
                      ensure_ascii=False)


@pytest.mark.parametrize("char", ["€", "😀", "界"])
def test_max_length_multibyte_post_body_is_accepted_under_32_kib(char: str):
    h = Harness()
    content = char * CONTENT_MAX
    body = _post_body(content)
    assert len(content) == 5_000 and len(body.encode("utf-8")) <= MAX_BODY_BYTES
    cred = h.credential()
    for base64_body in (False, True):
        response = h.post(body, credential=cred, base64_body=base64_body)
        assert response["statusCode"] == 201, response
        assert json.loads(response["body"])["body"]["content"] == content


def test_body_of_exactly_32_kib_is_accepted_and_one_byte_more_is_413():
    h = Harness()
    base = _post_body("")
    pad = MAX_BODY_BYTES - len(base.encode("utf-8"))
    exact = _post_body("é" * (pad // 2) + "x" * (pad % 2))
    assert len(exact.encode("utf-8")) == MAX_BODY_BYTES
    cred = h.credential()
    assert h.post(exact, credential=cred)["statusCode"] == 201
    over = _post_body("é" * (pad // 2) + "x" * (pad % 2 + 1))
    response = h.post(over, credential=cred)
    assert response["statusCode"] == 413 and error_code(response) == "PAYLOAD_TOO_LARGE"
    assert_common_headers(response)


def test_oversized_body_is_413_before_parsing_content_type_origin_or_session():
    h = Harness()
    oversized = "{" + "x" * MAX_BODY_BYTES  # not valid JSON: parsing would give 400
    for base64_body in (False, True):
        response = h.post(oversized, credential=None, origin=None, content_type=None,
                          base64_body=base64_body)
        assert response["statusCode"] == 413
        assert error_code(response) == "PAYLOAD_TOO_LARGE"
    # Oversized multibyte content: 5,000+ chars is irrelevant, bytes decide.
    multibyte = _post_body("😀" * 9_000)
    assert h.post(multibyte, credential=h.credential())["statusCode"] == 413
    assert h.calls == []


# --------------------------------------------------------------------------- content type, schema


@pytest.mark.parametrize("content_type", [None, "text/plain", "application/json; charset=latin-1",
                                          "application/jsonp"])
def test_body_requires_json_content_type(content_type):
    h = Harness()
    response = h.post(_post_body("hi"), credential=h.credential(), content_type=content_type)
    assert response["statusCode"] == 400 and error_code(response) == "VALIDATION_ERROR"
    assert h.calls == []


def test_json_content_type_with_utf8_charset_is_accepted():
    h = Harness()
    response = h.post(_post_body("hi"), credential=h.credential(),
                      content_type="Application/JSON; charset=UTF-8")
    assert response["statusCode"] == 201


@pytest.mark.parametrize("body", ["[1, 2]", '"text"', "null", "{bad json", '{"content": NaN}',
                                  '{"content": "a", "content": "b"}'])
def test_non_object_malformed_or_duplicate_key_bodies_are_400(body):
    h = Harness()
    response = h.post(body, credential=h.credential())
    assert response["statusCode"] == 400 and error_code(response) == "VALIDATION_ERROR"
    assert h.calls == []


def test_unknown_body_fields_and_query_parameters_are_rejected():
    h = Harness()
    cred = h.credential()
    response = h.post(_post_body("hi", role="moderator"), credential=cred)
    assert response["statusCode"] == 400
    assert json.loads(response["body"])["error"]["fields"] == {"role": "Unknown field."}
    odd = h.post(json.dumps({"content": "hi", "<script>": 1}), credential=cred)
    assert json.loads(odd["body"])["error"]["fields"] == {"body": "Contains unknown fields."}
    assert h.call("GET /boards", query={"limit": "5"})["statusCode"] == 200
    assert h.call("GET /boards", query={"scan": "1"})["statusCode"] == 400
    missing = h.post(json.dumps({"title": "x"}), credential=cred)
    assert json.loads(missing["body"])["error"]["fields"] == {"content": "Required."}


def test_body_on_route_without_body_is_400():
    h = Harness()
    response = h.call("GET /boards", body="{}", headers={"content-type": "application/json"})
    assert response["statusCode"] == 400


# --------------------------------------------------------------------------- origin


@pytest.mark.parametrize("origin", [None, "https://evil.example", ORIGIN + ".evil.example",
                                    ORIGIN + "/", "http://nightline.example.com", "null"])
def test_state_changing_cookie_request_without_exact_origin_is_403(origin):
    h = Harness()
    response = h.post(_post_body("hi"), credential=h.credential(), origin=origin)
    assert response["statusCode"] == 403 and error_code(response) == "FORBIDDEN"
    assert h.calls == []


def test_session_creation_checks_origin_and_sets_host_cookie():
    h = Harness()
    body = json.dumps({"handle": "NightOwl"})
    denied = h.call("POST /sessions", body=body, headers={"content-type": "application/json"})
    assert denied["statusCode"] == 403
    created = h.call("POST /sessions", body=body,
                     headers={"content-type": "application/json", "origin": ORIGIN})
    assert created["statusCode"] == 201
    (cookie,) = created["cookies"]
    assert cookie.startswith(f"{SESSION_COOKIE_NAME}=")
    for attribute in ("Secure", "HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=43200"):
        assert attribute in cookie.split("; ")
    assert "Domain" not in cookie
    credential = cookie.split(";", 1)[0].split("=", 1)[1]
    assert credential not in created["body"]


def test_reads_with_cookie_do_not_require_origin():
    h = Harness()
    response = h.call("GET /sessions/current", cookies=[f"{SESSION_COOKIE_NAME}={h.credential()}"])
    assert response["statusCode"] == 200


# --------------------------------------------------------------------------- session resolution


def test_required_auth_resolves_server_identity_and_rejects_missing_or_invalid_cookie():
    h = Harness()
    cred = h.credential("NightOwl")
    ok = h.call("GET /sessions/current", cookies=["theme=dark", f"{SESSION_COOKIE_NAME}={cred}"])
    assert json.loads(ok["body"])["handle"] == "NightOwl"
    assert h.calls[-1].credential == cred and cred not in repr(h.calls[-1])
    via_header = h.call("GET /sessions/current",
                        headers={"cookie": f"a=b; {SESSION_COOKIE_NAME}={cred}"})
    assert via_header["statusCode"] == 200
    assert h.call("GET /sessions/current")["statusCode"] == 401
    bad = h.call("GET /sessions/current", cookies=[f"{SESSION_COOKIE_NAME}=forged"])
    assert bad["statusCode"] == 401 and error_code(bad) == "UNAUTHENTICATED"
    other = h.credential("OtherOwl")
    dup = h.call("GET /sessions/current",
                 cookies=[f"{SESSION_COOKIE_NAME}={cred}", f"{SESSION_COOKIE_NAME}={other}"])
    assert dup["statusCode"] == 401


def test_optional_auth_treats_invalid_cookie_as_anonymous():
    h = Harness()
    response = h.call("GET /feed", cookies=[f"{SESSION_COOKIE_NAME}=forged"])
    assert response["statusCode"] == 200 and json.loads(response["body"])["handle"] is None
    good = h.call("GET /feed", cookies=[f"{SESSION_COOKIE_NAME}={h.credential()}"])
    assert json.loads(good["body"])["handle"] == "NightOwl"


def test_schema_errors_precede_origin_and_session_errors():
    h = Harness()
    response = h.post(_post_body("hi", role="x"), credential=None, origin=None)
    assert response["statusCode"] == 400
    no_session = h.post(_post_body("hi"), credential=None)
    assert no_session["statusCode"] == 401


# --------------------------------------------------------------------------- rate limiting


def test_rate_limit_applies_after_session_and_before_service():
    h = Harness()
    cred = h.credential()
    for _ in range(10):
        assert h.post(_post_body("hi"), credential=cred)["statusCode"] == 201
    limited = h.post(_post_body("hi"), credential=cred)
    assert limited["statusCode"] == 429 and error_code(limited) == "RATE_LIMITED"
    assert limited["headers"]["Retry-After"] == "30"
    assert_common_headers(limited)
    assert len(h.calls) == 10
    # Another session has its own allowance.
    assert h.post(_post_body("hi"), credential=h.credential("OtherOwl"))["statusCode"] == 201


# --------------------------------------------------------------------------- errors and logs


def test_unexpected_exception_maps_to_generic_safe_error():
    h = Harness()
    response = h.call("GET /boom")
    assert response["statusCode"] == 503
    assert error_code(response) == "DEPENDENCY_UNAVAILABLE"
    assert "nightline-dev-main" not in response["body"] and "PK=" not in response["body"]
    assert_common_headers(response)
    assert "nightline-dev-main" not in h.log.getvalue()


def test_completion_log_has_no_body_cookie_or_credential():
    h = Harness()
    cred = h.credential()
    h.log.seek(0)
    h.log.truncate(0)
    h.post(_post_body("secret post words"), credential=cred)
    h.post(_post_body("hi", role="moderator"), credential=cred)
    lines = [json.loads(line) for line in h.log.getvalue().splitlines() if line.strip()]
    completed = [e for e in lines if e["event"] == "request.completed"]
    assert [e["statusCode"] for e in completed] == [201, 400]
    assert completed[0]["requestId"] == REQUEST_ID and completed[0]["route"] == "POST /posts"
    assert completed[0]["method"] == "POST" and completed[1]["errorCode"] == "VALIDATION_ERROR"
    text = h.log.getvalue()
    for leaked in ("secret post words", cred, SESSION_COOKIE_NAME, "moderator", ORIGIN):
        assert leaked not in text


# --------------------------------------------------------------------------- cookie helpers


def test_cookie_helpers_set_and_clear_with_required_attributes():
    cookie = session_cookie("abc.def", 3600)
    assert cookie == (f"{SESSION_COOKIE_NAME}=abc.def; Max-Age=3600; Path=/; Secure; HttpOnly; "
                      "SameSite=Lax")
    assert "SameSite=None" in session_cookie("abc.def", 60, cross_site=True)
    cleared = clear_session_cookie()
    assert cleared.startswith(f"{SESSION_COOKIE_NAME}=;") and "Max-Age=0" in cleared
    for attribute in ("Secure", "HttpOnly", "Path=/"):
        assert attribute in cleared.split("; ")
    for bad in ("a;b", "a\r\nSet-Cookie: x", ""):
        with pytest.raises(ValueError):
            session_cookie(bad, 60)
    with pytest.raises(ValueError):
        session_cookie("abc", 0)


def test_route_and_pipeline_configuration_is_validated():
    with pytest.raises(ValueError):
        Route("GET /x", lambda r: Response(), rate_operation=RateOperation.CREATE)
    with pytest.raises(ValueError):
        Route("GET /x", lambda r: Response(), body_fields=frozenset({"a"}))
    with pytest.raises(ValueError):
        Pipeline([], frontend_origin="*")
    with pytest.raises(ValueError):
        Pipeline([Route("GET /x", lambda r: Response(), auth=AuthMode.REQUIRED)],
                 frontend_origin=ORIGIN)
