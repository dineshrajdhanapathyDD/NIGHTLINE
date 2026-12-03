"""Unit tests for entity models, validators, and public serializers (task 3.1).

Requirements: 2.3, 5.3, 5.4, 5.6, 6.3, 16.2, 16.3.
"""

import dataclasses

import pytest

from models.entities import Post, PostKind, create_reply, create_root_post
from models.public import PUBLIC_POST_FIELDS, public_post, public_posts
from models.validation import (
    BOARDS_PAGE,
    REPLIES_PAGE,
    ROOTS_PAGE,
    SEARCH_PAGE,
    Board,
    handle_key,
    validate_board,
    validate_content,
    validate_handle,
    validate_keyword,
    validate_page_limit,
    validate_question,
    validate_report_reason,
    validate_title,
)
from shared.errors import ErrorCode, SafeError

ROOT_ID = "11111111-1111-4111-8111-111111111111"
REPLY_ID = "22222222-2222-4222-8222-222222222222"
REPLY2_ID = "33333333-3333-4333-8333-333333333333"
T0 = "2025-01-01T00:00:00Z"
T1 = "2025-01-01T00:05:00.123Z"


def _validation_field(exc_info) -> str:
    err = exc_info.value
    assert err.code is ErrorCode.VALIDATION_ERROR
    assert err.status == 400
    assert err.fields
    return next(iter(err.fields))


def _root(**overrides) -> Post:
    args = dict(
        post_id=ROOT_ID, board_id="TECH_TALK", user_id="user-1", handle="Neo_42",
        title="  Hello BBS  ", content="  first post  ", created_at=T0,
    )
    args.update(overrides)
    return create_root_post(**args)


# --- validators ---------------------------------------------------------------

@pytest.mark.parametrize("handle", ["abc", "A1_", "9-z", "a" * 20, "Zed-_09"])
def test_valid_handles(handle):
    assert validate_handle(handle) == handle


@pytest.mark.parametrize("handle", ["ab", "a" * 21, "_abc", "-abc", "ab c", "abç", " abc", "", 123])
def test_invalid_handles(handle):
    with pytest.raises(SafeError) as exc:
        validate_handle(handle)
    assert _validation_field(exc) == "handle"


def test_handle_key_is_case_insensitive():
    assert handle_key("NeoUser") == handle_key("neouser") == "neouser"


def test_board_enum():
    assert {b.value for b in Board} == {"TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"}
    assert validate_board("CLOUD_LAB") is Board.CLOUD_LAB
    for bad in ("tech_talk", "GENERAL", "", None):
        with pytest.raises(SafeError) as exc:
            validate_board(bad)
        assert _validation_field(exc) == "boardId"


@pytest.mark.parametrize(
    "validator,field,lo,hi",
    [
        (validate_title, "title", 3, 120),
        (validate_content, "content", 1, 5_000),
        (validate_report_reason, "reason", 10, 500),
        (validate_question, "question", 1, 1_000),
        (validate_keyword, "q", 2, 100),
    ],
)
def test_trimmed_length_bounds(validator, field, lo, hi):
    assert validator("  " + "x" * lo + "\n") == "x" * lo
    assert validator("é" * hi) == "é" * hi  # multibyte counts by character
    for bad in ("x" * (lo - 1), "x" * (hi + 1), " " * (lo + 2), None):
        with pytest.raises(SafeError) as exc:
            validator(bad)
        assert _validation_field(exc) == field


@pytest.mark.parametrize(
    "limits,default,maximum",
    [(BOARDS_PAGE, 20, 50), (ROOTS_PAGE, 20, 50), (REPLIES_PAGE, 50, 100), (SEARCH_PAGE, 20, 50)],
)
def test_page_limits(limits, default, maximum):
    assert validate_page_limit(None, limits) == default
    assert validate_page_limit(1, limits) == 1
    assert validate_page_limit(str(maximum), limits) == maximum
    for bad in (0, maximum + 1, "-1", "1.5", "abc", "", True, 3.0):
        with pytest.raises(SafeError) as exc:
            validate_page_limit(bad, limits)
        assert _validation_field(exc) == "limit"


# --- entities -----------------------------------------------------------------

def test_root_post_invariants():
    root = _root()
    assert root.kind is PostKind.ROOT
    assert root.thread_id == root.post_id == ROOT_ID
    assert root.title == "Hello BBS"
    assert root.content == "first post"
    assert root.created_at == root.updated_at == T0
    assert not hasattr(root, "parent_reply_id")


@pytest.mark.parametrize(
    "override,field",
    [
        ({"title": "ab"}, "title"),
        ({"content": "   "}, "content"),
        ({"board_id": "NOPE"}, "boardId"),
        ({"handle": "x"}, "handle"),
        ({"post_id": "not-an-id"}, "postId"),
        ({"created_at": "2025-01-01 00:00:00"}, "createdAt"),
    ],
)
def test_root_post_rejects_invalid_input(override, field):
    with pytest.raises(SafeError) as exc:
        _root(**override)
    assert _validation_field(exc) == field


def test_reply_invariants_copy_root_board_and_thread():
    root = _root(board_id="RETRO_CORNER")
    reply = create_reply(root=root, post_id=REPLY_ID, user_id="user-2", handle="trinity",
                         content=" hi ", created_at=T1)
    assert reply.kind is PostKind.REPLY
    assert reply.thread_id == ROOT_ID
    assert reply.board_id is Board.RETRO_CORNER
    assert reply.title is None
    assert reply.content == "hi"
    assert not hasattr(reply, "parent_reply_id")


def test_reply_to_reply_is_rejected_with_thread_guidance():
    root = _root()
    reply = create_reply(root=root, post_id=REPLY_ID, user_id="u2", handle="trinity",
                         content="hi", created_at=T1)
    with pytest.raises(SafeError) as exc:
        create_reply(root=reply, post_id=REPLY2_ID, user_id="u3", handle="morpheus",
                     content="nested", created_at=T1)
    assert exc.value.code is ErrorCode.ROOT_POST_REQUIRED
    assert exc.value.status == 400
    assert ROOT_ID in exc.value.fields["postId"]


def test_direct_construction_enforces_invariants():
    root = _root()
    with pytest.raises(ValueError):
        dataclasses.replace(root, thread_id=REPLY_ID)
    with pytest.raises(ValueError):
        dataclasses.replace(root, title=None)
    reply = create_reply(root=root, post_id=REPLY_ID, user_id="u2", handle="trinity",
                         content="hi", created_at=T1)
    with pytest.raises(ValueError):
        dataclasses.replace(reply, title="not allowed")
    with pytest.raises(ValueError):
        dataclasses.replace(reply, thread_id=REPLY_ID)


# --- public serializers -------------------------------------------------------

def test_public_post_is_allowlisted():
    root = _root()
    reply = create_reply(root=root, post_id=REPLY_ID, user_id="secret-user", handle="trinity",
                         content="hi", created_at=T1)
    for post in (root, reply):
        body = public_post(post)
        assert tuple(body) == PUBLIC_POST_FIELDS
        assert "userId" not in body and "user_id" not in body
        assert "threadTitle" not in body and "thread_title" not in body
        assert post.user_id not in body.values()
        assert body["status"] == "active"
    assert public_post(root)["threadId"] == public_post(root)["postId"]
    assert public_post(reply)["title"] is None
    assert public_post(reply)["boardId"] == "TECH_TALK"
    assert public_posts([root, reply]) == [public_post(root), public_post(reply)]


def test_public_post_returns_new_object():
    root = _root()
    body = public_post(root)
    body["content"] = "mutated"
    assert root.content == "first post"
    assert public_post(root) is not public_post(root)
