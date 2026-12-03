"""Community services (task 7.1): boards, threads, posts with idempotency, search.

Design 3.3, 4.3, 7.5, 8.2-8.5. Requirements 4.2, 5.1, 5.2, 5.3, 5.5, 5.7, 5.8, 5.9, 16.7.
Runs on the in-memory adapter seeded from ``sample-data/``.
"""

from __future__ import annotations

import itertools
from datetime import datetime, timezone
from typing import Any

import pytest

from models.validation import Board
from repositories.memory import InMemoryRepository
from repositories.ports import ConditionReason
from services.boards import BoardService
from services.identity import Identity
from services.posts import PostService, canonical_request_hash, map_condition
from services.search import EXCERPT_MAX, SearchService
from services.threads import ThreadService
from shared.clock import FixedClock
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError

KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})
KEY_A = "idem-key-0000000000000001"
KEY_B = "idem-key-0000000000000002"


def sid(n: int) -> str:
    return f"5eed0000-0000-4000-8000-{n:012d}"


TECH_ROOT_1, TECH_REPLY_2, TECH_ROOT_4 = sid(1), sid(2), sid(4)
PUBLIC_POST_KEYS = {"postId", "boardId", "threadId", "handle", "title", "content",
                    "createdAt", "updatedAt", "status"}


@pytest.fixture
def repo() -> InMemoryRepository:
    return InMemoryRepository.from_sample_data()


@pytest.fixture
def clock() -> FixedClock:
    return FixedClock(datetime(2025, 4, 1, 12, tzinfo=timezone.utc))


def identity(user: str = "user-1", handle: str = "NightOwl_7") -> Identity:
    return Identity(user_id=user, session_id=f"s-{user}", handle=handle, role="guest",
                    expires_at="2025-04-02T00:00:00.000Z")


def post_service(repo: Any, clock: FixedClock) -> PostService:
    counter = itertools.count(1)
    return PostService(repo, clock=clock,
                       new_id=lambda: f"00000000-0000-4000-8000-{next(counter):012d}")


def code_of(excinfo: pytest.ExceptionInfo[SafeError]) -> ErrorCode:
    return excinfo.value.code


class Delegate:
    """Wraps a real repository to inject one failure; everything else delegates."""

    def __init__(self, inner: InMemoryRepository, **overrides: Any) -> None:
        self._inner = inner
        self.__dict__.update(overrides)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


# --------------------------------------------------------------------------- boards


def test_list_boards_reports_verified_metrics_with_bounded_work(repo: InMemoryRepository) -> None:
    body = BoardService(repo, KEYRING).list_boards()
    assert [b["boardId"] for b in body["boards"]] == [b.value for b in Board]
    assert body["unavailable"] == []
    tech = body["boards"][0]
    assert set(tech) == {"boardId", "name", "description", "threadCount", "messageCount",
                         "latestActivityAt"}
    assert (tech["threadCount"], tech["messageCount"]) == (2, 6)
    assert tech["latestActivityAt"] == "2025-03-06T07:45:19.330Z"
    assert repo.work.batch_get == 1 and repo.work.query == 5


def test_unreadable_metric_is_null_and_listed_never_zero(repo: InMemoryRepository) -> None:
    def failing_activity(board_id: Board, limit: int = 1) -> list[Any]:
        if board_id is Board.CLOUD_LAB:
            raise RuntimeError("storage timeout")
        return repo.latest_activity(board_id, limit)

    body = BoardService(Delegate(repo, latest_activity=failing_activity), KEYRING).list_boards()
    cloud = next(b for b in body["boards"] if b["boardId"] == "CLOUD_LAB")
    assert cloud["latestActivityAt"] is None
    assert cloud["threadCount"] == 3
    assert body["unavailable"] == ["CLOUD_LAB.latestActivityAt"]


def test_missing_board_record_is_listed_unavailable(repo: InMemoryRepository) -> None:
    def partial_boards(ids: Any) -> list[Any]:
        return [b for b in repo.get_boards(ids) if b.board_id is not Board.COMMUNITY]

    body = BoardService(Delegate(repo, get_boards=partial_boards), KEYRING).list_boards()
    assert len(body["boards"]) == 4 and body["unavailable"] == ["COMMUNITY"]


def test_board_detail_and_validation(repo: InMemoryRepository) -> None:
    service = BoardService(repo, KEYRING)
    assert service.get_board("RETRO_CORNER")["board"]["threadCount"] == 2
    with pytest.raises(SafeError) as err:
        service.get_board("NOPE")
    assert code_of(err) is ErrorCode.VALIDATION_ERROR


def test_root_page_uses_board_scoped_signed_cursor(repo: InMemoryRepository) -> None:
    service = BoardService(repo, KEYRING)
    first = service.list_roots("TECH_TALK", limit=1)
    assert [p["postId"] for p in first["posts"]] == [TECH_ROOT_4]
    assert set(first["posts"][0]) == PUBLIC_POST_KEYS
    assert first["page"]["hasMore"] is True
    cursor = first["page"]["nextCursor"]
    assert "TECH_TALK" not in cursor and "2025" not in cursor  # opaque
    second = service.list_roots("TECH_TALK", limit=1, cursor=cursor)
    assert [p["postId"] for p in second["posts"]] == [TECH_ROOT_1]
    assert second["page"] == {"hasMore": False, "nextCursor": None}
    # Default page holds every root; cross-board, tampered, and bad limits are rejected.
    assert len(service.list_roots("TECH_TALK")["posts"]) == 2
    for bad in ({"cursor": cursor, "board": "CLOUD_LAB"}, {"cursor": cursor[:-2] + "AA"}):
        with pytest.raises(SafeError) as err:
            service.list_roots(bad.get("board", "TECH_TALK"), limit=1, cursor=bad["cursor"])
        assert code_of(err) is ErrorCode.INVALID_CURSOR
    for limit in (0, 51, "x"):
        with pytest.raises(SafeError) as err:
            service.list_roots("TECH_TALK", limit=limit)
        assert code_of(err) is ErrorCode.VALIDATION_ERROR


# --------------------------------------------------------------------------- threads


def test_thread_by_root_returns_replies_in_order_and_pages(repo: InMemoryRepository) -> None:
    service = ThreadService(repo, KEYRING)
    body = service.get_thread(TECH_ROOT_4)
    assert body["post"]["postId"] == TECH_ROOT_4 and body["post"]["threadId"] == TECH_ROOT_4
    assert [r["postId"] for r in body["replies"]] == [sid(5), sid(29)]
    assert all(r["title"] is None and r["threadId"] == TECH_ROOT_4 for r in body["replies"])
    page1 = service.get_thread(TECH_ROOT_4, limit=1)
    page2 = service.get_thread(TECH_ROOT_4, limit=1, cursor=page1["page"]["nextCursor"])
    assert [r["postId"] for r in page2["replies"]] == [sid(29)]
    with pytest.raises(SafeError) as err:
        service.get_thread(TECH_ROOT_1, cursor=page1["page"]["nextCursor"])
    assert code_of(err) is ErrorCode.INVALID_CURSOR
    with pytest.raises(SafeError) as err:
        service.get_thread(TECH_ROOT_4, limit=101)
    assert code_of(err) is ErrorCode.VALIDATION_ERROR


def test_reply_id_requires_root_and_unknown_is_404(repo: InMemoryRepository) -> None:
    service = ThreadService(repo, KEYRING)
    with pytest.raises(SafeError) as err:
        service.get_thread(TECH_REPLY_2)
    assert err.value.code is ErrorCode.ROOT_POST_REQUIRED and err.value.status == 400
    assert TECH_ROOT_1 in err.value.fields["postId"]
    with pytest.raises(SafeError) as err:
        service.get_thread("00000000-0000-4000-8000-999999999999")
    assert err.value.code is ErrorCode.NOT_FOUND and err.value.status == 404
    assert repo.work.write == 0 and repo.work.transact_write == 0


# --------------------------------------------------------------------------- posts


def test_create_root_uses_resolved_identity_and_updates_board(repo: InMemoryRepository,
                                                              clock: FixedClock) -> None:
    service = post_service(repo, clock)
    body = {"boardId": "TECH_TALK", "title": "  Night shift tooling  ", "content": "Tmux layouts?"}
    result = service.create_root(identity(), body, KEY_A)
    post = result.body["post"]
    assert result.status == 201 and not result.replayed
    assert set(post) == PUBLIC_POST_KEYS and "userId" not in post
    assert post["threadId"] == post["postId"] and post["title"] == "Night shift tooling"
    assert post["handle"] == "NightOwl_7" and post["createdAt"] == "2025-04-01T12:00:00.000Z"
    stored = repo.get_post(post["postId"])
    assert stored is not None and stored.user_id == "user-1"
    board = repo.get_board(Board.TECH_TALK)
    assert board is not None and (board.thread_count, board.message_count) == (3, 7)


def test_same_key_same_request_replays_and_different_request_conflicts(
        repo: InMemoryRepository, clock: FixedClock) -> None:
    service = post_service(repo, clock)
    body = {"boardId": "CLOUD_LAB", "title": "Budget alarms", "content": "Set one first."}
    first = service.create_root(identity(), body, KEY_A)
    clock.advance(minutes=5)
    again = service.create_root(identity(), dict(body), KEY_A)
    assert again.replayed and again.status == 201 and again.body == first.body
    with pytest.raises(SafeError) as err:
        service.create_root(identity(), {**body, "content": "Different."}, KEY_A)
    assert err.value.code is ErrorCode.IDEMPOTENCY_CONFLICT and err.value.status == 409
    board = repo.get_board(Board.CLOUD_LAB)
    assert board is not None and board.thread_count == 4  # one stored post
    # The scope includes the actor: another actor's identical key is independent.
    other = service.create_root(identity("user-2", "ByteMason"), body, KEY_A)
    assert other.body["post"]["postId"] != first.body["post"]["postId"]


def test_idempotency_record_expires_after_24_hours(repo: InMemoryRepository,
                                                   clock: FixedClock) -> None:
    service = post_service(repo, clock)
    body = {"content": "Still here."}
    first = service.create_reply(identity(), TECH_ROOT_1, body, KEY_A)
    clock.advance(hours=24, milliseconds=1)
    later = service.create_reply(identity(), TECH_ROOT_1, body, KEY_A)
    assert not later.replayed and later.body["post"]["postId"] != first.body["post"]["postId"]


def test_reply_associations_come_from_stored_root(repo: InMemoryRepository,
                                                  clock: FixedClock) -> None:
    service = post_service(repo, clock)
    # Client-supplied board/thread members are never read.
    body = {"content": "Agreed.", "boardId": "COMMUNITY", "threadId": sid(23)}
    reply = service.create_reply(identity(), TECH_ROOT_1.upper(), body, KEY_A).body["post"]
    assert (reply["boardId"], reply["threadId"], reply["title"]) == ("TECH_TALK", TECH_ROOT_1, None)
    replies = ThreadService(repo, KEYRING).get_thread(TECH_ROOT_1)["replies"]
    assert replies[-1]["postId"] == reply["postId"]


def test_reply_to_reply_or_unknown_root_writes_nothing(repo: InMemoryRepository,
                                                       clock: FixedClock) -> None:
    service = post_service(repo, clock)
    with pytest.raises(SafeError) as err:
        service.create_reply(identity(), TECH_REPLY_2, {"content": "Nested?"}, KEY_A)
    assert err.value.code is ErrorCode.ROOT_POST_REQUIRED
    assert TECH_ROOT_1 in err.value.fields["postId"]
    with pytest.raises(SafeError) as err:
        service.create_reply(identity(), "00000000-0000-4000-8000-999999999999",
                             {"content": "Hello?"}, KEY_B)
    assert err.value.code is ErrorCode.NOT_FOUND
    assert repo.work.transact_write == 0 and repo.work.write == 0
    board = repo.get_board(Board.TECH_TALK)
    assert board is not None and board.message_count == 6


@pytest.mark.parametrize("call, field", [
    (lambda s: s.create_root(identity(), {"boardId": "TECH_TALK", "title": "ok title",
                                          "content": "x"}, "short"), "Idempotency-Key"),
    (lambda s: s.create_root(identity(), {"boardId": "TECH_TALK", "title": "ab",
                                          "content": "x"}, KEY_A), "title"),
    (lambda s: s.create_root(identity(), {"boardId": "tech", "title": "Title",
                                          "content": "x"}, KEY_A), "boardId"),
    (lambda s: s.create_reply(identity(), TECH_ROOT_1, {"content": "   "}, KEY_A), "content"),
    (lambda s: s.create_reply(identity(), "not-an-id", {"content": "x"}, KEY_A), "postId"),
])
def test_invalid_create_requests_are_rejected_before_writes(repo: InMemoryRepository,
                                                            clock: FixedClock, call: Any,
                                                            field: str) -> None:
    with pytest.raises(SafeError) as err:
        call(post_service(repo, clock))
    assert err.value.code is ErrorCode.VALIDATION_ERROR and field in err.value.fields
    assert repo.work.transact_write == 0


def test_missing_identity_is_unauthenticated(repo: InMemoryRepository, clock: FixedClock) -> None:
    with pytest.raises(SafeError) as err:
        post_service(repo, clock).create_reply(None, TECH_ROOT_1, {"content": "x"}, KEY_A)
    assert err.value.code is ErrorCode.UNAUTHENTICATED


def test_concurrent_identical_create_replays_committed_result(repo: InMemoryRepository,
                                                              clock: FixedClock) -> None:
    body = {"content": "Race winner."}
    winner = post_service(repo, clock).create_reply(identity(), TECH_ROOT_4, body, KEY_A)
    reads = {"n": 0}

    def stale_then_fresh(scope: Any) -> Any:  # the first read misses the racing commit
        reads["n"] += 1
        return None if reads["n"] == 1 else repo.get(scope)

    racer = post_service(Delegate(repo, get=stale_then_fresh), clock)
    result = racer.create_reply(identity(), TECH_ROOT_4, body, KEY_A)
    assert result.replayed and result.body == winner.body
    with pytest.raises(SafeError) as err:
        reads["n"] = 0
        racer.create_reply(identity(), TECH_ROOT_4, {"content": "Different."}, KEY_A)
    assert err.value.code is ErrorCode.IDEMPOTENCY_CONFLICT


def test_condition_reasons_map_to_safe_errors() -> None:
    expected = {
        ConditionReason.BOARD_NOT_ACTIVE: (ErrorCode.NOT_FOUND, 404),
        ConditionReason.ROOT_NOT_ACTIVE: (ErrorCode.NOT_FOUND, 404),
        ConditionReason.REPLY_ASSOCIATION_MISMATCH: (ErrorCode.NOT_FOUND, 404),
        ConditionReason.IDEMPOTENCY_EXISTS: (ErrorCode.IDEMPOTENCY_CONFLICT, 409),
        ConditionReason.POST_EXISTS: (ErrorCode.DEPENDENCY_UNAVAILABLE, 503),
    }
    for reason, (code, status) in expected.items():
        error = map_condition(reason)
        assert (error.code, error.status) == (code, status)
        assert reason.value not in error.message


def test_canonical_hash_ignores_key_order_but_not_values() -> None:
    a = canonical_request_hash("create_root", {"title": "t", "content": "c"})
    assert a == canonical_request_hash("create_root", {"content": "c", "title": "t"})
    assert a != canonical_request_hash("create_reply", {"title": "t", "content": "c"})
    assert a != canonical_request_hash("create_root", {"title": "t", "content": "d"})
    assert len(a) == 64


# --------------------------------------------------------------------------- search


RESULT_KEYS = {"postId", "boardId", "threadId", "handle", "title", "excerpt", "createdAt"}


def test_search_returns_public_results_with_reply_context(repo: InMemoryRepository) -> None:
    body = SearchService(repo, KEYRING).search("  serverless  ")
    assert body["search"] == {"partial": False, "truncated": False, "reason": None}
    results = body["results"]
    assert results and all(set(r) == RESULT_KEYS for r in results)
    root = next(r for r in results if r["postId"] == sid(6))
    assert root["title"] == "Serverless cold starts in practice" and root["threadId"] == sid(6)
    replies = [r for r in results if r["postId"] != r["threadId"]]
    assert replies and all(r["title"] is None and r["excerpt"].startswith('Reply in "')
                           for r in replies)
    assert all(len(r["excerpt"]) <= EXCERPT_MAX for r in results)


def test_search_board_filter_paging_and_validation(repo: InMemoryRepository) -> None:
    service = SearchService(repo, KEYRING)
    scoped = service.search("serverless", board_id="CLOUD_LAB")["results"]
    assert scoped and all(r["boardId"] == "CLOUD_LAB" for r in scoped)
    everything = [r["postId"] for r in service.search("serverless")["results"]]
    seen: list[str] = []
    cursor = None
    while True:
        page = service.search("serverless", limit=1, cursor=cursor)
        seen += [r["postId"] for r in page["results"]]
        cursor = page["page"]["nextCursor"]
        if cursor is None:
            break
    assert seen == everything
    assert service.search("the and")["results"] == []
    for kwargs in ({"q": "a"}, {"q": "x" * 101}, {"q": "ok", "board_id": "NOPE"},
                   {"q": "ok", "limit": 51}):
        with pytest.raises(SafeError) as err:
            service.search(**kwargs)
        assert err.value.code is ErrorCode.VALIDATION_ERROR
    with pytest.raises(SafeError) as err:
        service.search("serverless", cursor="garbage")
    assert err.value.code is ErrorCode.INVALID_CURSOR


def test_new_post_is_searchable_after_create(repo: InMemoryRepository, clock: FixedClock) -> None:
    post_service(repo, clock).create_root(
        identity(), {"boardId": "RETRO_CORNER", "title": "Zmodem resume tricks",
                     "content": "Crash recovery."}, KEY_A)
    results = SearchService(repo, KEYRING).search("zmodem")["results"]
    assert [r["title"] for r in results] == ["Zmodem resume tricks"]
