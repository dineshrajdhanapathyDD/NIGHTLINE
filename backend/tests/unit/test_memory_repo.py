"""In-memory repository adapter (design 3.4, 4.4, 4.5; Requirements 15.7, 16.1, 16.4)."""

from __future__ import annotations

import pytest

from models.entities import create_reply, create_root_post
from models.validation import Board
from repositories.memory import InMemoryRepository, provisional_search_terms, seed_sample_data
from repositories.ports import (
    BoardRecord,
    BoardRepository,
    Checkpoint,
    ConditionFailedError,
    ConditionReason,
    HandleReservation,
    IdempotencyRepository,
    IdempotencyScope,
    MaintenanceRepository,
    PagePosition,
    PostRepository,
    RateRepository,
    SearchRepository,
    SearchTerm,
    SessionRecord,
    SessionRepository,
    StatusRepository,
    UserRecord,
    fixed_window_start,
    new_idempotency_record,
)

NOW = "2025-04-01T00:00:00.000Z"
LATER = "2025-04-02T00:00:00.001Z"


def _id(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def _ts(seconds: int) -> str:
    return f"2025-03-10T00:{seconds // 60:02d}:{seconds % 60:02d}.000Z"


def _empty_repo() -> InMemoryRepository:
    repo = InMemoryRepository()
    for board in Board:
        repo.seed_board(BoardRecord(board, board.value.title(), "d", "active", "2025-03-01T00:00:00.000Z"))
    return repo


def _root(n: int, created: str, board: str = "TECH_TALK"):
    return create_root_post(post_id=_id(n), board_id=board, user_id="u1", handle="NightOwl_7",
                            title=f"Thread {n}", content="serverless notes", created_at=created)


def _reply(root, n: int, created: str):
    return create_reply(root=root, post_id=_id(n), user_id="u2", handle="ByteMason",
                        content="reply text", created_at=created)


def test_adapter_implements_every_port():
    repo = InMemoryRepository()
    for port in (SessionRepository, BoardRepository, PostRepository, SearchRepository,
                 StatusRepository, IdempotencyRepository, RateRepository, MaintenanceRepository):
        assert isinstance(repo, port), port.__name__
    assert not any("scan" in name.lower() for name in dir(repo))


def test_seed_from_fixtures_is_idempotent_and_counts_match():
    repo = InMemoryRepository()
    first = seed_sample_data(repo, now=NOW)
    assert (first.boards_created, first.posts_created) == (5, 29)
    second = seed_sample_data(repo, now=NOW)
    assert (second.boards_created, second.posts_created) == (0, 0)
    assert (second.boards_skipped, second.posts_skipped) == (5, 29)
    counters = repo.get_board_counters(list(Board))
    assert sum(c.thread_count for c in counters.values()) == 11
    assert sum(c.message_count for c in counters.values()) == 29
    assert counters[Board.COMMUNITY].thread_count == 2
    assert counters[Board.COMMUNITY].message_count == 6
    assert repo.get_post(_seed(2)).thread_id == _seed(1)


def _seed(n: int) -> str:
    return f"5eed0000-0000-4000-8000-{n:012d}"


def test_board_roots_newest_first_with_postid_tiebreak_and_position_paging():
    repo = _empty_repo()
    for n, created in [(1, _ts(1)), (2, _ts(2)), (3, _ts(2)), (4, _ts(3)), (5, _ts(0))]:
        repo.create_root(_root(n, created), now=NOW)
    repo.create_root(_root(9, _ts(5), board="CLOUD_LAB"), now=NOW)
    repo.work.reset()

    page = repo.list_board_roots(Board.TECH_TALK, limit=2)
    assert [p.post_id for p in page.posts] == [_id(4), _id(3)]
    assert repo.work.query == 1 and repo.work.batch_get == 1 and repo.work.batch_get_keys == 2
    page2 = repo.list_board_roots(Board.TECH_TALK, limit=2,
                                  after=PagePosition.from_cursor(page.next_position.to_cursor()))
    assert [p.post_id for p in page2.posts] == [_id(2), _id(1)]
    page3 = repo.list_board_roots(Board.TECH_TALK, limit=2, after=page2.next_position)
    assert [p.post_id for p in page3.posts] == [_id(5)]
    assert page3.next_position is None


def test_replies_oldest_first_and_only_from_their_thread():
    repo = _empty_repo()
    root, other = _root(1, _ts(0)), _root(2, _ts(0))
    repo.create_root(root, now=NOW)
    repo.create_root(other, now=NOW)
    for n, created in [(12, _ts(5)), (11, _ts(5)), (10, _ts(9)), (13, _ts(1))]:
        repo.create_reply(_reply(root, n, created), now=NOW)
    repo.create_reply(_reply(other, 20, _ts(2)), now=NOW)

    page = repo.list_thread_replies(root.post_id, limit=3)
    assert [p.post_id for p in page.posts] == [_id(13), _id(11), _id(12)]
    rest = repo.list_thread_replies(root.post_id, limit=3, after=page.next_position)
    assert [p.post_id for p in rest.posts] == [_id(10)] and rest.next_position is None
    assert [p.post_id for p in repo.list_board_roots(Board.TECH_TALK, limit=50).posts] == [_id(2), _id(1)]


@pytest.mark.parametrize("call", [
    lambda r: r.list_board_roots(Board.TECH_TALK, limit=51),
    lambda r: r.list_board_roots(Board.TECH_TALK, limit=0),
    lambda r: r.list_thread_replies(_id(1), limit=101),
    lambda r: r.latest_activity(Board.TECH_TALK, limit=21),
    lambda r: r.query_term("x", limit=151),
    lambda r: r.batch_get_posts([_id(n) for n in range(101)]),
])
def test_page_and_batch_limits_are_enforced(call):
    with pytest.raises(ValueError):
        call(InMemoryRepository())


def test_root_and_reply_creation_update_counters_and_activity():
    repo = _empty_repo()
    root = _root(1, _ts(1))
    repo.create_root(root, now=NOW)
    repo.create_reply(_reply(root, 2, _ts(4)), now=NOW)
    board = repo.get_board(Board.TECH_TALK)
    assert (board.thread_count, board.message_count) == (1, 2)
    latest = repo.latest_activity(Board.TECH_TALK, limit=5)
    assert [(a.post_id, a.kind.value, a.thread_title) for a in latest] == [
        (_id(2), "reply", "Thread 1"), (_id(1), "root", "Thread 1")]
    assert repo.latest_activity(Board.CLOUD_LAB) == []


def test_conditional_post_writes_fail_without_partial_writes():
    repo = _empty_repo()
    root = _root(1, _ts(1))
    repo.create_root(root, now=NOW)
    with pytest.raises(ConditionFailedError) as exc:
        repo.create_root(root, now=NOW)
    assert exc.value.reason is ConditionReason.POST_EXISTS

    missing_root = _root(7, _ts(2))
    with pytest.raises(ConditionFailedError) as exc:
        repo.create_reply(_reply(missing_root, 8, _ts(3)), now=NOW)
    assert exc.value.reason is ConditionReason.ROOT_NOT_ACTIVE

    no_board = InMemoryRepository()
    with pytest.raises(ConditionFailedError) as exc:
        no_board.create_root(_root(3, _ts(1)), now=NOW)
    assert exc.value.reason is ConditionReason.BOARD_NOT_ACTIVE
    assert no_board.get_post(_id(3)) is None

    board = repo.get_board(Board.TECH_TALK)
    assert (board.thread_count, board.message_count) == (1, 1)
    assert repo.get_post(_id(8)) is None and len(repo.latest_activity(Board.TECH_TALK, 20)) == 1


def test_idempotency_record_written_atomically_with_post_and_expires_after_24h():
    repo = _empty_repo()
    scope = IdempotencyScope("u1", "create_root", "key-1")
    record = new_idempotency_record(scope, request_hash="h1", response_status=201,
                                    response_body={"postId": _id(1)}, created_at=NOW)
    assert record.expires_at == "2025-04-02T00:00:00.000Z"
    repo.create_root(_root(1, _ts(1)), idempotency=record, now=NOW)
    assert repo.get(scope) == record

    # Same scope, different post: rejected before any write.
    with pytest.raises(ConditionFailedError) as exc:
        repo.create_root(_root(2, _ts(2)), idempotency=record, now=NOW)
    assert exc.value.reason is ConditionReason.IDEMPOTENCY_EXISTS
    assert repo.get_post(_id(2)) is None

    # Scope is actor + operation + key.
    other_actor = new_idempotency_record(IdempotencyScope("u2", "create_root", "key-1"),
                                         request_hash="h1", response_status=201,
                                         response_body={}, created_at=NOW)
    repo.put_if_absent(other_actor, now=NOW)

    # After 24 hours the stale record no longer blocks a new one.
    renewed = new_idempotency_record(scope, request_hash="h2", response_status=201,
                                     response_body={}, created_at=LATER)
    repo.put_if_absent(renewed, now=LATER)
    assert repo.get(scope).request_hash == "h2"


def _session_set(sid: str, uid: str, handle: str, expires: str = LATER):
    user = UserRecord(uid, handle, "guest", "active", NOW, NOW)
    reservation = HandleReservation(handle.lower(), "guest", sid, expires)
    session = SessionRecord(sid, uid, "hash", NOW, expires, "guest")
    return user, reservation, session


def test_session_creation_reserves_handle_case_insensitively_and_logout_is_owner_scoped():
    repo = InMemoryRepository()
    repo.create_session(*_session_set("s1", "u1", "Night_Owl"), now=NOW)
    assert repo.get_session("s1").user_id == "u1"

    with pytest.raises(ConditionFailedError) as exc:
        repo.create_session(*_session_set("s2", "u2", "night_owl"), now=NOW)
    assert exc.value.reason is ConditionReason.HANDLE_RESERVED
    assert repo.get_user("u2") is None and repo.get_session("s2") is None

    with pytest.raises(ConditionFailedError):
        repo.delete_session("s1", user_id="u2")
    assert repo.delete_session("s1", user_id="u1", release_handle="night_owl") is True
    assert repo.get_session("s1") is None and repo.get_reservation("night_owl") is None
    assert repo.delete_session("s1", user_id="u1") is False


def test_expired_handle_reservation_can_be_reclaimed_but_not_by_old_session():
    repo = InMemoryRepository()
    repo.create_session(*_session_set("s1", "u1", "Ghost_1", expires=NOW), now=NOW)
    repo.create_session(*_session_set("s2", "u2", "ghost_1"), now=LATER)
    assert repo.get_reservation("ghost_1").owner_session_id == "s2"
    with pytest.raises(ConditionFailedError) as exc:
        repo.delete_session("s1", user_id="u1", release_handle="ghost_1")
    assert exc.value.reason is ConditionReason.NOT_OWNER
    assert repo.get_session("s1") is not None


def test_fixed_window_rate_counters():
    repo = InMemoryRepository()
    window = fixed_window_start(1_000_065, 60)
    assert window == 1_000_020
    assert [repo.increment("s1", "post", window, expires_at_epoch=window + 120) for _ in range(3)] == [1, 2, 3]
    assert repo.increment("s1", "post", window + 60, expires_at_epoch=window + 180) == 1
    assert repo.increment("s1", "search", window, expires_at_epoch=window + 120) == 1


def test_search_term_query_is_bounded_and_board_scoped():
    repo = _empty_repo()
    terms = [SearchTerm("serverless", 0, 1)]
    for n in range(1, 6):
        repo.create_root(_root(n, _ts(n), board="CLOUD_LAB" if n % 2 else "TECH_TALK"),
                         search_terms=terms, now=NOW)
    repo.work.reset()

    window = repo.query_term("serverless", limit=3)
    assert [e.post_id for e in window.entries] == [_id(5), _id(4), _id(3)] and window.has_more
    scoped = repo.query_term("serverless", board_id=Board.TECH_TALK)
    assert [e.post_id for e in scoped.entries] == [_id(4), _id(2)] and not scoped.has_more
    assert repo.query_term("absent").entries == ()
    assert repo.work.query == 3 and repo.work.entries_inspected == 5 and repo.work.batch_get == 0

    with pytest.raises(ValueError):
        repo.create_root(_root(9, _ts(9)), search_terms=[SearchTerm(f"t{i}", 1, 0) for i in range(25)], now=NOW)


def test_seeded_search_finds_serverless_across_boards():
    repo = InMemoryRepository.from_sample_data()
    assert repo.work.snapshot() == {k: 0 for k in repo.work.snapshot()}
    window = repo.query_term("serverless")
    boards = {e.board_id for e in window.entries}
    assert Board.CLOUD_LAB in boards and len(boards) >= 2
    hydrated = repo.batch_get_posts([e.post_id for e in window.entries])
    assert set(hydrated) == {e.post_id for e in window.entries}


def test_status_counters_missing_board_is_none_not_zero_and_ai_health():
    repo = InMemoryRepository()
    repo.seed_board(BoardRecord(Board.TECH_TALK, "Tech", "d", "active", NOW))
    counters = repo.get_board_counters([Board.TECH_TALK, Board.CLOUD_LAB])
    assert counters[Board.TECH_TALK].thread_count == 0 and counters[Board.CLOUD_LAB] is None
    assert repo.work.batch_get == 1
    assert repo.get_ai_health() is None


def test_maintenance_counter_repair_and_checkpoint_are_version_conditioned():
    repo = _empty_repo()
    with pytest.raises(ConditionFailedError):
        repo.repair_board_counters(Board.TECH_TALK, thread_count=1, message_count=1, expected_version=5)
    repo.repair_board_counters(Board.TECH_TALK, thread_count=2, message_count=3, expected_version=0)
    assert repo.get_board(Board.TECH_TALK).counter_version == 1

    saved = repo.put_checkpoint(Checkpoint("reconcile", [0, "a"], NOW), expected_version=None)
    assert saved.version == 1
    with pytest.raises(ConditionFailedError):
        repo.put_checkpoint(Checkpoint("reconcile", [1], NOW), expected_version=None)
    assert repo.put_checkpoint(Checkpoint("reconcile", [1], NOW), expected_version=1).version == 2


def test_provisional_terms_follow_selection_rules():
    terms = provisional_search_terms("Serverless cold starts", "the cold cold path " + " ".join(
        f"w{i:02d}" for i in range(40)))
    tokens = [t.token for t in terms]
    assert tokens[:3] == ["cold", "serverless", "starts"]
    assert len(tokens) == 24 and "the" not in tokens
    assert terms[0] == SearchTerm("cold", 1, 2)
