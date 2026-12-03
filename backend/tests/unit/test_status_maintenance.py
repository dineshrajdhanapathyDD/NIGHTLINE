"""StatusService and MaintenanceService (design 4.4 AP19/AP25/AP26, 4.6, 8.2).

Requirements 4.2, 4.3, 4.4, 13.2, 13.3, 16.8.
"""

from __future__ import annotations

import io
import json
from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

from models.entities import create_reply, create_root_post
from models.validation import Board
from repositories.dynamo import DynamoRepository, DynamoTable
from repositories.memory import InMemoryRepository, load_sample_fixtures
from repositories.ports import (
    AiHealth,
    BoardRecord,
    Checkpoint,
    SearchEntry,
    SearchEntryKey,
    SearchMaintenanceRepository,
    SearchTerm,
)
from agents.strands_adapter import model_fingerprint, use_live_planner
from services import maintenance as m
from services.maintenance import MaintenanceService
from services.status import StatusService, version_from_env
from services.tokenize import search_terms
from shared.clock import FixedClock, is_timestamp
from shared.config import AiConfig
from shared.logging import ALLOWED_FIELDS, StructuredLogger

CLOCK_START = datetime(2025, 4, 1, 12, 0, tzinfo=timezone.utc)
NOW = "2025-04-01T12:00:00.000Z"
STATUS_KEYS = {"bbsName", "sessionHandle", "counts", "ai", "backend", "serverTime", "version",
               "observedAt", "unavailable"}


def _id(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def _ts(seconds: int) -> str:
    return f"2025-03-10T{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}.000Z"


def _empty_repo() -> InMemoryRepository:
    repo = InMemoryRepository()
    for board in Board:
        repo.seed_board(BoardRecord(board, board.value.title(), "d", "active", "2025-03-01T00:00:00.000Z"))
    return repo


def _root(n: int, board: str = "TECH_TALK", content: str = "serverless notes"):
    return create_root_post(post_id=_id(n), board_id=board, user_id="u1", handle="NightOwl_7",
                            title=f"Thread {n}", content=content, created_at=_ts(n))


def _reply(root, n: int):
    return create_reply(root=root, post_id=_id(n), user_id="u2", handle="ByteMason",
                        content="reply text about lambdas", created_at=_ts(n))


def _add(repo: InMemoryRepository, post, terms=None) -> None:
    terms = search_terms(post.title, post.content) if terms is None else terms
    (repo.create_root if post.is_root else repo.create_reply)(post, search_terms=terms, now=NOW)


def _service(repo, stream=None) -> MaintenanceService:
    return MaintenanceService(repo, clock=FixedClock(CLOCK_START),
                              logger=StructuredLogger(stream or io.StringIO()))


def _reconcile_cycle(service: MaintenanceService, runs: int = 50) -> list[m.ReconcileResult]:
    """Run until one full board rotation has completed across invocations."""
    results = []
    for _ in range(runs):
        results.append(service.reconcile())
        if sum(r.boards_completed for r in results) >= len(Board):
            return results
    raise AssertionError("reconciliation did not complete a cycle")


def _assert_within_ceilings(result: m.ReconcileResult) -> None:
    assert result.roots_checked <= m.MAX_ROOTS
    assert result.collection_queries <= m.MAX_COLLECTION_QUERIES
    assert result.entry_reads <= m.MAX_ENTRY_READS
    assert result.repair_writes <= m.MAX_REPAIR_WRITES


def _observed(repo: InMemoryRepository, board: Board) -> tuple[int, int]:
    roots = repo.list_board_roots(board, limit=50).posts
    messages = len(roots) + sum(len(repo.list_thread_replies(r.post_id, limit=100).posts)
                                for r in roots)
    return len(roots), messages


# =========================================================================== status


class FailingBoards(InMemoryRepository):
    def get_boards(self, board_ids):
        raise RuntimeError("storage down")


class FailingHealth(InMemoryRepository):
    def get_ai_health(self):
        raise RuntimeError("storage down")


def test_status_counts_from_verified_counters():
    repo = InMemoryRepository.from_sample_data()
    _, posts = load_sample_fixtures()
    body = StatusService(repo, version="1.2.3", clock=FixedClock(CLOCK_START)).status(
        session_handle="NightOwl_7")
    assert set(body) == STATUS_KEYS
    assert body["bbsName"] == "NIGHTLINE"
    assert body["sessionHandle"] == "NightOwl_7"
    assert body["counts"] == {"boards": 5, "threads": sum(p.is_root for p in posts),
                              "messages": len(posts)}
    assert body["backend"] == {"status": "online"}
    assert body["serverTime"] == NOW and is_timestamp(body["observedAt"])
    assert body["version"] == "1.2.3"
    assert body["ai"] == {"status": "fallback", "checkedAt": None}
    assert body["unavailable"] == []


def test_status_guest_without_session_and_missing_version():
    body = StatusService(_empty_repo()).status()
    assert body["sessionHandle"] is None
    assert body["counts"] == {"boards": 5, "threads": 0, "messages": 0}  # true zeroes
    assert body["version"] is None and body["unavailable"] == ["version"]


def test_status_missing_board_record_is_null_not_zero():
    repo = InMemoryRepository()
    repo.seed_board(BoardRecord(Board.TECH_TALK, "Tech", "d", "active", "2025-03-01T00:00:00.000Z"))
    body = StatusService(repo, version="v").status()
    assert body["counts"] == {"boards": None, "threads": None, "messages": None}
    assert body["unavailable"] == ["counts.boards", "counts.threads", "counts.messages"]
    assert body["backend"] == {"status": "online"}


def test_status_unreadable_counters_report_degraded_backend():
    body = StatusService(FailingBoards(), version="v").status()
    assert body["counts"] == {"boards": None, "threads": None, "messages": None}
    assert {"counts.boards", "counts.threads", "counts.messages"} <= set(body["unavailable"])
    assert body["backend"] == {"status": "degraded"}


def test_status_invalid_counter_is_unavailable():
    repo = _empty_repo()
    repo.repair_board_counters(Board.CLOUD_LAB, thread_count=-1, message_count=3, expected_version=0)
    body = StatusService(repo, version="v").status()
    assert body["counts"] == {"boards": 5, "threads": None, "messages": 3}
    assert body["unavailable"] == ["counts.threads"]


MODEL = "anthropic.example-model-v1:0"
REGION = "eu-west-1"
LIVE_AI = AiConfig(live_ai_enabled=True, bedrock_model_id=MODEL)
FINGERPRINT = model_fingerprint(MODEL, REGION)


def _status_ai(stored: AiHealth, ai_config: AiConfig = LIVE_AI, region: str | None = REGION,
               clock_at: datetime = CLOCK_START) -> dict:
    repo = _empty_repo()
    repo.put_ai_health(stored)
    body = StatusService(repo, ai_config=ai_config, region=region, version="v",
                         clock=FixedClock(clock_at)).status()
    assert "reason" not in body["ai"] and FINGERPRINT not in json.dumps(body)
    return body["ai"]


@pytest.mark.parametrize(("stored", "ai_config", "expected"), [
    (AiHealth("live", NOW, FINGERPRINT), LIVE_AI, ("live", NOW)),
    (AiHealth("live", NOW, FINGERPRINT), AiConfig(), ("fallback", NOW)),
    (AiHealth("live", NOW, FINGERPRINT), AiConfig(live_ai_enabled=False, bedrock_model_id=MODEL),
     ("fallback", NOW)),
    (AiHealth("live", NOW, "verified model abc in 123456789012"), LIVE_AI, ("fallback", NOW)),
    (AiHealth("fallback", NOW, "verification_failed"), LIVE_AI, ("fallback", NOW)),
    (AiHealth("unavailable", NOW), LIVE_AI, ("unavailable", NOW)),
])
def test_status_ai_state_from_health_record(stored, ai_config, expected):
    ai = _status_ai(stored, ai_config)
    assert ai == {"status": expected[0], "checkedAt": expected[1]}
    assert "123456789012" not in json.dumps(ai)


def test_status_live_health_older_than_seven_days_reports_fallback():
    checked = "2025-03-25T11:59:59.000Z"  # 7 days and 1 s before CLOCK_START
    assert _status_ai(AiHealth("live", checked, FINGERPRINT)) == {"status": "fallback",
                                                                  "checkedAt": checked}
    at_limit = "2025-03-25T12:00:00.000Z"
    assert _status_ai(AiHealth("live", at_limit, FINGERPRINT))["status"] == "live"


def test_status_live_health_for_other_model_or_region_reports_fallback():
    other_model = AiConfig(live_ai_enabled=True, bedrock_model_id="anthropic.other-model-v2:0")
    assert _status_ai(AiHealth("live", NOW, FINGERPRINT), other_model)["status"] == "fallback"
    assert _status_ai(AiHealth("live", NOW, FINGERPRINT), region="us-east-1")["status"] == "fallback"
    assert _status_ai(AiHealth("live", NOW, FINGERPRINT), region=None)["status"] == "fallback"
    # A record dated in the future is not trusted either.
    future = "2025-04-02T12:00:00.000Z"
    assert _status_ai(AiHealth("live", future, FINGERPRINT))["status"] == "fallback"


@pytest.mark.parametrize("stored", [
    AiHealth("live", NOW, FINGERPRINT),
    AiHealth("live", "2025-03-20T00:00:00.000Z", FINGERPRINT),
    AiHealth("live", NOW, model_fingerprint(MODEL, "us-east-1")),
    AiHealth("live", "not-a-timestamp", FINGERPRINT),
    AiHealth("fallback", NOW, "MODEL_NOT_FOUND"),
])
def test_status_live_matches_sysop_live_decision(stored):
    """Status says live exactly when the orchestrator would use the live planner."""
    repo = _empty_repo()
    repo.put_ai_health(stored)
    clock = FixedClock(CLOCK_START)
    body = StatusService(repo, ai_config=LIVE_AI, region=REGION, version="v", clock=clock).status()
    sysop_live = use_live_planner(LIVE_AI, repo, region=REGION, clock=clock)
    assert (body["ai"]["status"] == "live") is sysop_live


def test_status_unknown_or_unreadable_ai_health_is_unavailable():
    repo = _empty_repo()
    repo.put_ai_health(AiHealth("healthy", NOW))
    assert StatusService(repo, version="v").status()["ai"] == {"status": "unavailable", "checkedAt": None}
    body = StatusService(FailingHealth(), version="v").status()
    assert body["ai"]["status"] == "unavailable" and "ai" in body["unavailable"]


def test_version_from_env():
    assert version_from_env({"NIGHTLINE_VERSION": " 0.4.0 "}) == "0.4.0"
    assert version_from_env({}) is None


# =========================================================================== seed


def test_seed_is_idempotent_and_preserves_user_posts():
    repo = InMemoryRepository()
    service = _service(repo)
    first = service.seed()
    assert first.boards_created == 5 and first.posts_created > 0
    assert repo.get_schema_version() == m.SCHEMA_VERSION

    user_root = _root(7000, board="COMMUNITY", content="my own user post")
    _add(repo, user_root)
    before = repo.get_board(Board.COMMUNITY)

    second = service.seed()
    assert (second.boards_created, second.posts_created) == (0, 0)
    assert second.posts_skipped == first.posts_created
    assert repo.get_post(user_root.post_id) == user_root
    after = repo.get_board(Board.COMMUNITY)
    assert (after.thread_count, after.message_count) == (before.thread_count, before.message_count)


# =========================================================================== reconcile


def test_reconcile_clean_data_makes_no_repairs_and_stays_bounded():
    repo = InMemoryRepository.from_sample_data()
    results = _reconcile_cycle(_service(repo))
    for result in results:
        _assert_within_ceilings(result)
        assert result.repair_writes == 0 and result.checkpoint_saved
    assert sum(r.roots_checked for r in results) >= len(
        [p for p in load_sample_fixtures()[1] if p.is_root])


def test_reconcile_repairs_drifted_counters():
    repo = InMemoryRepository.from_sample_data()
    for board in Board:
        version = repo.get_board(board).counter_version
        repo.repair_board_counters(board, thread_count=99, message_count=0, expected_version=version)
    results = _reconcile_cycle(_service(repo))
    assert sum(r.counters_repaired for r in results) == 5
    for board in Board:
        record = repo.get_board(board)
        assert (record.thread_count, record.message_count) == _observed(repo, board)


def test_reconcile_repairs_missing_and_orphaned_search_entries():
    repo = _empty_repo()
    root = _root(1, content="serverless notes")
    expected = search_terms(root.title, root.content)
    _add(repo, root, terms=[*expected, SearchTerm("bogus", 0, 1)])  # orphan token
    reply = _reply(root, 2)
    _add(repo, reply)
    # Drop one expected entry of the reply (global partition).
    token = search_terms(None, reply.content)[0].token
    assert repo.delete_search_entry(SearchEntryKey(token, None, reply.created_at, reply.post_id))

    results = _reconcile_cycle(_service(repo))
    assert sum(r.entries_added for r in results) == 1
    assert sum(r.entries_removed for r in results) == 2  # global + board-scoped
    assert repo.query_term("bogus").entries == ()
    assert [e.post_id for e in repo.query_term(token).entries] == [reply.post_id]
    again = _reconcile_cycle(_service(repo))
    assert sum(r.repair_writes for r in again) == 0


def test_reconcile_mismatched_entry_is_rewritten():
    repo = _empty_repo()
    root = _root(1)
    _add(repo, root)
    term = search_terms(root.title, root.content)[0]
    key = SearchEntryKey(term.token, Board.TECH_TALK, root.created_at, root.post_id)
    repo.put_search_entry(key, SearchEntry(term.token, root.post_id, Board.TECH_TALK,
                                           root.thread_id, root.created_at, 0, 0))
    _reconcile_cycle(_service(repo))
    assert repo.get_search_entries([key])[key].title_count == term.title_count


def test_reconcile_caps_roots_and_replies_per_run_and_resumes():
    repo = _empty_repo()
    roots = [_root(n) for n in range(1, 8)]  # 7 roots in one board
    for root in roots:
        _add(repo, root)
    for n in range(100, 145):  # 45 replies on the newest root
        _add(repo, _reply(roots[-1], n))
    board = repo.get_board(Board.TECH_TALK)
    repo.repair_board_counters(Board.TECH_TALK, thread_count=0, message_count=0,
                               expected_version=board.counter_version)

    service = _service(repo)
    first = service.reconcile()
    assert (first.stop_reason, first.roots_checked, first.replies_checked) == ("replies", 1, 20)
    checkpoint = repo.get_checkpoint(m.RECONCILE_JOB)
    assert checkpoint.position["root"] == [roots[-1].created_at, roots[-1].post_id]

    second = service.reconcile()
    assert second.replies_checked == 20 and second.stop_reason == "replies"
    third = service.reconcile()
    assert third.replies_checked == 5 and third.stop_reason == "roots"
    assert third.roots_checked == 5
    results = [first, second, third, *_reconcile_cycle(service)]
    for result in results:
        _assert_within_ceilings(result)
    assert sum(r.roots_checked for r in results) == 7
    record = repo.get_board(Board.TECH_TALK)
    assert (record.thread_count, record.message_count) == (7, 52)


def test_reconcile_stops_before_entry_read_ceiling(monkeypatch):
    repo = _empty_repo()
    content = " ".join(f"word{i:02d}" for i in range(30))  # 24 selected tokens
    for n in range(1, 6):
        _add(repo, _root(n, content=content))
    monkeypatch.setattr(m, "MAX_ENTRY_READS", 100)  # two posts of 48 reads each fit
    result = _service(repo).reconcile()
    assert (result.stop_reason, result.roots_checked, result.entry_reads) == ("entry_reads", 2, 96)


def test_reconcile_stops_before_repair_write_ceiling(monkeypatch):
    repo = _empty_repo()
    for n in range(1, 4):
        _add(repo, _root(n), terms=[])  # every expected entry is missing
    per_post = 2 * len(search_terms(_root(1).title, _root(1).content))
    monkeypatch.setattr(m, "MAX_REPAIR_WRITES", per_post * 2)
    result = _service(repo).reconcile()
    assert result.stop_reason == "repair_writes"
    assert result.repair_writes == per_post * 2 and result.roots_checked == 2


def test_reconcile_skips_counter_repair_after_concurrent_write():
    repo = _empty_repo()
    roots = [_root(n) for n in range(1, 8)]
    for root in roots:
        _add(repo, root)
    service = _service(repo)
    assert service.reconcile().stop_reason == "roots"  # pass for TECH_TALK in progress
    _add(repo, _root(500))  # concurrent post bumps counterVersion
    second = service.reconcile()
    assert second.counters_skipped >= 1 and second.counters_repaired == 0
    record = repo.get_board(Board.TECH_TALK)
    assert (record.thread_count, record.message_count) == (8, 8)


def test_reconcile_checkpoint_is_version_guarded():
    class Racing(InMemoryRepository):
        def get_checkpoint(self, job_name):
            stored = super().get_checkpoint(job_name)
            # Another run saves its checkpoint after this run has read it.
            super().put_checkpoint(Checkpoint(job_name, {"f": 0}, NOW),
                                   expected_version=None if stored is None else stored.version)
            return stored

    repo = Racing()
    for board in Board:
        repo.seed_board(BoardRecord(board, "n", "d", "active", "2025-03-01T00:00:00.000Z"))
    result = _service(repo).reconcile()
    assert result.checkpoint_saved is False


def test_reconcile_resets_malformed_checkpoint():
    repo = _empty_repo()
    repo.put_checkpoint(Checkpoint(m.RECONCILE_JOB, {"f": 1, "board": "NOPE"}, NOW),
                        expected_version=None)
    result = _service(repo).reconcile()
    assert result.checkpoint_saved and result.stop_reason == "cycle"


def test_reconcile_logs_counts_only():
    repo = _empty_repo()
    root = _root(1, content="secret sauce content")
    _add(repo, root, terms=[])
    stream = io.StringIO()
    _reconcile_cycle(_service(repo, stream))
    text = stream.getvalue()
    assert "secret" not in text and root.post_id not in text and "TERM#" not in text
    for line in text.splitlines():
        entry = json.loads(line)
        assert set(entry) <= ALLOWED_FIELDS | {"timestamp", "level", "event", "requestId"}


def test_ports_expose_no_scan():
    repo = _empty_repo()
    assert isinstance(repo, SearchMaintenanceRepository)
    assert not any("scan" in name.lower() for name in dir(repo))


# =========================================================================== dynamo adapter


def test_dynamo_exact_entry_read_and_conditional_repair():
    client = boto3.client("dynamodb", region_name="us-west-2",
                          aws_access_key_id="testing", aws_secret_access_key="testing")
    repo = DynamoRepository(DynamoTable(client, "nightline-test-table"))
    key = SearchEntryKey("lambda", Board.CLOUD_LAB, _ts(1), _id(1))
    entry = SearchEntry("lambda", _id(1), Board.CLOUD_LAB, _id(1), _ts(1), 1, 2)
    stored = {"PK": {"S": "TERM#lambda#BOARD#CLOUD_LAB"}, "SK": {"S": f"{_ts(1)}#{_id(1)}"},
              "token": {"S": "lambda"}, "postId": {"S": _id(1)}, "boardId": {"S": "CLOUD_LAB"},
              "threadId": {"S": _id(1)}, "createdAt": {"S": _ts(1)}, "titleCount": {"N": "1"},
              "contentCount": {"N": "2"}, "searchVersion": {"N": "1"}}
    with Stubber(client) as stub:
        stub.add_response("batch_get_item", {"Responses": {"nightline-test-table": [stored]}}, {
            "RequestItems": {"nightline-test-table": {"Keys": [
                {"PK": {"S": "TERM#lambda#BOARD#CLOUD_LAB"}, "SK": {"S": f"{_ts(1)}#{_id(1)}"}}],
                "ConsistentRead": True}}})
        stub.add_response("put_item", {}, {
            "TableName": "nightline-test-table",
            "Item": {**stored, "entityType": {"S": "SEARCH_ENTRY"}},
            "ConditionExpression": "attribute_not_exists(#pk) OR #pid = :pid",
            "ExpressionAttributeNames": {"#pk": "PK", "#pid": "postId"},
            "ExpressionAttributeValues": {":pid": {"S": _id(1)}}})
        assert repo.get_search_entries([key]) == {key: entry}
        assert repo.put_search_entry(key, entry) is True
        stub.assert_no_pending_responses()
