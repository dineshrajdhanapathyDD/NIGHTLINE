"""Handler entry points end to end (task 8.2; Requirements 2.12, 2.13, 4.1, 5.1-5.10, 6.1).

Every request goes through the real Lambda ``handler(event, context)`` with an
API Gateway HTTP API payload v2 event. Dependencies are overridden with an
``InMemoryRepository`` and a ``FakeSecretProvider``; nothing contacts AWS.
"""

from __future__ import annotations

import io
import json
from datetime import datetime, timezone
from typing import Any

import pytest

from handlers import community_read, community_write, composition, maintenance, session
from handlers.composition import Dependencies, keyring_from_secret
from repositories.memory import InMemoryRepository
from services.identity import SESSION_COOKIE_NAME
from shared.clock import FixedClock
from shared.config import AppConfig
from shared.logging import StructuredLogger
from shared.secrets import FakeSecretProvider, SecretValue

ORIGIN = "https://nightline.example.com"
PEPPER = "/nightline/dev/session-pepper"
CURSOR_KEY = "/nightline/dev/cursor-key"
NOW = datetime(2026, 12, 2, 22, 15, 30, tzinfo=timezone.utc)
KEY_1 = "7f3d2a70-0f9a-4f37-a7ef-c82c221c6d2b"
KEY_2 = "0b1e6c55-2f1d-4c1e-9d55-3a6f0f1b2c3d"


@pytest.fixture
def deps():
    config = AppConfig(env="dev", frontend_origin=ORIGIN, table_name="nightline-dev-main",
                       session_hash_pepper_parameter=PEPPER, cursor_signing_key_parameter=CURSOR_KEY)
    d = Dependencies(config=config, repository=InMemoryRepository(),
                     secrets=FakeSecretProvider({PEPPER: "p" * 48, CURSOR_KEY: "c" * 48}),
                     clock=FixedClock(NOW), logger=StructuredLogger(io.StringIO()), version="0.1.0")
    composition.set_dependencies(d)
    assert maintenance.handler({"action": "seed"})["ok"] is True
    yield d
    composition.reset_dependencies()


def event(route_key: str, *, path: dict[str, str] | None = None, query: dict[str, str] | None = None,
          body: Any = None, cookie: str | None = None, origin: str | None = ORIGIN,
          idem: str | None = None) -> dict[str, Any]:
    method = route_key.split(" ", 1)[0]
    headers = {}
    if origin is not None:
        headers["origin"] = origin
    if body is not None:
        headers["content-type"] = "application/json"
    if idem is not None:
        headers["idempotency-key"] = idem
    ev: dict[str, Any] = {"version": "2.0", "routeKey": route_key, "headers": headers,
                          "requestContext": {"requestId": "req-0123456789abcdef",
                                             "http": {"method": method}}}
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
    assert res["headers"]["X-Request-Id"] == "req-0123456789abcdef"
    assert res["headers"]["Cache-Control"] == "no-store"
    return res["statusCode"], body, res


def guest(handle: str = "NightOwl_7") -> str:
    status, body, res = call(session, event("POST /sessions",
                                            body={"handle": handle, "accountType": "guest"}))
    assert status == 201, body
    assert body == {"session": {"handle": handle, "role": "guest", "expiresAt": body["session"]["expiresAt"]}}
    set_cookie = res["cookies"][0]
    assert set_cookie.startswith(f"{SESSION_COOKIE_NAME}=")
    assert "HttpOnly" in set_cookie and "Secure" in set_cookie and "Max-Age=43200" in set_cookie
    return set_cookie.split(";", 1)[0]


# --------------------------------------------------------------------------- end to end


def test_community_flow_end_to_end(deps):
    cookie = guest()

    status, body, _ = call(community_read, event("GET /boards"))
    assert status == 200
    assert [b["boardId"] for b in body["boards"]] == [
        "TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"]
    assert set(body["boards"][0]) == {"boardId", "name", "description", "threadCount",
                                      "messageCount", "latestActivityAt"}

    status, body, _ = call(community_read, event("GET /boards/{boardId}", path={"boardId": "TECH_TALK"}))
    assert status == 200 and body["board"]["boardId"] == "TECH_TALK"
    threads_before = body["board"]["threadCount"]

    status, body, _ = call(community_read, event("GET /boards/{boardId}/posts",
                                                 path={"boardId": "TECH_TALK"}, query={"limit": "1"}))
    assert status == 200 and len(body["posts"]) == 1 and body["page"]["hasMore"] is True
    status, page2, _ = call(community_read, event("GET /boards/{boardId}/posts", path={"boardId": "TECH_TALK"},
                                                  query={"limit": "1", "cursor": body["page"]["nextCursor"]}))
    assert status == 200
    assert not {p["postId"] for p in body["posts"]} & {p["postId"] for p in page2["posts"]}

    root_body = {"boardId": "TECH_TALK", "title": "Preserving a terminal workflow",
                 "content": "Which zephyrine keyboard habits still hold up well?"}
    status, created, _ = call(community_write, event("POST /posts", body=root_body, cookie=cookie, idem=KEY_1))
    assert status == 201
    post = created["post"]
    assert post["threadId"] == post["postId"] and post["title"] == root_body["title"]
    assert post["handle"] == "NightOwl_7" and post["status"] == "active"
    assert set(post) == {"postId", "boardId", "threadId", "handle", "title", "content",
                         "createdAt", "updatedAt", "status"}

    status, replayed, _ = call(community_write, event("POST /posts", body=root_body, cookie=cookie, idem=KEY_1))
    assert status == 201 and replayed == created

    status, conflict, _ = call(community_write, event("POST /posts", body={**root_body, "content": "other"},
                                                      cookie=cookie, idem=KEY_1))
    assert status == 409 and conflict["error"]["code"] == "IDEMPOTENCY_CONFLICT"

    root_id = post["postId"]
    status, reply, _ = call(community_write, event("POST /posts/{postId}/replies", path={"postId": root_id},
                                                   body={"content": "Modal editing, zephyrine style."},
                                                   cookie=cookie, idem=KEY_2))
    assert status == 201
    reply_post = reply["post"]
    assert reply_post["threadId"] == root_id and reply_post["boardId"] == "TECH_TALK"
    assert reply_post["title"] is None

    status, thread, _ = call(community_read, event("GET /posts/{postId}", path={"postId": root_id}))
    assert status == 200
    assert thread["post"] == post
    assert [r["postId"] for r in thread["replies"]] == [reply_post["postId"]]
    assert thread["page"] == {"hasMore": False, "nextCursor": None}

    status, board, _ = call(community_read, event("GET /boards/{boardId}", path={"boardId": "TECH_TALK"}))
    assert board["board"]["threadCount"] == threads_before + 1  # the replay did not add a post

    status, found, _ = call(community_read, event("GET /search", query={"q": "zephyrine"}))
    assert status == 200
    ids = {r["postId"] for r in found["results"]}
    assert ids == {root_id, reply_post["postId"]}
    reply_result = next(r for r in found["results"] if r["postId"] == reply_post["postId"])
    assert reply_result["title"] is None and reply_result["threadId"] == root_id
    assert reply_result["excerpt"].startswith('Reply in "Preserving a terminal workflow": ')
    assert set(found["search"]) == {"partial", "truncated", "reason"}

    # A reply ID on a root-only read: 400 naming the threadId, nothing written.
    status, err, _ = call(community_read, event("GET /posts/{postId}", path={"postId": reply_post["postId"]}))
    assert status == 400 and err["error"]["code"] == "ROOT_POST_REQUIRED"
    assert root_id in err["error"]["fields"]["postId"]

    status, err, _ = call(community_write, event("POST /posts/{postId}/replies",
                                                 path={"postId": reply_post["postId"]},
                                                 body={"content": "nested?"}, cookie=cookie,
                                                 idem="reply-to-reply-key-0001"))
    assert status == 400 and err["error"]["code"] == "ROOT_POST_REQUIRED"


def test_create_requires_session_and_origin(deps):
    body = {"boardId": "TECH_TALK", "title": "Hello there", "content": "Hi"}
    status, err, _ = call(community_write, event("POST /posts", body=body, idem=KEY_1))
    assert status == 401 and err["error"]["code"] == "UNAUTHENTICATED"

    cookie = guest()
    status, err, _ = call(community_write, event("POST /posts", body=body, cookie=cookie, idem=KEY_1,
                                                 origin="https://evil.example.com"))
    assert status == 403 and err["error"]["code"] == "FORBIDDEN"

    status, err, _ = call(community_write, event("POST /posts", body=body, cookie=cookie))
    assert status == 400 and "Idempotency-Key" in err["error"]["fields"]

    status, err, _ = call(session, event("POST /sessions", body={"handle": "Other_1"},
                                         origin="https://evil.example.com"))
    assert status == 403


def test_create_rate_limit_counts_replays(deps):
    cookie = guest()
    body = {"boardId": "CLOUD_LAB", "title": "Rate test", "content": "x"}
    for _ in range(10):
        status, _, _ = call(community_write, event("POST /posts", body=body, cookie=cookie, idem=KEY_1))
        assert status == 201
    status, err, res = call(community_write, event("POST /posts", body=body, cookie=cookie, idem=KEY_1))
    assert status == 429 and "Retry-After" in res["headers"]


# --------------------------------------------------------------------------- session


def test_session_current_and_logout(deps):
    cookie = guest()
    status, body, _ = call(session, event("GET /sessions/current", cookie=cookie, origin=None))
    assert status == 200 and body["session"]["handle"] == "NightOwl_7"
    assert "userId" not in json.dumps(body)

    status, body, res = call(session, event("DELETE /sessions/current", cookie=cookie))
    assert status == 204 and body is None
    assert "Max-Age=0" in res["cookies"][0]

    status, _, _ = call(session, event("GET /sessions/current", cookie=cookie, origin=None))
    assert status == 401
    # Logging out an already invalid session still clears the cookie.
    status, _, res = call(session, event("DELETE /sessions/current", cookie=cookie))
    assert status == 204 and "Max-Age=0" in res["cookies"][0]
    status, _, res = call(session, event("DELETE /sessions/current"))
    assert status == 204 and "Max-Age=0" in res["cookies"][0]
    status, _, _ = call(session, event("DELETE /sessions/current", cookie=cookie, origin="https://x.example"))
    assert status == 403
    # The handle is released by logout and can be claimed again.
    guest()


def test_session_ignores_client_role_and_rejects_bad_handle(deps):
    status, body, _ = call(session, event("POST /sessions", body={
        "handle": "Sneaky_1", "accountType": "guest", "role": "moderator", "userId": "u", "claims": {}}))
    assert status == 201 and body["session"]["role"] == "guest"
    status, body, _ = call(session, event("POST /sessions", body={"handle": "x"}))
    assert status == 400 and body["error"]["code"] == "HANDLE_UNAVAILABLE"
    status, body, _ = call(session, event("POST /sessions", body={"handle": "sneaky_1"}))
    assert status == 409


def test_status_is_session_aware(deps):
    status, body, _ = call(community_read, event("GET /system/status"))
    assert status == 200 and body["sessionHandle"] is None and body["bbsName"] == "NIGHTLINE"
    assert body["backend"] == {"status": "online"} and body["counts"]["boards"] == 5
    cookie = guest()
    _, body, _ = call(community_read, event("GET /system/status", cookie=cookie))
    assert body["sessionHandle"] == "NightOwl_7"
    _, body, _ = call(community_read, event("GET /system/status", cookie=f"{SESSION_COOKIE_NAME}=bogus"))
    assert body["sessionHandle"] is None


def test_read_validation_and_unknown_routes(deps):
    status, body, _ = call(community_read, event("GET /boards/{boardId}", path={"boardId": "NOPE"}))
    assert status == 400
    status, body, _ = call(community_read, event("GET /posts/{postId}",
                                                 path={"postId": "00000000-0000-4000-8000-000000000000"}))
    assert status == 404
    status, body, _ = call(community_read, event("GET /search", query={"q": "x"}))
    assert status == 400
    status, body, _ = call(community_read, event("GET /boards/{boardId}/posts", path={"boardId": "TECH_TALK"},
                                                 query={"cursor": "garbage"}))
    assert status == 400 and body["error"]["code"] == "INVALID_CURSOR"
    status, _, _ = call(community_read, event("GET /search", query={"q": "terminal", "evil": "1"}))
    assert status == 400
    # P1 moderation and cross-group routes are not registered.
    for module, route in ((community_read, "GET /moderation/reports"),
                          (community_write, "POST /posts/{postId}/report"),
                          (community_read, "POST /posts"),
                          (session, "GET /boards")):
        status, body, _ = call(module, event(route))
        assert status == 404


def test_cursor_secret_unavailable_is_503(deps):
    deps.secrets.remove(CURSOR_KEY)
    status, body, _ = call(community_read, event("GET /boards/{boardId}/posts", path={"boardId": "TECH_TALK"}))
    assert status == 503 and body["error"]["code"] == "DEPENDENCY_UNAVAILABLE"


def test_composition_failure_returns_safe_503(monkeypatch):
    composition.reset_dependencies()
    monkeypatch.setattr(composition, "_factory", lambda: (_ for _ in ()).throw(RuntimeError("TABLE x")))
    res = community_read.handler(event("GET /boards"), None)
    assert res["statusCode"] == 503 and "TABLE" not in res["body"]
    composition.reset_dependencies()


def test_keyring_from_secret_forms():
    plain = keyring_from_secret(SecretValue("s" * 32))
    assert plain.active_kid.startswith("k") and len(plain.keys) == 1
    rotated = keyring_from_secret(SecretValue(json.dumps({"activeKid": "b", "keys": {"a": "a" * 32,
                                                                                      "b": "b" * 32}})))
    assert rotated.active_kid == "b" and set(rotated.keys) == {"a", "b"}
    with pytest.raises(ValueError):
        keyring_from_secret(SecretValue("short"))


# --------------------------------------------------------------------------- maintenance


def test_maintenance_allowlist(deps):
    again = maintenance.handler({"action": "seed"})
    assert again["ok"] is True and again["result"]["posts_created"] == 0  # idempotent
    rec = maintenance.handler({"action": "reconcile"})
    assert rec["ok"] is True and "stop_reason" in rec["result"]
    for bad in ({"action": "drop"}, {"action": "seed", "extra": 1}, {}, None, "seed",
                {"action": ["seed"]}, event("GET /boards")):
        assert maintenance.handler(bad) == {"ok": False, "error": "UNSUPPORTED_ACTION"}
    for bad in ({"action": "verify-model", "modelId": "x"}, {"action": "VERIFY-MODEL"},
                {"action": "verify_model"}, {"action": "verify-model "}):
        assert maintenance.handler(bad) == {"ok": False, "error": "UNSUPPORTED_ACTION"}


VERIFY_MODEL_ID = "example.text-model-v1:0"  # test-only identifier, not a real model
VERIFY_REGION = "us-west-2"


class FakeBedrock:
    """Control-plane stand-in: records calls, returns an ACTIVE text model."""

    def __init__(self, region: str, *, error: Exception | None = None) -> None:
        self.meta = type("Meta", (), {"region_name": region})()
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self._error = error

    def get_foundation_model(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(("get_foundation_model", kwargs))
        if self._error is not None:
            raise self._error
        return {"modelDetails": {"modelId": kwargs["modelIdentifier"],
                                 "modelLifecycle": {"status": "ACTIVE"},
                                 "outputModalities": ["TEXT"], "inferenceTypesSupported": ["ON_DEMAND"]}}


def _verify_deps(deps, *, live: bool = True, region: str | None = VERIFY_REGION, error=None):
    from dataclasses import replace

    from shared.config import AiConfig

    created: list[FakeBedrock] = []

    def factory(client_region: str) -> FakeBedrock:
        client = FakeBedrock(client_region, error=error)
        created.append(client)
        return client

    ai = AiConfig(live_ai_enabled=live, bedrock_model_id=VERIFY_MODEL_ID)
    log = io.StringIO()
    d = replace(deps, config=replace(deps.config, ai=ai), region=region,
                bedrock_client_factory=factory, logger=StructuredLogger(log))
    composition.set_dependencies(d)
    return d, created, log


def test_maintenance_verify_model_writes_live_health(deps):
    from agents.strands_adapter import model_fingerprint, use_live_planner
    from shared.clock import format_timestamp

    d, created, log = _verify_deps(deps)
    out = maintenance.handler({"action": "verify-model"})
    assert out == {"ok": True, "action": "verify-model",
                   "result": {"status": "live", "reason": None, "checked_at": format_timestamp(NOW)}}
    assert len(created) == 1 and created[0].meta.region_name == VERIFY_REGION
    assert created[0].calls == [("get_foundation_model", {"modelIdentifier": VERIFY_MODEL_ID})]
    health = d.repository.get_ai_health()
    assert health.status == "live" and health.reason == model_fingerprint(VERIFY_MODEL_ID, VERIFY_REGION)
    # The record it writes is exactly what the Sysop's live decision accepts.
    assert use_live_planner(d.config.ai, d.repository, region=VERIFY_REGION, clock=d.clock)
    assert VERIFY_MODEL_ID not in json.dumps(out) and VERIFY_MODEL_ID not in log.getvalue()


def test_maintenance_verify_model_failure_records_fallback_with_safe_reason(deps):
    class AccessDenied(Exception):
        response = {"Error": {"Code": "AccessDeniedException", "Message": "arn:aws:iam::123456789012:x"}}

    d, _, log = _verify_deps(deps, error=AccessDenied("provider detail 123456789012"))
    out = maintenance.handler({"action": "verify-model"})
    assert out["ok"] is True and out["result"]["status"] == "fallback"
    assert out["result"]["reason"] == "ACCESS_DENIED"
    assert d.repository.get_ai_health().status == "fallback"
    assert "123456789012" not in json.dumps(out) + log.getvalue()


def test_maintenance_verify_model_disabled_or_no_region_makes_no_bedrock_call(deps):
    d, created, _ = _verify_deps(deps, live=False)
    out = maintenance.handler({"action": "verify-model"})
    assert out["result"]["status"] == "fallback" and out["result"]["reason"] == "LIVE_AI_DISABLED"
    assert all(not c.calls for c in created)
    d, created, _ = _verify_deps(deps, region=None)
    out = maintenance.handler({"action": "verify-model"})
    assert out["result"]["reason"] == "REGION_NOT_CONFIGURED" and created == []
    assert d.repository.get_ai_health().status == "fallback"


def test_bedrock_control_client_is_lazy_and_region_bound():
    source = open(maintenance.__file__, encoding="utf-8").read()
    assert "\nimport boto3" not in source and "\nfrom boto3" not in source
    client = maintenance.bedrock_control_client(VERIFY_REGION)  # no network at construction
    assert client.meta.region_name == VERIFY_REGION and client.meta.service_model.service_name == "bedrock"


def test_imports_do_not_compose_dependencies():
    composition.reset_dependencies()
    assert composition._deps is None
