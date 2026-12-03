"""Moderation handler group end to end (task 20.3; Requirements 6.7, 10.1, 10.2, 10.6, 17.3).

Requests go through the real Lambda ``handler(event, context)`` with API Gateway
HTTP API payload v2 events, against an ``InMemoryRepository`` and a
``FakeSecretProvider``. Nothing contacts AWS.
"""

from __future__ import annotations

import io
import json
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any

import pytest

from handlers import community_read, composition, maintenance, moderation, session
from handlers.composition import Dependencies
from repositories.memory import InMemoryRepository
from shared.clock import FixedClock
from shared.config import AppConfig, FeatureFlags, load_demo_config
from shared.logging import StructuredLogger
from shared.secrets import FakeSecretProvider

ORIGIN = "https://nightline.example.com"
PEPPER = "/nightline/dev/session-pepper"
CURSOR_KEY = "/nightline/dev/cursor-key"
DEMO_PARAM = "/nightline/dev/demo-credential"
DEMO_SECRET = "correct-horse-battery-staple-0001"
NOW = datetime(2026, 12, 2, 22, 15, 30, tzinfo=timezone.utc)
REASON = "Off-topic advertising in a technical thread."
REPORT = "POST /posts/{postId}/report"
QUEUE = "GET /moderation/reports"
REVIEW = "PATCH /moderation/reports/{reportId}"


def _deps(*, enabled: bool) -> Dependencies:
    demo = load_demo_config({
        "DEMO_AUTH_ENABLED": "true", "DEMO_NON_PRIVILEGED_ENABLED": "true",
        "DEMO_PRIVILEGED_ENABLED": "true", "DEMO_HANDLE_ALLOWLIST": "DemoMod",
        "DEMO_HANDLE_ROLE_MAP": json.dumps({"DemoMod": "moderator"}),
        "DEMO_CREDENTIAL_PARAMETER": DEMO_PARAM,
    })
    config = AppConfig(env="dev", frontend_origin=ORIGIN, table_name="nightline-dev-main",
                       session_hash_pepper_parameter=PEPPER, cursor_signing_key_parameter=CURSOR_KEY,
                       features=FeatureFlags(moderation_enabled=enabled), demo=demo)
    return Dependencies(config=config, repository=InMemoryRepository(),
                        secrets=FakeSecretProvider({PEPPER: "p" * 48, CURSOR_KEY: "c" * 48,
                                                    DEMO_PARAM: DEMO_SECRET}),
                        clock=FixedClock(NOW), logger=StructuredLogger(io.StringIO()))


def _install(d: Dependencies) -> Dependencies:
    composition.set_dependencies(d)
    assert maintenance.handler({"action": "seed"})["ok"] is True
    return d


@pytest.fixture
def deps():
    yield _install(_deps(enabled=True))
    composition.reset_dependencies()


@pytest.fixture
def disabled_deps():
    yield _install(_deps(enabled=False))
    composition.reset_dependencies()


def event(route_key: str, *, path: dict[str, str] | None = None, query: dict[str, str] | None = None,
          body: Any = None, cookie: str | None = None, origin: str | None = ORIGIN,
          idem: str | None = None) -> dict[str, Any]:
    headers: dict[str, str] = {}
    if origin is not None:
        headers["origin"] = origin
    if body is not None:
        headers["content-type"] = "application/json"
    if idem is not None:
        headers["idempotency-key"] = idem
    ev: dict[str, Any] = {"version": "2.0", "routeKey": route_key, "headers": headers,
                          "requestContext": {"requestId": "req-0123456789abcdef",
                                             "http": {"method": route_key.split(" ", 1)[0]}}}
    if path:
        ev["pathParameters"] = path
    if query:
        ev["queryStringParameters"] = query
    if body is not None:
        ev["body"] = json.dumps(body)
    if cookie:
        ev["cookies"] = [cookie]
    return ev


def call(module, ev) -> tuple[int, Any, dict[str, Any]]:
    res = module.handler(ev, None)
    body = json.loads(res["body"]) if res.get("body") else None
    assert res["headers"]["Cache-Control"] == "no-store"
    assert res["headers"]["X-Content-Type-Options"] == "nosniff"
    assert res["headers"]["X-Request-Id"] == "req-0123456789abcdef"
    return res["statusCode"], body, res


def login(body: dict[str, Any]) -> str:
    status, payload, res = call(session, event("POST /sessions", body=body))
    assert status == 201, payload
    return res["cookies"][0].split(";", 1)[0]


def guest(handle: str = "NightOwl_7") -> str:
    return login({"handle": handle, "accountType": "guest"})


def moderator() -> str:
    return login({"handle": "DemoMod", "accountType": "demo", "demoCredential": DEMO_SECRET})


def a_post_id() -> str:
    status, body, _ = call(community_read, event("GET /boards/{boardId}/posts",
                                                 path={"boardId": "TECH_TALK"}, query={"limit": "1"}))
    assert status == 200
    return body["posts"][0]["postId"]


def report(cookie: str, post_id: str, key: str, reason: str = REASON, **kw: Any):
    return call(moderation, event(REPORT, path={"postId": post_id}, body={"reason": reason},
                                  cookie=cookie, idem=key, **kw))


def assert_error_only(body: Any, code: str) -> None:
    assert set(body) == {"error"} and body["error"]["code"] == code
    assert "reports" not in json.dumps(body) and "reportId" not in json.dumps(body)


# --------------------------------------------------------------------------- tests


def test_report_create_202_and_dedupe(deps):
    cookie, post_id = guest(), a_post_id()
    status, first, _ = report(cookie, post_id, "report-key-000000001")
    assert status == 202
    assert set(first["report"]) == {"reportId", "postId", "reason", "status", "createdAt"}
    assert first["report"]["postId"] == post_id and first["report"]["status"] == "open"

    status, again, _ = report(cookie, post_id, "report-key-000000002", reason=REASON + " Again.")
    assert status == 202 and again["report"]["reportId"] == first["report"]["reportId"]

    status, queue, _ = call(moderation, event(QUEUE, cookie=moderator()))
    assert status == 200
    assert [r["reportId"] for r in queue["reports"]] == [first["report"]["reportId"]]
    assert "reporterId" not in json.dumps(queue)


@pytest.mark.parametrize("route_key,path,body,query", [
    (REPORT, {"postId": "00000000-0000-4000-8000-000000000000"}, {"reason": REASON}, None),
    (QUEUE, None, None, {"status": "open"}),
    (REVIEW, {"reportId": "00000000-0000-4000-8000-000000000000"},
     {"status": "reviewed", "version": 1}, None),
])
def test_disabled_returns_404_on_every_route(disabled_deps, route_key, path, body, query):
    cookie = guest()
    status, err, _ = call(moderation, event(route_key, path=path, body=body, query=query,
                                            cookie=cookie, idem="report-key-000000001"))
    assert status == 404 and err["error"]["code"] == "NOT_FOUND"
    # The gate runs before Origin, session and rate checks.
    status, err, _ = call(moderation, event(route_key, path=path, body=body, query=query,
                                            origin="https://evil.example.com"))
    assert status == 404


def test_guest_gets_403_with_no_data_on_queue_and_review(deps):
    cookie, post_id = guest(), a_post_id()
    status, created, _ = report(cookie, post_id, "report-key-000000001")
    assert status == 202
    rid = created["report"]["reportId"]

    status, err, _ = call(moderation, event(QUEUE, cookie=cookie))
    assert status == 403
    assert_error_only(err, "FORBIDDEN")

    status, err, _ = call(moderation, event(REVIEW, path={"reportId": rid},
                                            body={"status": "reviewed", "version": 1}, cookie=cookie))
    assert status == 403
    assert_error_only(err, "FORBIDDEN")
    assert deps.repository.get_report(rid).status.value == "open"

    status, err, _ = call(moderation, event(QUEUE))
    assert status == 401 and err["error"]["code"] == "UNAUTHENTICATED"


def test_moderator_lists_and_reviews_then_stale_version_conflicts(deps):
    post_id = a_post_id()
    status, created, _ = report(guest(), post_id, "report-key-000000001")
    assert status == 202
    rid = created["report"]["reportId"]
    mod = moderator()

    status, queue, _ = call(moderation, event(QUEUE, cookie=mod, query={"status": "open", "limit": "10"}))
    assert status == 200 and queue["page"] == {"hasMore": False, "nextCursor": None}
    item = queue["reports"][0]
    assert item["reportId"] == rid and item["post"]["postId"] == post_id
    assert item["reason"] == REASON and item["status"] == "open"
    version = item["version"]

    status, reviewed, _ = call(moderation, event(REVIEW, path={"reportId": rid},
                                                 body={"status": "reviewed", "version": version},
                                                 cookie=mod))
    assert status == 200 and reviewed["report"]["status"] == "reviewed"
    assert reviewed["report"]["version"] == version + 1

    status, err, _ = call(moderation, event(REVIEW, path={"reportId": rid},
                                            body={"status": "reviewed", "version": version},
                                            cookie=mod))
    assert status == 409 and err["error"]["code"] == "REPORT_VERSION_CONFLICT"

    status, queue, _ = call(moderation, event(QUEUE, cookie=mod, query={"status": "reviewed"}))
    assert status == 200 and [r["reportId"] for r in queue["reports"]] == [rid]
    status, queue, _ = call(moderation, event(QUEUE, cookie=mod))
    assert status == 200 and queue["reports"] == []


def test_moderator_role_is_rechecked_on_every_request(deps):
    mod = moderator()
    assert call(moderation, event(QUEUE, cookie=mod))[0] == 200
    repo = deps.repository
    user_id = next(uid for uid, u in repo._users.items() if u.role == "moderator")
    # A stored role that no longer matches the server grant ends access (fail closed).
    repo._users[user_id] = replace(repo._users[user_id], role="member")
    status, err, _ = call(moderation, event(QUEUE, cookie=mod))
    assert status == 401
    assert_error_only(err, "UNAUTHENTICATED")
    # A disabled moderator account is refused on the very next request.
    repo._users[user_id] = replace(repo._users[user_id], role="moderator", status="disabled")
    status, err, _ = call(moderation, event(QUEUE, cookie=mod))
    assert status == 403
    assert_error_only(err, "FORBIDDEN")


def test_wrong_origin_is_403_on_state_changing_routes(deps):
    cookie, post_id = guest(), a_post_id()
    status, err, _ = report(cookie, post_id, "report-key-000000001", origin="https://evil.example.com")
    assert status == 403 and err["error"]["code"] == "FORBIDDEN"
    status, err, _ = report(cookie, post_id, "report-key-000000001", origin=None)
    assert status == 403
    mod = moderator()
    status, err, _ = call(moderation, event(REVIEW, path={"reportId": "00000000-0000-4000-8000-000000000000"},
                                            body={"status": "reviewed", "version": 1},
                                            cookie=mod, origin="https://evil.example.com"))
    assert status == 403 and err["error"]["code"] == "FORBIDDEN"
    assert call(moderation, event(QUEUE, cookie=mod))[1]["reports"] == []  # nothing was written


def test_report_requires_idempotency_key_and_rejects_unknown_fields(deps):
    cookie, post_id = guest(), a_post_id()
    status, err, _ = call(moderation, event(REPORT, path={"postId": post_id},
                                            body={"reason": REASON}, cookie=cookie))
    assert status == 400 and "Idempotency-Key" in err["error"]["fields"]
    status, err, _ = call(moderation, event(REPORT, path={"postId": post_id},
                                            body={"reason": REASON, "status": "reviewed"},
                                            cookie=cookie, idem="report-key-000000001"))
    assert status == 400 and err["error"]["code"] == "VALIDATION_ERROR"


def test_eleventh_report_in_a_minute_is_429(deps):
    cookie, post_id = guest(), a_post_id()
    for _ in range(10):  # replays count toward the window
        assert report(cookie, post_id, "report-key-000000001")[0] == 202
    status, err, res = report(cookie, post_id, "report-key-000000001")
    assert status == 429 and err["error"]["code"] == "RATE_LIMITED"
    assert "Retry-After" in res["headers"]
