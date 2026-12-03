"""Bounded search repository and snapshot cursor (task 5.3).

Design 4.2/4.4 (TERM# keys, AP09, AP24) and 5.1-5.5.
Requirements 5.10, 5.11, 5.12, 5.13, 16.8, 16.9.

Most scenarios run on the in-memory adapter; the DynamoDB path uses botocore
Stubber with dummy credentials so nothing can reach AWS.
"""

from __future__ import annotations

import copy
import dataclasses
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import boto3
import pytest
from boto3.dynamodb.types import TypeSerializer
from botocore.stub import Stubber

from models.entities import PostStatus, create_reply, create_root_post
from models.validation import Board
from repositories.dynamo import (
    SNAPSHOT_MAX,
    DynamoTable,
    SearchReason,
    SnapshotSearch,
    create_dynamo_repository,
)
from repositories.dynamo.search import Candidate, decode_snapshot, encode_snapshot
from repositories.memory import InMemoryRepository, provisional_search_terms
from repositories.ports import BoardRecord, SearchRepository, SearchTerm
from services import tokenize
from services.tokenize import STOP_WORDS, STOP_WORDS_TEXT, query_terms, search_terms
from shared.clock import FixedClock
from shared.cursors import MAX_CURSOR_LENGTH, CursorKeyring
from shared.errors import ErrorCode, SafeError

NOW = "2025-04-01T00:00:00.000Z"
KEYRING = CursorKeyring("k1", {"k1": b"k" * 32})


def _id(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def _ts(n: int) -> str:
    return f"2025-03-10T{n // 3600:02d}:{n // 60 % 60:02d}:{n % 60:02d}.000Z"


def _clock() -> FixedClock:
    return FixedClock(datetime(2025, 4, 1, tzinfo=timezone.utc))


def _repo() -> InMemoryRepository:
    repo = InMemoryRepository()
    for board in Board:
        repo.seed_board(BoardRecord(board, board.value.title(), "d", "active", _ts(0)))
    return repo


def _add_root(repo: InMemoryRepository, n: int, title: str, content: str,
              board: str = "TECH_TALK", created: str | None = None):
    post = create_root_post(post_id=_id(n), board_id=board, user_id="u1", handle="NightOwl_7",
                            title=title, content=content, created_at=created or _ts(n))
    repo.create_root(post, search_terms=search_terms(post.title, post.content), now=NOW)
    return post


def _search(repo, clock=None) -> SnapshotSearch:
    return SnapshotSearch(repo, KEYRING, clock=clock or _clock())


def _set_post(repo: InMemoryRepository, post_id: str, **changes: Any) -> None:
    """Simulate a restore/repair/defect that left a search entry stale."""
    post = repo._posts[post_id]
    status = changes.pop("status", None)
    updated = dataclasses.replace(post, **changes)
    if status is not None:
        object.__setattr__(updated, "status", status)  # a future non-active status
    repo._posts[post_id] = updated


# ----------------------------------------------------------------------------- tokenizer


def test_tokens_apply_nfkc_casefold_stop_words_and_length_bounds() -> None:
    assert tokenize.tokens("ＳＥＲＶＥＲＬＥＳＳ Straße x the AWS-Lambda") == [
        "serverless", "strasse", "aws", "lambda"]
    assert tokenize.tokens("a" * 24 + " " + "b" * 25 + " ok") == ["a" * 24, "ok"]
    assert tokenize.tokens(None) == [] and tokenize.tokens("") == []


def test_stop_words_are_the_documented_fixed_set() -> None:
    assert STOP_WORDS_TEXT == (
        "a an and are as at be but by for from has have i if in is it its of on or so that "
        "the their them then there these they this to was we were what when which who will "
        "with you your")
    assert len(STOP_WORDS) == 44 and all(w == w.casefold() for w in STOP_WORDS)


def test_post_terms_title_first_frequency_then_lexical_and_capped() -> None:
    title = "zeta alpha alpha " + " ".join(f"t{i:02d}" for i in range(10))
    content = "cold cold zeta zeta " + " ".join(f"w{i:02d}" for i in range(40))
    terms = search_terms(title, content)
    tokens = [t.token for t in terms]
    assert len(terms) == 24 and len(set(tokens)) == 24
    # Title: alpha (2), then ties by lexical order; zeta loses the 8-title cap.
    assert tokens[:8] == ["alpha", "t00", "t01", "t02", "t03", "t04", "t05", "t06"]
    # Content: cold (2), zeta (2, re-enters via content rank), then w00...
    assert tokens[8:11] == ["cold", "zeta", "w00"] and tokens[-1] == "w13"
    assert terms[0] == SearchTerm("alpha", 2, 0)
    assert terms[9] == SearchTerm("zeta", 1, 2)
    assert provisional_search_terms is search_terms  # memory adapter uses the shared analyzer


def test_query_terms_keep_first_three_unique_in_query_order() -> None:
    q = query_terms("  Lambda the COLD lambda starts tuning ")
    assert q.terms == ("lambda", "cold", "starts") and q.omitted
    q = query_terms("cold lambda")
    assert q.terms == ("cold", "lambda") and not q.omitted
    assert query_terms("the a of").is_empty
    assert query_terms("x" * 30).is_empty  # overlong token: valid but never indexed


# ----------------------------------------------------------------------------- entries


def test_post_creation_writes_global_and_board_entries_with_frequencies() -> None:
    repo = _repo()
    assert isinstance(repo, SearchRepository)
    post = _add_root(repo, 1, "Lambda cold starts", "cold cold lambda", board="CLOUD_LAB")
    repo.work.reset()
    global_w = repo.query_term("cold")
    board_w = repo.query_term("cold", board_id=Board.CLOUD_LAB)
    assert [e.post_id for e in global_w.entries] == [post.post_id]
    assert board_w.entries == global_w.entries
    entry = global_w.entries[0]
    assert (entry.title_count, entry.content_count, entry.board_id) == (1, 2, Board.CLOUD_LAB)
    assert repo.query_term("cold", board_id=Board.TECH_TALK).entries == ()


# ----------------------------------------------------------------------------- first page


def test_score_and_total_order() -> None:
    repo = _repo()
    a = _add_root(repo, 1, "Lambda cold starts", "cold cold lambda")    # 29 + 30 = 59
    b = _add_root(repo, 2, "Notes on tuning", "lambda cold")            # 21 + 21 = 42
    c = _add_root(repo, 3, "More tuning notes", "cold lambda")          # 42, newer than b
    _add_root(repo, 4, "Only lambda here", "lambda lambda")             # AND excludes it
    repo.work.reset()
    page = _search(repo).search("lambda cold")
    assert [p.post_id for p in page.posts] == [a.post_id, c.post_id, b.post_id]
    assert page.next_cursor is None
    assert (page.partial, page.truncated, page.reason) == (False, False, None)
    assert page.terms == ("lambda", "cold")


def test_first_page_work_is_bounded_and_partial_on_window_bound() -> None:
    repo = _repo()
    for n in range(1, 171):  # 170 posts share every term: windows of 150 are not exhaustive
        _add_root(repo, n, f"Post {n:03d} kiro", "serverless lambda notes")
    repo.work.reset()
    page = _search(repo).search("kiro serverless lambda", page_size=50)
    w = repo.work
    assert w.query == 3 and w.entries_inspected == 450
    assert w.batch_get == 1 and w.batch_get_keys == 50
    assert len(page.posts) == 50
    assert page.partial and page.truncated
    assert page.reason is SearchReason.MULTIPLE_SEARCH_BOUNDS_REACHED
    # Equal scores: newest first.
    assert [p.post_id for p in page.posts[:2]] == [_id(170), _id(169)]


def test_query_term_bound_sets_partial_only() -> None:
    repo = _repo()
    _add_root(repo, 1, "alpha beta gamma", "delta")
    repo.work.reset()
    page = _search(repo).search("alpha beta gamma delta")
    assert repo.work.query == 3  # "delta" is dropped by the three-term bound
    assert page.partial and not page.truncated
    assert page.reason is SearchReason.QUERY_TERM_BOUND_REACHED
    assert [p.post_id for p in page.posts] == [_id(1)]


def test_result_bound_sets_truncated_only() -> None:
    repo = _repo()
    for n in range(1, 71):
        _add_root(repo, n, f"Post {n:03d}", "retro modem")
    repo.work.reset()
    page = _search(repo).search("modem")
    assert not page.partial and page.truncated
    assert page.reason is SearchReason.RESULT_BOUND_REACHED
    assert len(page.posts) == 20 and repo.work.batch_get_keys == 20


def test_no_searchable_terms_returns_empty_page_without_work() -> None:
    repo = _repo()
    _add_root(repo, 1, "Some title", "content")
    repo.work.reset()
    page = _search(repo).search("the of a")
    assert page.posts == () and page.next_cursor is None and page.no_searchable_terms
    assert not page.partial and not page.truncated
    assert repo.work.snapshot() == {k: 0 for k in repo.work.snapshot()}


def test_board_filter_queries_board_partition() -> None:
    repo = _repo()
    tech = _add_root(repo, 1, "modem tips", "x1", board="TECH_TALK")
    _add_root(repo, 2, "modem lore", "x2", board="RETRO_CORNER")
    repo.work.reset()
    page = _search(repo).search("modem", board_id=Board.TECH_TALK)
    assert [p.post_id for p in page.posts] == [tech.post_id]
    assert repo.work.entries_inspected == 1


# ----------------------------------------------------------------------------- snapshot paging


def test_later_pages_repeat_no_term_queries_and_traverse_exactly_once() -> None:
    repo = _repo()
    for n in range(1, 56):
        _add_root(repo, n, f"Post {n:03d}", "retro modem")
    search = _search(repo)
    seen: list[str] = []
    repo.work.reset()
    page = search.search("modem")
    assert repo.work.query == 1
    seen += [p.post_id for p in page.posts]
    pages = 1
    while page.next_cursor is not None:
        assert len(page.next_cursor) < MAX_CURSOR_LENGTH
        repo.work.reset()
        page = search.search("modem", cursor=page.next_cursor)
        assert repo.work.query == 0 and repo.work.entries_inspected == 0
        assert repo.work.batch_get == 1 and repo.work.batch_get_keys <= 20
        seen += [p.post_id for p in page.posts]
        pages += 1
    assert pages == 3
    assert seen == [_id(n) for n in range(55, 0, -1)]


def test_excluded_candidates_still_consume_snapshot_positions() -> None:
    repo = _repo()
    for n in range(1, 11):
        _add_root(repo, n, f"Post {n:03d}", "retro modem")
    search = _search(repo)
    first = search.search("modem", page_size=4)  # snapshot order: 10, 9, ..., 1
    assert [p.post_id for p in first.posts] == [_id(10), _id(9), _id(8), _id(7)]
    _set_post(repo, _id(6), status="hidden")                   # inactive
    _set_post(repo, _id(5), board_id=Board.COMMUNITY)          # wrong board
    _set_post(repo, _id(4), created_at=_ts(0))                 # stale index entry
    del repo._posts[_id(3)]                                     # missing
    _add_root(repo, 99, "Post newer", "retro modem")            # not in the snapshot
    second = search.search("modem", page_size=4, cursor=first.next_cursor)
    assert second.posts == ()                                   # 6, 5, 4, 3 all excluded
    assert second.next_cursor is not None
    third = search.search("modem", page_size=4, cursor=second.next_cursor)
    assert [p.post_id for p in third.posts] == [_id(2), _id(1)]
    assert third.next_cursor is None


def test_flags_are_carried_on_later_pages() -> None:
    repo = _repo()
    for n in range(1, 71):
        _add_root(repo, n, f"Post {n:03d}", "retro modem")
    search = _search(repo)
    first = search.search("modem", page_size=50)
    second = search.search("modem", page_size=50, cursor=first.next_cursor)
    assert len(second.posts) == SNAPSHOT_MAX - 50
    assert second.truncated and second.reason is SearchReason.RESULT_BOUND_REACHED
    assert second.next_cursor is None


def test_cursor_scope_and_expiry() -> None:
    repo = _repo()
    for n in range(1, 31):
        _add_root(repo, n, f"Post {n:03d}", "retro modem cable", board="RETRO_CORNER")
    clock = _clock()
    search = _search(repo, clock)
    cursor = search.search("modem").next_cursor
    assert cursor is not None
    for kwargs in ({"keyword": "cable"}, {"keyword": "modem", "board_id": Board.RETRO_CORNER},
                   {"keyword": "the"}):
        with pytest.raises(SafeError) as err:
            search.search(cursor=cursor, **kwargs)
        assert err.value.code is ErrorCode.INVALID_CURSOR
    assert search.search("MODEM", cursor=cursor).posts  # same normalized query
    clock.advance(minutes=15)
    with pytest.raises(SafeError):
        search.search("modem", cursor=cursor)


def test_page_size_bounds() -> None:
    search = _search(_repo())
    for bad in (0, 51, True):
        with pytest.raises(ValueError):
            search.search("modem", page_size=bad)


def test_full_snapshot_round_trips_and_fits_cursor_limit() -> None:
    import uuid

    candidates = [Candidate(str(uuid.uuid4()), list(Board)[i % 5], 147, _ts(i))
                  for i in range(SNAPSHOT_MAX)]
    assert decode_snapshot(encode_snapshot(candidates)) == candidates
    repo = _repo()
    for n in range(1, 61):
        _add_root(repo, n, f"Post {n:03d}", "retro modem")
    cursor = _search(repo).search("modem", page_size=1).next_cursor
    assert cursor is not None and len(cursor) < MAX_CURSOR_LENGTH


def test_replies_are_searchable_candidates() -> None:
    repo = _repo()
    root = _add_root(repo, 1, "Hardware thread", "intro")
    reply = create_reply(root=root, post_id=_id(2), user_id="u2", handle="ByteMason",
                         content="soldering iron tips", created_at=_ts(2))
    repo.create_reply(reply, search_terms=search_terms(None, reply.content), now=NOW)
    page = _search(repo).search("soldering")
    assert [p.post_id for p in page.posts] == [reply.post_id]
    assert page.posts[0].status is PostStatus.ACTIVE


# ----------------------------------------------------------------------------- DynamoDB (Stubber)

TABLE = "nightline-test-table"
_ser = TypeSerializer()


def _av(item: dict[str, Any]) -> dict[str, Any]:
    return {k: _ser.serialize(v) for k, v in item.items() if v is not None}


@pytest.fixture
def dyn(monkeypatch: pytest.MonkeyPatch):
    missing = str(Path(__file__).with_name("no-such-aws-config"))
    for var in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ENDPOINT_URL",
                "AWS_ENDPOINT_URL_DYNAMODB"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", missing)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", missing)
    client = boto3.client("dynamodb", region_name="us-east-1", aws_access_key_id="testing",
                          aws_secret_access_key="testing", aws_session_token="testing")
    calls: list[tuple[str, dict[str, Any]]] = []
    client.meta.events.register(
        "before-parameter-build.dynamodb",
        lambda params, model, **_: calls.append((model.name, copy.deepcopy(params))))
    stub = Stubber(client)
    repo = create_dynamo_repository(DynamoTable(client, TABLE))
    with stub:
        yield repo, stub, calls
        stub.assert_no_pending_responses()


def _entry_item(token: str, post, title: int, content: int) -> dict[str, Any]:
    return _av({"PK": f"TERM#{token}", "SK": f"{post.created_at}#{post.post_id}",
                "entityType": "SEARCH_ENTRY", "token": token, "postId": post.post_id,
                "boardId": post.board_id.value, "threadId": post.thread_id,
                "createdAt": post.created_at, "titleCount": title, "contentCount": content,
                "searchVersion": 1})


def _post_item(post) -> dict[str, Any]:
    return _av({"PK": f"POST#{post.post_id}", "SK": "META", "kind": post.kind.value,
                "postId": post.post_id, "boardId": post.board_id.value,
                "threadId": post.thread_id, "userId": post.user_id, "handle": post.handle,
                "title": post.title, "content": post.content, "createdAt": post.created_at,
                "updatedAt": post.updated_at, "status": "active"})


def _post(n: int, board: str = "TECH_TALK"):
    return create_root_post(post_id=_id(n), board_id=board, user_id="u1", handle="NightOwl_7",
                            title=f"Lambda {n}", content="cold lambda", created_at=_ts(n))


def test_dynamo_entries_join_post_transaction(dyn) -> None:
    repo, stub, calls = dyn
    post = _post(1)
    terms = [SearchTerm(f"t{i:02d}", 1, 0) for i in range(24)]
    stub.add_response("transact_write_items", {})
    repo.create_root(post, search_terms=terms, now=NOW)
    (name, params), = calls
    assert name == "TransactWriteItems"
    items = params["TransactItems"]
    assert len(items) == 3 + 48  # post, board counters, activity, then 48 entries
    entries = [i["Put"] for i in items[3:]]
    assert [e["Item"]["PK"]["S"] for e in entries[:2]] == ["TERM#t00", "TERM#t00#BOARD#TECH_TALK"]
    assert {e["Item"]["SK"]["S"] for e in entries} == {f"{post.created_at}#{post.post_id}"}
    assert all(e["ConditionExpression"] == "attribute_not_exists(#pk)" for e in entries)
    assert entries[0]["Item"]["titleCount"] == {"N": "1"}
    assert "userId" not in entries[0]["Item"]
    assert repo.work.transact_write == 1


def test_dynamo_search_first_page_and_later_page(dyn) -> None:
    repo, stub, calls = dyn
    posts = [_post(n) for n in (1, 2, 3)]
    # Term "lambda": all three, with a continuation (window bound reached).
    stub.add_response("query", {"Items": [_entry_item("lambda", p, 1, 1) for p in reversed(posts)],
                                "LastEvaluatedKey": {"PK": {"S": "x"}, "SK": {"S": "y"}}})
    # Term "cold": posts 3 and 1 only.
    stub.add_response("query", {"Items": [_entry_item("cold", p, 0, 1) for p in (posts[2], posts[0])]})
    stub.add_response("batch_get_item", {"Responses": {TABLE: [_post_item(posts[2])]}})
    search = SnapshotSearch(repo, KEYRING, clock=_clock())
    page = search.search("lambda cold", page_size=1)
    assert [p.post_id for p in page.posts] == [posts[2].post_id]
    assert page.partial and not page.truncated and page.reason is SearchReason.WORK_BOUND_REACHED
    queries = [p for n, p in calls if n == "Query"]
    assert len(queries) == 2
    for q, token in zip(queries, ("lambda", "cold")):
        assert q["KeyConditionExpression"] == "#pk = :pk"
        assert q["ExpressionAttributeValues"][":pk"] == {"S": f"TERM#{token}"}
        assert q["Limit"] == 150 and q["ScanIndexForward"] is False and "IndexName" not in q
    (bg,) = [p for n, p in calls if n == "BatchGetItem"]
    assert bg["RequestItems"][TABLE]["ConsistentRead"] is True
    assert len(bg["RequestItems"][TABLE]["Keys"]) == 1
    assert repo.work.query == 2 and repo.work.entries_inspected == 5 and repo.work.batch_get == 1

    calls.clear()
    repo.work.reset()
    stub.add_response("batch_get_item", {"Responses": {TABLE: [_post_item(posts[0])]}})
    second = search.search("lambda cold", page_size=1, cursor=page.next_cursor)
    assert [p.post_id for p in second.posts] == [posts[0].post_id]
    assert second.next_cursor is None and second.partial
    assert [n for n, _ in calls] == ["BatchGetItem"]
    assert repo.work.query == 0 and repo.work.batch_get == 1


def test_dynamo_board_scoped_query_key(dyn) -> None:
    repo, stub, calls = dyn
    stub.add_response("query", {"Items": []})
    page = SnapshotSearch(repo, KEYRING, clock=_clock()).search("modem", board_id="RETRO_CORNER")
    assert page.posts == () and page.next_cursor is None and not page.partial
    (name, q), = calls  # no BatchGet for an empty snapshot
    assert q["ExpressionAttributeValues"][":pk"] == {"S": "TERM#modem#BOARD#RETRO_CORNER"}
