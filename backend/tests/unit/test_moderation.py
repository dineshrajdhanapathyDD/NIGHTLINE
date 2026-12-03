"""P1 ModerationService and ModerationRepository (task 20.1).

Design 1.4, 4.2 (REPORT#, REPORT_DEDUPE#, sparse GSI3 ReportsByStatus), 4.4/4.5
AP21-AP23, 8.2 moderation endpoints. Requirements 10.3, 10.4, 10.5, 10.7, 10.8, 10.10.
Service tests run on the in-memory adapter; the DynamoDB adapter is checked
against botocore Stubber (no AWS calls).
"""

from __future__ import annotations

import copy
import itertools
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import boto3
import pytest
from boto3.dynamodb.types import TypeSerializer
from botocore.stub import Stubber

from repositories.dynamo import DynamoRepository, DynamoTable
from repositories.memory import InMemoryRepository
from repositories.ports import (
    ConditionFailedError,
    ConditionReason,
    HandleReservation,
    ModerationRepository,
    PagePosition,
    ReportRecord,
    ReportStatus,
    SessionRecord,
    UserRecord,
)
from services.identity import Identity
from services.moderation import ModerationService
from shared.clock import FixedClock
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError

KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})
KEY_A = "report-key-00000000000001"
KEY_B = "report-key-00000000000002"
KEY_C = "report-key-00000000000003"
REASON = "This post appears to contain targeted harassment."
EXPIRES = "2025-04-02T00:00:00.000Z"
CREATED_KEYS = {"reportId", "postId", "reason", "status", "createdAt"}
QUEUE_KEYS = {"reportId", "postId", "boardId", "handle", "reason", "status", "createdAt",
              "reviewedAt", "version", "post"}


def sid(n: int) -> str:
    return f"5eed0000-0000-4000-8000-{n:012d}"


ROOT_1, REPLY_2, ROOT_4 = sid(1), sid(2), sid(4)
UNKNOWN_POST = "00000000-0000-4000-8000-999999999999"


def identity(user: str = "user-1", handle: str = "NightOwl_7", role: str = "guest") -> Identity:
    return Identity(user_id=user, session_id=f"s-{user}", handle=handle, role=role,
                    expires_at=EXPIRES)


def add_user(repo: InMemoryRepository, user: str, handle: str, role: str,
             status: str = "active") -> Identity:
    now = "2025-04-01T00:00:00.000Z"
    repo.create_session(
        UserRecord(user, handle, role, status, now, now),
        HandleReservation(handle.lower(), "demo", f"s-{user}", EXPIRES),
        SessionRecord(f"s-{user}", user, "hash", now, EXPIRES, role), now=now)
    return identity(user, handle, role)


@pytest.fixture
def clock() -> FixedClock:
    return FixedClock(datetime(2025, 4, 1, 12, tzinfo=timezone.utc))


@pytest.fixture
def repo() -> InMemoryRepository:
    return InMemoryRepository.from_sample_data()


@pytest.fixture
def mod(repo: InMemoryRepository) -> Identity:
    return add_user(repo, "mod-1", "SysMod", "moderator")


def service(repo: Any, clock: FixedClock, *, enabled: bool = True) -> ModerationService:
    counter = itertools.count(1)
    return ModerationService(repo, KEYRING, enabled=enabled, clock=clock,
                             new_id=lambda: f"00000000-0000-4000-8000-{next(counter):012d}")


# ----------------------------------------------------------------------------- feature gate


def test_disabled_refuses_everything_with_not_found(repo: InMemoryRepository, mod: Identity,
                                                    clock: FixedClock) -> None:
    svc = service(repo, clock, enabled=False)
    repo.work.reset()
    calls = [lambda: svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A),
             lambda: svc.list_reports(mod),
             lambda: svc.review_report(mod, sid(900), {"status": "reviewed", "version": 1})]
    for call in calls:
        with pytest.raises(SafeError) as err:
            call()
        assert err.value.code is ErrorCode.NOT_FOUND and err.value.status == 404
    assert all(v == 0 for v in repo.work.snapshot().values())


# ----------------------------------------------------------------------------- AP21 create


def test_create_report_returns_202_shape_and_stores_open_report(repo: InMemoryRepository,
                                                               clock: FixedClock) -> None:
    before = repo.get_post(REPLY_2)
    result = service(repo, clock).create_report(identity(), REPLY_2.upper(),
                                                {"reason": f"  {REASON}  "}, KEY_A)
    report = result.body["report"]
    assert result.status == 202 and not result.existing and not result.replayed
    assert set(report) == CREATED_KEYS
    assert (report["postId"], report["reason"], report["status"]) == (REPLY_2, REASON, "open")
    assert report["createdAt"] == "2025-04-01T12:00:00.000Z"
    stored = repo.get_report(report["reportId"])
    assert stored is not None and stored.reporter_id == "user-1" and stored.version == 1
    assert stored.board_id.value == before.board_id.value and stored.handle == before.handle
    assert repo.get_post(REPLY_2) == before  # content and visibility unchanged (10.10)


def test_same_reporter_and_post_within_24h_returns_existing_open_report(
        repo: InMemoryRepository, mod: Identity, clock: FixedClock) -> None:
    svc = service(repo, clock)
    first = svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A)
    clock.advance(hours=23)
    again = svc.create_report(identity(), ROOT_1, {"reason": "Different wording, same post."}, KEY_B)
    assert again.existing and again.status == 202 and again.body == first.body
    # The second key now replays the existing report too.
    assert svc.create_report(identity(), ROOT_1, {"reason": "Different wording, same post."},
                             KEY_B).replayed
    # Another reporter is independent.
    other = svc.create_report(identity("user-2", "ByteMason"), ROOT_1, {"reason": REASON}, KEY_A)
    assert other.body["report"]["reportId"] != first.body["report"]["reportId"]
    queue = svc.list_reports(mod)["reports"]
    assert [r["reportId"] for r in queue].count(first.body["report"]["reportId"]) == 1
    assert len(queue) == 2


def test_dedupe_window_ends_after_24h_or_once_reviewed(repo: InMemoryRepository, mod: Identity,
                                                       clock: FixedClock) -> None:
    svc = service(repo, clock)
    first = svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A).body["report"]
    clock.advance(hours=24, milliseconds=1)
    later = svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_B)
    assert not later.existing and later.body["report"]["reportId"] != first["reportId"]
    svc.review_report(mod, later.body["report"]["reportId"], {"status": "reviewed", "version": 1})
    fresh = svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_C)
    assert not fresh.existing
    assert fresh.body["report"]["reportId"] not in {first["reportId"], later.body["report"]["reportId"]}


def test_idempotency_key_replays_or_conflicts(repo: InMemoryRepository, clock: FixedClock) -> None:
    svc = service(repo, clock)
    first = svc.create_report(identity(), ROOT_4, {"reason": REASON}, KEY_A)
    replay = svc.create_report(identity(), ROOT_4, {"reason": REASON}, KEY_A)
    assert replay.replayed and replay.status == 202 and replay.body == first.body
    with pytest.raises(SafeError) as err:
        svc.create_report(identity(), ROOT_4, {"reason": "A different reason entirely."}, KEY_A)
    assert err.value.code is ErrorCode.IDEMPOTENCY_CONFLICT and err.value.status == 409


@pytest.mark.parametrize("who, post, body, key, code, field", [
    (None, ROOT_1, {"reason": REASON}, KEY_A, ErrorCode.UNAUTHENTICATED, None),
    (identity(), ROOT_1, {"reason": "too short"}, KEY_A, ErrorCode.VALIDATION_ERROR, "reason"),
    (identity(), ROOT_1, {"reason": "x" * 501}, KEY_A, ErrorCode.VALIDATION_ERROR, "reason"),
    (identity(), ROOT_1, {"reason": REASON}, "short", ErrorCode.VALIDATION_ERROR, "Idempotency-Key"),
    (identity(), "not-an-id", {"reason": REASON}, KEY_A, ErrorCode.VALIDATION_ERROR, "postId"),
    (identity(), UNKNOWN_POST, {"reason": REASON}, KEY_A, ErrorCode.NOT_FOUND, "postId"),
])
def test_invalid_report_requests_write_nothing(repo: InMemoryRepository, clock: FixedClock,
                                               who: Any, post: str, body: Any, key: str,
                                               code: ErrorCode, field: str | None) -> None:
    with pytest.raises(SafeError) as err:
        service(repo, clock).create_report(who, post, body, key)
    assert err.value.code is code
    if field:
        assert field in err.value.fields
    assert repo.work.transact_write == 0 and repo.work.write == 0


def test_post_condition_failure_in_transaction_is_not_found(repo: InMemoryRepository,
                                                             clock: FixedClock) -> None:
    class PostVanishes:
        def __init__(self, inner: InMemoryRepository) -> None:
            self._inner = inner

        def __getattr__(self, name: str) -> Any:
            return getattr(self._inner, name)

        def create_report(self, *args: Any, **kwargs: Any) -> None:
            raise ConditionFailedError(ConditionReason.POST_NOT_ACTIVE)

    with pytest.raises(SafeError) as err:
        service(PostVanishes(repo), clock).create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A)
    assert err.value.code is ErrorCode.NOT_FOUND


# ----------------------------------------------------------------------------- authorization


def test_queue_and_review_require_an_active_moderator(repo: InMemoryRepository,
                                                      clock: FixedClock) -> None:
    svc = service(repo, clock)
    svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A)
    stale_role = add_user(repo, "u-demoted", "Demoted", "member")
    disabled = add_user(repo, "u-off", "OffDuty", "moderator", status="disabled")
    denied = [identity(role="guest"), identity(role="member"),
              # Session snapshot claims moderator but the stored user is not one.
              Identity(stale_role.user_id, stale_role.session_id, stale_role.handle,
                       "moderator", EXPIRES),
              disabled]
    for who in denied:
        for call in (lambda: svc.list_reports(who),
                     lambda: svc.review_report(who, sid(900), {"status": "reviewed", "version": 1})):
            with pytest.raises(SafeError) as err:
                call()
            assert err.value.code is ErrorCode.FORBIDDEN and err.value.status == 403
            assert err.value.fields is None
    with pytest.raises(SafeError) as err:
        svc.list_reports(None)
    assert err.value.code is ErrorCode.UNAUTHENTICATED


# ----------------------------------------------------------------------------- AP22 queue


def test_queue_is_ascending_paged_hydrated_and_excludes_internals(
        repo: InMemoryRepository, mod: Identity, clock: FixedClock) -> None:
    svc = service(repo, clock)
    ids = []
    for n, post in enumerate((ROOT_1, REPLY_2, ROOT_4)):
        if n == 2:
            clock.advance(seconds=1)
        ids.append(svc.create_report(identity(f"user-{n}", f"Reporter{n}"), post,
                                     {"reason": REASON}, KEY_A).body["report"]["reportId"])
    repo.work.reset()
    page1 = svc.list_reports(mod, limit=2)
    assert repo.work.query == 1 and repo.work.batch_get == 1 and repo.work.batch_get_keys == 2
    assert [r["reportId"] for r in page1["reports"]] == sorted(ids[:2])  # createdAt tie -> reportId
    assert page1["page"]["hasMore"] is True
    item = page1["reports"][0]
    assert set(item) == QUEUE_KEYS and item["status"] == "open" and item["version"] == 1
    assert item["reviewedAt"] is None
    post = repo.get_post(item["postId"])
    assert item["post"]["content"] == post.content and item["post"]["threadId"] == post.thread_id
    assert (item["boardId"], item["handle"]) == (post.board_id.value, post.handle)
    text = repr(page1)
    for leaked in ("user-0", "user-1", "reporterId", "reviewedBy", "s-user", "GSI3", "REPORT#"):
        assert leaked not in text
    page2 = svc.list_reports(mod, limit=2, cursor=page1["page"]["nextCursor"])
    assert [r["reportId"] for r in page2["reports"]] == [ids[2]]
    assert page2["page"] == {"hasMore": False, "nextCursor": None}
    # The cursor is scoped to the status.
    with pytest.raises(SafeError) as err:
        svc.list_reports(mod, status="reviewed", cursor=page1["page"]["nextCursor"])
    assert err.value.code is ErrorCode.INVALID_CURSOR


@pytest.mark.parametrize("params, field", [
    ({"status": "closed"}, "status"), ({"limit": 51}, "limit"), ({"limit": "0"}, "limit")])
def test_queue_rejects_invalid_parameters(repo: InMemoryRepository, mod: Identity,
                                          clock: FixedClock, params: dict[str, Any],
                                          field: str) -> None:
    with pytest.raises(SafeError) as err:
        service(repo, clock).list_reports(mod, **params)
    assert err.value.code is ErrorCode.VALIDATION_ERROR and field in err.value.fields


def test_empty_queue_makes_no_batch_get(repo: InMemoryRepository, mod: Identity,
                                        clock: FixedClock) -> None:
    repo.work.reset()
    body = service(repo, clock).list_reports(mod, limit="50")
    assert body == {"reports": [], "page": {"hasMore": False, "nextCursor": None}}
    assert repo.work.batch_get == 0


# ----------------------------------------------------------------------------- AP23 review


def test_review_transitions_open_report_at_current_version(repo: InMemoryRepository,
                                                           mod: Identity, clock: FixedClock) -> None:
    svc = service(repo, clock)
    rid = svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A).body["report"]["reportId"]
    post_before = repo.get_post(ROOT_1)
    clock.advance(minutes=5)
    body = svc.review_report(mod, rid, {"status": "reviewed", "version": 1})
    assert body == {"report": {"reportId": rid, "postId": ROOT_1, "status": "reviewed",
                               "reviewedAt": "2025-04-01T12:05:00.000Z", "version": 2}}
    stored = repo.get_report(rid)
    assert stored.reviewed_by == "mod-1" and stored.status is ReportStatus.REVIEWED
    assert svc.list_reports(mod)["reports"] == []
    reviewed = svc.list_reports(mod, status="reviewed")["reports"]
    assert [r["reportId"] for r in reviewed] == [rid] and reviewed[0]["version"] == 2
    assert repo.get_post(ROOT_1) == post_before


def test_stale_version_or_invalid_transition_is_409_and_preserves_report(
        repo: InMemoryRepository, mod: Identity, clock: FixedClock) -> None:
    svc = service(repo, clock)
    rid = svc.create_report(identity(), ROOT_1, {"reason": REASON}, KEY_A).body["report"]["reportId"]
    with pytest.raises(SafeError) as err:
        svc.review_report(mod, rid, {"status": "reviewed", "version": 2})
    assert err.value.code is ErrorCode.REPORT_VERSION_CONFLICT and err.value.status == 409
    assert repo.get_report(rid).status is ReportStatus.OPEN and repo.get_report(rid).version == 1
    svc.review_report(mod, rid, {"status": "reviewed", "version": 1})
    snapshot = repo.get_report(rid)
    for version in (1, 2):  # reviewed -> reviewed is not a valid transition
        with pytest.raises(SafeError) as err:
            svc.review_report(mod, rid, {"status": "reviewed", "version": version})
        assert err.value.code is ErrorCode.REPORT_VERSION_CONFLICT
    assert repo.get_report(rid) == snapshot


@pytest.mark.parametrize("report_id, body, code, field", [
    (sid(900), {"status": "reviewed", "version": 1}, ErrorCode.NOT_FOUND, "reportId"),
    ("bad", {"status": "reviewed", "version": 1}, ErrorCode.VALIDATION_ERROR, "reportId"),
    (sid(900), {"status": "open", "version": 1}, ErrorCode.VALIDATION_ERROR, "status"),
    (sid(900), {"status": "reviewed", "version": True}, ErrorCode.VALIDATION_ERROR, "version"),
    (sid(900), {"status": "reviewed", "version": 0}, ErrorCode.VALIDATION_ERROR, "version"),
    (sid(900), ["reviewed"], ErrorCode.VALIDATION_ERROR, "body"),
])
def test_invalid_review_requests(repo: InMemoryRepository, mod: Identity, clock: FixedClock,
                                 report_id: str, body: Any, code: ErrorCode, field: str) -> None:
    with pytest.raises(SafeError) as err:
        service(repo, clock).review_report(mod, report_id, body)
    assert err.value.code is code and field in err.value.fields


# ----------------------------------------------------------------------------- DynamoDB adapter

TABLE = "nightline-test-table"
NOW = "2025-04-01T12:00:00.000Z"
_ser = TypeSerializer()


def _av(item: dict[str, Any]) -> dict[str, Any]:
    return {k: _ser.serialize(v) for k, v in item.items() if v is not None}


def _report(**overrides: Any) -> ReportRecord:
    values = dict(report_id=sid(500), post_id=ROOT_1, board_id="TECH_TALK", handle="NightOwl_7",
                  reporter_id="user-1", reason=REASON, status="open", created_at=NOW)
    values.update(overrides)
    return ReportRecord(**values)


class Harness:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        missing = str(Path(__file__).with_name("no-such-aws-config"))
        for var in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ENDPOINT_URL",
                    "AWS_ENDPOINT_URL_DYNAMODB"):
            monkeypatch.delenv(var, raising=False)
        monkeypatch.setenv("AWS_CONFIG_FILE", missing)
        monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", missing)
        self.client = boto3.client("dynamodb", region_name="us-east-1",
                                   aws_access_key_id="testing", aws_secret_access_key="testing",
                                   aws_session_token="testing")
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.client.meta.events.register("before-parameter-build.dynamodb", self._record)
        self.stub = Stubber(self.client)
        self.repo = DynamoRepository(DynamoTable(self.client, TABLE))

    def _record(self, params: dict[str, Any], model: Any, **_: Any) -> None:
        self.calls.append((model.name, copy.deepcopy(params)))

    def fail(self, method: str, code: str, **fields: Any) -> None:
        self.stub.add_client_error(method, service_error_code=code, service_message="x",
                                   modeled_fields=fields or None)


@pytest.fixture
def h(monkeypatch: pytest.MonkeyPatch):
    harness = Harness(monkeypatch)
    with harness.stub:
        yield harness
        harness.stub.assert_no_pending_responses()
    assert "Scan" not in {name for name, _ in harness.calls}


def test_dynamo_repository_implements_moderation_port(h: Harness) -> None:
    assert isinstance(h.repo, ModerationRepository)
    assert isinstance(InMemoryRepository(), ModerationRepository)


def test_dynamo_create_report_is_one_four_item_transaction(h: Harness) -> None:
    from repositories.ports import IdempotencyScope, new_idempotency_record
    record = new_idempotency_record(IdempotencyScope("user-1", "create_report", KEY_A),
                                    request_hash="h", response_status=202,
                                    response_body={"report": {}}, created_at=NOW)
    h.stub.add_response("transact_write_items", {})
    h.repo.create_report(_report(), idempotency=record, now=NOW, replaces_report_id=sid(499))
    entries = [next(iter(e.items())) for e in h.calls[-1][1]["TransactItems"]]
    assert [kind for kind, _ in entries] == ["Put", "ConditionCheck", "Put", "Put"]
    idem, check, report, dedupe = (body for _, body in entries)
    assert idem["Item"]["PK"]["S"].startswith("IDEM#user-1#create_report#")
    assert check["Key"] == {"PK": {"S": f"POST#{ROOT_1}"}, "SK": {"S": "META"}}
    item = report["Item"]
    assert item["PK"] == {"S": f"REPORT#{sid(500)}"} and item["SK"] == {"S": "META"}
    assert item["GSI3PK"] == {"S": "REPORT_STATUS#open"}
    assert item["GSI3SK"] == {"S": f"{NOW}#{sid(500)}"}
    assert item["version"] == {"N": "1"} and "reviewedAt" not in item
    assert dedupe["Item"]["PK"] == {"S": f"REPORT_DEDUPE#user-1#{ROOT_1}"}
    assert dedupe["Item"]["expiresAt"] == {"S": "2025-04-02T12:00:00.000Z"}
    assert "#rid = :replaces" in dedupe["ConditionExpression"]
    assert dedupe["ExpressionAttributeValues"][":replaces"] == {"S": sid(499)}


@pytest.mark.parametrize("codes, reason", [
    (["None", "ConditionalCheckFailed", "None", "ConditionalCheckFailed"],
     ConditionReason.POST_NOT_ACTIVE),
    (["None", "None", "None", "ConditionalCheckFailed"], ConditionReason.REPORT_DUPLICATE),
    (["ConditionalCheckFailed", "None", "ConditionalCheckFailed", "None"],
     ConditionReason.IDEMPOTENCY_EXISTS),
])
def test_dynamo_create_maps_cancellation_reasons(h: Harness, codes: list[str],
                                                 reason: ConditionReason) -> None:
    from repositories.ports import IdempotencyScope, new_idempotency_record
    record = new_idempotency_record(IdempotencyScope("user-1", "create_report", KEY_A),
                                    request_hash="h", response_status=202,
                                    response_body={}, created_at=NOW)
    h.fail("transact_write_items", "TransactionCanceledException",
           CancellationReasons=[{"Code": c} for c in codes])
    with pytest.raises(ConditionFailedError) as err:
        h.repo.create_report(_report(), idempotency=record, now=NOW)
    assert err.value.reason is reason


def test_dynamo_list_reports_queries_gsi3_ascending(h: Harness) -> None:
    rows = [_av({"reportId": sid(n), "postId": ROOT_1, "boardId": "TECH_TALK",
                 "handle": "NightOwl_7", "reason": REASON, "status": "open", "createdAt": NOW,
                 "version": 1, "GSI3PK": "REPORT_STATUS#open", "GSI3SK": f"{NOW}#{sid(n)}"})
            for n in (1, 2, 3)]
    h.stub.add_response("query", {"Items": rows})
    page = h.repo.list_reports(ReportStatus.OPEN, limit=2,
                               after=PagePosition("2025-04-01T11:00:00.000Z", sid(0)))
    params = h.calls[-1][1]
    assert params["IndexName"] == "ReportsByStatus" and params["ScanIndexForward"] is True
    assert params["Limit"] == 3 and "ConsistentRead" not in params
    assert params["ExpressionAttributeNames"] == {"#pk": "GSI3PK", "#sk": "GSI3SK"}
    assert params["ExpressionAttributeValues"][":pk"] == {"S": "REPORT_STATUS#open"}
    assert params["KeyConditionExpression"] == "#pk = :pk AND #sk > :after"
    assert [r.report_id for r in page.reports] == [sid(1), sid(2)]
    assert page.next_position == PagePosition(NOW, sid(2))


def test_dynamo_review_is_version_conditioned_and_classifies_failures(h: Harness) -> None:
    stored = {"PK": f"REPORT#{sid(500)}", "SK": "META", "reportId": sid(500), "postId": ROOT_1,
              "boardId": "TECH_TALK", "handle": "NightOwl_7", "reporterId": "user-1",
              "reason": REASON, "createdAt": NOW, "GSI3SK": f"{NOW}#{sid(500)}"}
    h.stub.add_response("update_item", {"Attributes": _av(
        {**stored, "status": "reviewed", "reviewedAt": NOW, "reviewedBy": "mod-1",
         "version": 2, "GSI3PK": "REPORT_STATUS#reviewed"})})
    updated = h.repo.review_report(sid(500), expected_version=1, reviewed_by="mod-1",
                                   reviewed_at=NOW)
    params = h.calls[-1][1]
    assert params["ConditionExpression"] == (
        "attribute_exists(#pk) AND #status = :open AND #version = :expected")
    assert params["ExpressionAttributeValues"][":expected"] == {"N": "1"}
    assert params["ExpressionAttributeValues"][":pk"] == {"S": "REPORT_STATUS#reviewed"}
    assert updated.status is ReportStatus.REVIEWED and updated.version == 2
    # Stale version on an existing report -> state conflict.
    h.fail("update_item", "ConditionalCheckFailedException")
    h.stub.add_response("get_item", {"Item": _av({**stored, "status": "open", "version": 3})})
    with pytest.raises(ConditionFailedError) as err:
        h.repo.review_report(sid(500), expected_version=1, reviewed_by="mod-1", reviewed_at=NOW)
    assert err.value.reason is ConditionReason.REPORT_STATE_CONFLICT
    # Missing report -> not found.
    h.fail("update_item", "ConditionalCheckFailedException")
    h.stub.add_response("get_item", {})
    with pytest.raises(ConditionFailedError) as err:
        h.repo.review_report(sid(501), expected_version=1, reviewed_by="mod-1", reviewed_at=NOW)
    assert err.value.reason is ConditionReason.REPORT_NOT_FOUND
