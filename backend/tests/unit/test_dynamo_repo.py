"""DynamoDB single-table adapter against botocore Stubber (no AWS calls).

Design 4.2, 4.4, 4.5, 4.6; Requirements 4.5, 5.1, 5.2, 16.4, 16.5, 16.7.
Every client is built with explicit dummy credentials and region, config files
are pointed at a missing path, and Stubber raises if any call has no queued
response, so nothing can reach AWS.
"""

from __future__ import annotations

import copy
import re
from pathlib import Path
from typing import Any

import boto3
import pytest
from boto3.dynamodb.types import TypeSerializer
from botocore.exceptions import ClientError
from botocore.stub import Stubber

from models.entities import create_reply, create_root_post
from models.validation import Board
from repositories.dynamo import DynamoRepository, DynamoTable, StorageUnavailableError, TransactItem
from repositories.ports import (
    BoardRecord,
    BoardRepository,
    ConditionFailedError,
    ConditionReason,
    HandleReservation,
    IdempotencyRepository,
    IdempotencyScope,
    MaintenanceRepository,
    PagePosition,
    PostRepository,
    RateRepository,
    SearchTerm,
    SessionRecord,
    SessionRepository,
    StatusRepository,
    UserRecord,
    new_idempotency_record,
)

TABLE = "nightline-test-table"
NOW = "2025-04-01T00:00:00.000Z"
_ser = TypeSerializer()


def _id(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def _ts(seconds: int) -> str:
    return f"2025-03-10T00:{seconds // 60:02d}:{seconds % 60:02d}.000Z"


def _av(item: dict[str, Any]) -> dict[str, Any]:
    return {k: _ser.serialize(v) for k, v in item.items() if v is not None}


def _root(n: int = 1, created: str = _ts(1), board: str = "TECH_TALK"):
    return create_root_post(post_id=_id(n), board_id=board, user_id="u1", handle="NightOwl_7",
                            title=f"Thread {n}", content="serverless notes", created_at=created)


def _reply(root, n: int = 2, created: str = _ts(2)):
    return create_reply(root=root, post_id=_id(n), user_id="u2", handle="ByteMason",
                        content="reply text", created_at=created)


def _stored(post, status: str = "active") -> dict[str, Any]:
    item = {"PK": f"POST#{post.post_id}", "SK": "META", "kind": post.kind.value,
            "postId": post.post_id, "boardId": post.board_id.value, "threadId": post.thread_id,
            "userId": post.user_id, "handle": post.handle, "title": post.title,
            "content": post.content, "createdAt": post.created_at, "updatedAt": post.updated_at,
            "status": status, "threadTitle": post.thread_title}
    return _av(item)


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
        self.sleeps: list[float] = []
        self.table = DynamoTable(self.client, TABLE, sleep=self.sleeps.append)
        self.repo = DynamoRepository(self.table)

    def _record(self, params: dict[str, Any], model: Any, **_: Any) -> None:
        self.calls.append((model.name, copy.deepcopy(params)))

    def ok(self, method: str, response: dict[str, Any] | None = None) -> None:
        self.stub.add_response(method, response or {})

    def fail(self, method: str, code: str, **fields: Any) -> None:
        self.stub.add_client_error(method, service_error_code=code, service_message="x",
                                   modeled_fields=fields or None)

    def cancel(self, *codes: str | tuple[str, dict[str, Any]]) -> None:
        reasons = []
        for code in codes:
            if isinstance(code, tuple):
                reasons.append({"Code": code[0], "Item": _av(code[1])})
            else:
                reasons.append({"Code": code})
        self.fail("transact_write_items", "TransactionCanceledException",
                  CancellationReasons=reasons)

    def params(self, index: int = -1) -> dict[str, Any]:
        return self.calls[index][1]


@pytest.fixture
def h(monkeypatch: pytest.MonkeyPatch):
    harness = Harness(monkeypatch)
    with harness.stub:
        yield harness
        harness.stub.assert_no_pending_responses()
    operations = {name for name, _ in harness.calls}
    assert "Scan" not in operations
    for name, params in harness.calls:  # the injected name is the only table touched
        if name == "BatchGetItem":
            assert list(params["RequestItems"]) == [TABLE]
        elif name == "TransactWriteItems":
            for entry in params["TransactItems"]:
                assert next(iter(entry.values()))["TableName"] == TABLE
        else:
            assert params["TableName"] == TABLE


def _items(params: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
    return [next(iter(entry.items())) for entry in params["TransactItems"]]


# ----------------------------------------------------------------------------- wiring


def test_repository_satisfies_ports_and_rejects_bad_table_names(h: Harness) -> None:
    for port in (SessionRepository, BoardRepository, PostRepository, StatusRepository,
                 IdempotencyRepository, RateRepository, MaintenanceRepository):
        assert isinstance(h.repo, port)
    for bad in ("", "ab", "has space", "x" * 256, None):
        with pytest.raises(ValueError):
            DynamoTable(h.client, bad)  # type: ignore[arg-type]


def test_no_scan_anywhere_in_repositories_package() -> None:
    package = Path(__file__).resolve().parents[2] / "repositories"
    offenders = [f"{path.name}:{n}" for path in package.rglob("*.py")
                 for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1)
                 if re.search(r"scan\s*\(|[\"']Scan[\"']|scan_paginator", line, re.IGNORECASE)]
    assert offenders == []


# ----------------------------------------------------------------------------- sessions


def test_get_session_is_strongly_consistent_get_item(h: Harness) -> None:
    h.ok("get_item", {"Item": _av({"PK": "SESSION#s1", "SK": "META", "userId": "u1",
                                   "credentialHash": "h", "createdAt": NOW,
                                   "expiresAt": "2025-04-02T00:00:00.000Z",
                                   "roleAtIssue": "guest"})})
    h.ok("get_item", {})
    session = h.repo.get_session("s1")
    assert session == SessionRecord("s1", "u1", "h", NOW, "2025-04-02T00:00:00.000Z", "guest")
    assert h.params() == {"TableName": TABLE, "Key": _av({"PK": "SESSION#s1", "SK": "META"}),
                          "ConsistentRead": True}
    assert h.repo.get_session("missing") is None
    assert h.repo.work.get_item == 2


def _session_triplet():
    user = UserRecord("u1", "NightOwl_7", "guest", "active", NOW, NOW)
    reservation = HandleReservation("nightowl_7", "guest", "s1", "2025-04-01T12:00:00.500Z")
    session = SessionRecord("s1", "u1", "hash", NOW, "2025-04-01T12:00:00.500Z", "guest")
    return user, reservation, session


def test_create_session_is_one_conditional_transaction_with_ttl(h: Harness) -> None:
    h.ok("transact_write_items")
    h.repo.create_session(*_session_triplet(), now=NOW)
    (k1, user), (k2, handle), (k3, session) = _items(h.params())
    assert (k1, k2, k3) == ("Put", "Put", "Put")
    assert user["ConditionExpression"] == "attribute_not_exists(#pk)"
    assert handle["ConditionExpression"] == "attribute_not_exists(#pk) OR #exp <= :now"
    assert handle["ExpressionAttributeValues"] == {":now": {"S": NOW}}
    # TTL is epoch seconds (rounded up), a number, never milliseconds or a string.
    assert session["Item"]["ttl"] == {"N": "1743508801"}
    assert handle["Item"]["ttl"] == {"N": "1743508801"}
    assert session["Item"]["PK"] == {"S": "SESSION#s1"}
    assert h.repo.work.transact_write == 1


def test_create_session_maps_cancellation_reason(h: Harness) -> None:
    h.cancel("None", "ConditionalCheckFailed", "None")
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.create_session(*_session_triplet(), now=NOW)
    assert caught.value.reason is ConditionReason.HANDLE_RESERVED


def test_delete_session_is_owner_scoped(h: Harness) -> None:
    h.ok("delete_item")
    assert h.repo.delete_session("s1", user_id="u1") is True
    assert h.params()["ConditionExpression"] == "attribute_exists(#pk) AND #uid = :uid"
    h.fail("delete_item", "ConditionalCheckFailedException")
    assert h.repo.delete_session("gone", user_id="u1") is False
    h.fail("delete_item", "ConditionalCheckFailedException",
           Item=_av({"PK": "SESSION#s1", "SK": "META", "userId": "someone-else"}))
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.delete_session("s1", user_id="u1")
    assert caught.value.reason is ConditionReason.NOT_OWNER
    # With a handle release: newer reservation owned by another session.
    h.cancel("None", "ConditionalCheckFailed")
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.delete_session("s1", user_id="u1", release_handle="nightowl_7")
    assert caught.value.reason is ConditionReason.NOT_OWNER
    h.cancel("ConditionalCheckFailed", "None")
    assert h.repo.delete_session("gone", user_id="u1", release_handle="nightowl_7") is False


# ----------------------------------------------------------------------------- post writes


def test_create_root_is_one_bounded_transaction(h: Harness) -> None:
    root = _root()
    record = new_idempotency_record(IdempotencyScope("u1", "createPost", "key-1"),
                                    request_hash="rh", response_status=201,
                                    response_body={"postId": root.post_id}, created_at=NOW)
    h.ok("transact_write_items")
    h.repo.create_root(root, search_terms=[SearchTerm("serverless", 0, 1)],
                       idempotency=record, now=NOW)
    entries = _items(h.params())
    assert [k for k, _ in entries] == ["Put", "Put", "Update", "Put"]
    idem, post, board, activity = (body for _, body in entries)
    assert idem["Item"]["PK"]["S"].startswith("IDEM#u1#createPost#")
    assert "key-1" not in str(idem["Item"])  # only the hash of the client key is stored
    assert idem["ConditionExpression"] == "attribute_not_exists(#pk) OR #exp <= :now"
    assert post["ConditionExpression"] == "attribute_not_exists(#pk)"
    assert post["Item"]["GSI1PK"] == {"S": "BOARD#TECH_TALK"}
    assert post["Item"]["GSI1SK"] == {"S": f"{_ts(1)}#{_id(1)}"}
    assert "GSI2PK" not in post["Item"] and "title" in post["Item"]
    assert post["Item"]["searchTokens"] == {"L": [{"S": "serverless"}]}
    assert board["Key"] == _av({"PK": "BOARD#TECH_TALK", "SK": "META"})
    assert board["UpdateExpression"] == "ADD #threads :threads, #messages :one, #version :one"
    assert board["ConditionExpression"] == "attribute_exists(#pk) AND #status = :active"
    assert board["ExpressionAttributeValues"][":threads"] == {"N": "1"}
    assert activity["Item"]["SK"] == {"S": f"ACTIVITY#{_ts(1)}#{_id(1)}"}
    assert h.repo.work.transact_write == 1


def test_search_entry_hook_joins_the_post_transaction(h: Harness) -> None:
    def builder(table, post, terms):
        return [TransactItem(table.t_put({"PK": f"TERM#{t.token}", "SK": post.post_id},
                                         condition="attribute_not_exists(#pk)",
                                         names={"#pk": "PK"}), ConditionReason.POST_EXISTS)
                for t in terms]

    repo = DynamoRepository(h.table, search_entries=builder)
    h.ok("transact_write_items")
    repo.create_root(_root(), search_terms=[SearchTerm("cloud", 1, 0), SearchTerm("lab", 0, 2)],
                     now=NOW)
    entries = _items(h.params())
    assert len(entries) == 5
    assert [b["Item"]["PK"]["S"] for _, b in entries[3:]] == ["TERM#cloud", "TERM#lab"]


def test_create_reply_checks_stored_root_in_same_transaction(h: Harness) -> None:
    root = _root()
    reply = _reply(root)
    h.ok("transact_write_items")
    h.repo.create_reply(reply, now=NOW)
    entries = _items(h.params())
    assert [k for k, _ in entries] == ["ConditionCheck", "Put", "Update", "Put"]
    check, post, board, activity = (b for _, b in entries)
    assert check["Key"] == _av({"PK": f"POST#{root.post_id}", "SK": "META"})
    assert check["ConditionExpression"] == ("attribute_exists(#pk) AND #kind = :root AND "
                                            "#status = :active AND #postId = :threadId AND "
                                            "#boardId = :boardId")
    assert check["ReturnValuesOnConditionCheckFailure"] == "ALL_OLD"
    assert post["Item"]["GSI2PK"] == {"S": f"THREAD#{root.post_id}"}
    assert "GSI1PK" not in post["Item"] and "title" not in post["Item"]
    assert board["ExpressionAttributeValues"][":threads"] == {"N": "0"}
    assert activity["Item"]["threadTitle"] == {"S": root.title}


@pytest.mark.parametrize(("codes", "reason"), [
    # [check, post, board, activity]
    ([("ConditionalCheckFailed", {}), "None", "None", "None"], ConditionReason.ROOT_NOT_ACTIVE),
    ([("ConditionalCheckFailed", {"kind": "root", "status": "active", "postId": _id(1),
                                  "boardId": "CLOUD_LAB"}), "None", "None", "None"],
     ConditionReason.REPLY_ASSOCIATION_MISMATCH),
    ([("ConditionalCheckFailed", {"kind": "root", "status": "hidden", "postId": _id(1),
                                  "boardId": "TECH_TALK"}), "None", "None", "None"],
     ConditionReason.ROOT_NOT_ACTIVE),
    (["None", "ConditionalCheckFailed", "None", "ConditionalCheckFailed"],
     ConditionReason.POST_EXISTS),
    (["None", "None", "ConditionalCheckFailed", "None"], ConditionReason.BOARD_NOT_ACTIVE),
    (["None", "ConditionalCheckFailed", "ConditionalCheckFailed", "None"],
     ConditionReason.POST_EXISTS),
])
def test_reply_cancellation_reasons_map_to_domain_reason(h: Harness, codes, reason) -> None:
    h.cancel(*codes)
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.create_reply(_reply(_root()), now=NOW)
    assert caught.value.reason is reason


def test_idempotency_failure_takes_precedence_and_conflicts_propagate(h: Harness) -> None:
    record = new_idempotency_record(IdempotencyScope("u1", "createPost", "k"), request_hash="r",
                                    response_status=201, response_body={}, created_at=NOW)
    h.cancel("ConditionalCheckFailed", "ConditionalCheckFailed", "None", "None")
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.create_root(_root(), idempotency=record, now=NOW)
    assert caught.value.reason is ConditionReason.IDEMPOTENCY_EXISTS
    h.cancel("None", "TransactionConflict", "None")
    with pytest.raises(ClientError):  # retryable, not a domain conflict
        h.repo.create_root(_root(), now=NOW)


def test_post_writes_validate_bounds_before_any_call(h: Harness) -> None:
    with pytest.raises(ValueError):
        h.repo.create_root(_reply(_root()), now=NOW)
    with pytest.raises(ValueError):
        h.repo.create_root(_root(), search_terms=[SearchTerm(f"t{i}", 1, 0) for i in range(25)],
                           now=NOW)
    assert h.calls == []


# ----------------------------------------------------------------------------- paging


def _index_items(attr: str, posts) -> dict[str, Any]:
    return {"Items": [_av({attr: f"{p.created_at}#{p.post_id}"}) for p in posts]}


def test_board_roots_page_uses_index_then_one_consistent_batch_get(h: Harness) -> None:
    roots = [_root(n, _ts(20 - n)) for n in range(1, 5)]  # newest first
    other_board = _root(9, _ts(1), board="CLOUD_LAB")
    h.ok("query", _index_items("GSI1SK", roots))  # limit 3 -> asked for 4, got 4
    h.ok("batch_get_item", {"Responses": {TABLE: [_stored(roots[0]),
                                                  _stored(roots[1], status="hidden")]}})
    after = PagePosition(_ts(30), _id(99))
    page = h.repo.list_board_roots(Board.TECH_TALK, limit=3, after=after)
    query = h.params(0)
    assert query["IndexName"] == "BoardRoots" and query["ScanIndexForward"] is False
    assert query["Limit"] == 4 and "ConsistentRead" not in query
    assert query["KeyConditionExpression"] == "#pk = :pk AND #sk < :after"
    assert query["ExpressionAttributeValues"] == {":pk": {"S": "BOARD#TECH_TALK"},
                                                  ":after": {"S": f"{_ts(30)}#{_id(99)}"}}
    batch = h.params(1)["RequestItems"][TABLE]
    assert batch["ConsistentRead"] is True
    assert [k["PK"]["S"] for k in batch["Keys"]] == [f"POST#{p.post_id}" for p in roots[:3]]
    # Hidden and missing posts are dropped; the position is the last evaluated key.
    assert [p.post_id for p in page.posts] == [roots[0].post_id]
    assert page.next_position == PagePosition.of(roots[2])
    assert (h.repo.work.query, h.repo.work.batch_get, h.repo.work.batch_get_keys) == (1, 1, 3)

    h.ok("query", _index_items("GSI1SK", [other_board]))
    h.ok("batch_get_item", {"Responses": {TABLE: [_stored(other_board)]}})
    page = h.repo.list_board_roots(Board.TECH_TALK, limit=3)
    assert page.posts == () and page.next_position is None  # wrong board is never shown


def test_thread_replies_page_ascending_and_empty_page_skips_batch_get(h: Harness) -> None:
    root = _root()
    replies = [_reply(root, n, _ts(n)) for n in range(2, 4)]
    h.ok("query", {**_index_items("GSI2SK", replies), "LastEvaluatedKey": _av({"PK": "x"})})
    h.ok("batch_get_item", {"Responses": {TABLE: [_stored(r) for r in replies]}})
    page = h.repo.list_thread_replies(root.post_id, limit=50, after=PagePosition(_ts(1), _id(1)))
    query = h.params(0)
    assert query["IndexName"] == "ThreadReplies" and query["ScanIndexForward"] is True
    assert query["KeyConditionExpression"] == "#pk = :pk AND #sk > :after"
    assert [p.post_id for p in page.posts] == [r.post_id for r in replies]
    # Size cap reached before Limit: continue from the last evaluated key.
    assert page.next_position == PagePosition.of(replies[-1])

    h.ok("query", {"Items": []})
    assert h.repo.list_thread_replies(root.post_id, limit=50).posts == ()
    assert (h.repo.work.query, h.repo.work.batch_get) == (2, 1)
    with pytest.raises(ValueError):
        h.repo.list_thread_replies(root.post_id, limit=101)


def test_batch_get_retries_unprocessed_keys_then_fails_loudly(h: Harness) -> None:
    roots = [_root(1), _root(2)]
    unprocessed = {TABLE: {"Keys": [_av({"PK": f"POST#{_id(2)}", "SK": "META"})],
                           "ConsistentRead": True}}
    h.ok("batch_get_item", {"Responses": {TABLE: [_stored(roots[0])]},
                            "UnprocessedKeys": unprocessed})
    h.ok("batch_get_item", {"Responses": {TABLE: [_stored(roots[1])]}})
    found = h.repo.batch_get_posts([_id(1), _id(2), _id(1)])
    assert set(found) == {_id(1), _id(2)}
    assert h.params(0)["RequestItems"][TABLE]["ConsistentRead"] is True
    assert len(h.params(0)["RequestItems"][TABLE]["Keys"]) == 2  # duplicates removed

    for _ in range(4):
        h.ok("batch_get_item", {"Responses": {TABLE: []}, "UnprocessedKeys": unprocessed})
    with pytest.raises(StorageUnavailableError):
        h.repo.batch_get_posts([_id(2)])
    assert h.sleeps == [0.05, 0.05, 0.1, 0.2]


# ----------------------------------------------------------------------------- boards & counters


def test_boards_activity_counters_and_repairs(h: Harness) -> None:
    meta = _av({"PK": "BOARD#TECH_TALK", "SK": "META", "boardId": "TECH_TALK", "name": "Tech",
                "description": "d", "status": "active", "createdAt": NOW, "threadCount": 4,
                "messageCount": 9, "counterVersion": 13})
    h.ok("batch_get_item", {"Responses": {TABLE: [meta]}})
    counters = h.repo.get_board_counters([Board.TECH_TALK, Board.CLOUD_LAB])
    assert counters[Board.TECH_TALK].thread_count == 4
    assert counters[Board.TECH_TALK].message_count == 9
    assert counters[Board.CLOUD_LAB] is None  # missing is unavailable, never zero

    h.ok("query", {"Items": [_av({"PK": "BOARD#TECH_TALK", "SK": f"ACTIVITY#{_ts(5)}#{_id(5)}",
                                  "boardId": "TECH_TALK", "postId": _id(5), "threadId": _id(5),
                                  "kind": "root", "handle": "NightOwl_7", "threadTitle": "T",
                                  "createdAt": _ts(5)})]})
    activity = h.repo.latest_activity(Board.TECH_TALK)
    assert activity[0].post_id == _id(5)
    query = h.params()
    assert query["KeyConditionExpression"] == "#pk = :pk AND begins_with(#sk, :prefix)"
    assert query["ScanIndexForward"] is False and query["Limit"] == 1

    h.fail("put_item", "ConditionalCheckFailedException")
    assert h.repo.seed_board(BoardRecord("TECH_TALK", "Tech", "d", "active", NOW)) is False
    h.fail("update_item", "ConditionalCheckFailedException")
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.repair_board_counters(Board.TECH_TALK, thread_count=4, message_count=9,
                                     expected_version=12)
    assert caught.value.reason is ConditionReason.VERSION_MISMATCH
    assert h.params()["ConditionExpression"] == "#version = :expected"


# ----------------------------------------------------------------------------- idempotency & rates


def test_idempotency_round_trip_and_conflict(h: Harness) -> None:
    scope = IdempotencyScope("u1", "createPost", "client-key")
    record = new_idempotency_record(scope, request_hash="rh", response_status=201,
                                    response_body={"postId": _id(1), "n": [1, 2]}, created_at=NOW)
    h.fail("put_item", "ConditionalCheckFailedException")
    with pytest.raises(ConditionFailedError) as caught:
        h.repo.put_if_absent(record, now=NOW)
    assert caught.value.reason is ConditionReason.IDEMPOTENCY_EXISTS
    stored = h.params()["Item"]
    assert stored["ttl"] == {"N": "1743552000"}  # created + 24 h, epoch seconds

    h.ok("get_item", {"Item": stored})
    assert h.repo.get(scope) == record
    assert h.params()["ConsistentRead"] is True


def test_rate_increment_is_one_atomic_add(h: Harness) -> None:
    h.ok("update_item", {"Attributes": _av({"count": 3, "ttl": 1743469260})})
    assert h.repo.increment("s1", "createPost", 1743469200, expires_at_epoch=1743469260) == 3
    params = h.params()
    assert params["Key"] == _av({"PK": "RATE#s1#createPost#1743469200", "SK": "COUNTER"})
    assert params["UpdateExpression"] == "SET #ttl = :ttl, #expEpoch = :ttl ADD #count :one"
    assert params["ReturnValues"] == "UPDATED_NEW"
    assert h.repo.work.write == 1
