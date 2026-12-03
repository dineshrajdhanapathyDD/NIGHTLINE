"""Validate the deterministic sample-data fixtures (Requirements 4.1, 4.3, 4.4, 15.3).

Fixtures are loaded with the standard library only so the check has no
dependency on application code.
"""

import json
import re
from datetime import datetime
from pathlib import Path

SAMPLE_DATA_DIR = Path(__file__).resolve().parents[3] / "sample-data"

BOARD_IDS = ["TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"]
HANDLE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# Fixed-width RFC 3339 UTC with milliseconds, so lexical order is chronological.
TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
BOARD_FIELDS = {"boardId", "name", "description", "status", "createdAt"}
POST_FIELDS = {
    "postId", "boardId", "threadId", "kind", "handle", "title",
    "content", "createdAt", "updatedAt", "status",
}


def _seed_id(n):
    return f"5eed0000-0000-4000-8000-{n:012d}"


# Stable seed identity: root postId -> (boardId, reply seed numbers).
# Changing this map means re-seeding is no longer idempotent by stable ID.
_THREADS = {
    1: ("TECH_TALK", [2, 3]),
    4: ("TECH_TALK", [5, 29]),
    6: ("CLOUD_LAB", [7, 8]),
    9: ("CLOUD_LAB", [10]),
    11: ("CLOUD_LAB", [12]),
    13: ("AI_FRONTIER", [14, 15]),
    16: ("AI_FRONTIER", [17]),
    18: ("RETRO_CORNER", [19, 20]),
    21: ("RETRO_CORNER", [22]),
    23: ("COMMUNITY", [24, 25, 26]),
    27: ("COMMUNITY", [28]),
}
EXPECTED_POSTS = {}  # postId -> (boardId, threadId)
for _root, (_board, _replies) in _THREADS.items():
    for _n in [_root, *_replies]:
        EXPECTED_POSTS[_seed_id(_n)] = (_board, _seed_id(_root))


def _load(name):
    with (SAMPLE_DATA_DIR / name).open(encoding="utf-8") as fh:
        return json.load(fh)


def _boards():
    return _load("boards.json")["boards"]


def _posts():
    return _load("discussions.json")["posts"]


def _ts(value):
    assert TIMESTAMP_RE.match(value), value
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def test_five_boards_with_stable_ids_and_metadata():
    boards = _boards()
    assert [b["boardId"] for b in boards] == BOARD_IDS
    for board in boards:
        assert set(board) == BOARD_FIELDS
        assert board["status"] == "active"
        assert board["name"].strip() and board["description"].strip()
        _ts(board["createdAt"])


def test_post_ids_are_stable_and_unique():
    posts = _posts()
    ids = [p["postId"] for p in posts]
    assert len(ids) == len(set(ids))
    assert all(UUID_RE.match(i) for i in ids)
    actual = {p["postId"]: (p["boardId"], p["threadId"]) for p in posts}
    assert actual == EXPECTED_POSTS


def test_root_and_reply_invariants():
    posts = _posts()
    by_id = {p["postId"]: p for p in posts}
    board_created = {b["boardId"]: _ts(b["createdAt"]) for b in _boards()}
    for post in posts:
        assert set(post) == POST_FIELDS, post["postId"]
        assert post["boardId"] in BOARD_IDS
        assert post["status"] == "active"
        assert HANDLE_RE.match(post["handle"]), post["handle"]
        content = post["content"]
        assert content == content.strip() and 1 <= len(content) <= 5000
        created = _ts(post["createdAt"])
        assert post["updatedAt"] == post["createdAt"]
        assert created > board_created[post["boardId"]]
        if post["kind"] == "root":
            assert post["threadId"] == post["postId"]
            title = post["title"]
            assert isinstance(title, str) and title == title.strip()
            assert 3 <= len(title) <= 120
        else:
            assert post["kind"] == "reply"
            root = by_id[post["threadId"]]
            # Replies attach directly to a root: no reply-to-reply.
            assert root["kind"] == "root"
            assert post["boardId"] == root["boardId"]
            assert post["title"] is None
            assert created > _ts(root["createdAt"])


def test_seed_coverage_counts_handles_and_seven_days():
    posts = _posts()
    for board_id in BOARD_IDS:
        kinds = [p["kind"] for p in posts if p["boardId"] == board_id]
        assert kinds.count("root") >= 2, board_id
        assert kinds.count("reply") >= 2, board_id
    handles = {p["handle"].lower() for p in posts}
    assert len(handles) >= 6
    days = {_ts(p["createdAt"]).date() for p in posts}
    assert len(days) == 7
    assert (max(days) - min(days)).days == 6


def test_serverless_discussion_present_for_sysop_demo():
    posts = _posts()
    hits = [p for p in posts if "serverless" in (p["title"] or "").lower()
            or "serverless" in p["content"].lower()]
    assert any(p["kind"] == "root" and p["boardId"] == "CLOUD_LAB" for p in hits)
    assert len({p["boardId"] for p in hits}) >= 2
