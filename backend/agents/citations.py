"""Grounding set, citation validator, and answer post-processing (design 10.5, 11.2).

The model can only *propose* citations. ``validate_citations`` keeps a proposal
only when its ``postId`` (or root ``threadId``) is a record retrieved for the
current request. It then rebuilds the citation from stored values: ``boardId``
and the root ``threadId`` come from the grounding entry, never from the model,
and the label is plain text derived from the stored title. Invented, malformed,
or duplicate IDs are dropped, and at most five citations are kept in proposal
order.

The validator accepts any grounding mapping of ``postId -> entry`` where an
entry exposes ``boardId``, ``threadId`` and ``title`` either as mapping keys or
attributes, so the planner module's grounding type works without an import.

``enforce_answer_limits`` strips control characters and caps an answer at 180
words. ``label_advisory`` prefixes moderation output with the exact label
``AI recommendation - human review required``.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Iterable, Iterator, Mapping, Sequence

from models.validation import PUBLIC_ID_PATTERN, Board

ADVISORY_LABEL = "AI recommendation - human review required"
MAX_CITATIONS = 5
MAX_ANSWER_WORDS = 180
LABEL_MAX_CHARS = 80

_ELLIPSIS = "..."
_BOARD_IDS = frozenset(b.value for b in Board)
# Post collections inside tool results (community_tools envelopes).
_POST_LIST_KEYS = ("results", "posts", "replies", "recentRoots")


# --------------------------------------------------------------------------- text safety


def _is_unsafe_char(ch: str) -> bool:
    """Control, format (bidi overrides, zero-width), surrogate, and private-use characters."""
    return unicodedata.category(ch) in {"Cc", "Cf", "Cs", "Co"}


def clean_text(value: Any, *, keep_newlines: bool = False) -> str:
    """Plain text with unsafe characters removed and whitespace collapsed."""
    text = "" if value is None else str(value)
    if keep_newlines:
        lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        cleaned = (" ".join("".join(" " if _is_unsafe_char(c) else c for c in line).split())
                   for line in lines)
        return re.sub(r"\n{3,}", "\n\n", "\n".join(cleaned)).strip()
    return " ".join("".join(" " if _is_unsafe_char(c) else c for c in text).split())


def _truncate(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit - len(_ELLIPSIS)].rstrip() + _ELLIPSIS


# --------------------------------------------------------------------------- grounding set


@dataclass(frozen=True)
class GroundingEntry:
    postId: str
    boardId: str
    threadId: str
    title: str | None = None
    handle: str | None = None

    @property
    def is_root(self) -> bool:
        return self.postId == self.threadId


def _norm_id(value: Any) -> str | None:
    if isinstance(value, str) and PUBLIC_ID_PATTERN.fullmatch(value):
        return value.lower()
    return None


class GroundingSet(Mapping[str, GroundingEntry]):
    """Posts and boards actually retrieved through validated tools in one request."""

    def __init__(self) -> None:
        self._posts: dict[str, GroundingEntry] = {}
        self._boards: set[str] = set()

    # Mapping protocol: postId -> entry
    def __getitem__(self, post_id: str) -> GroundingEntry:
        return self._posts[post_id]

    def __iter__(self) -> Iterator[str]:
        return iter(self._posts)

    def __len__(self) -> int:
        return len(self._posts)

    @property
    def board_ids(self) -> frozenset[str]:
        return frozenset(self._boards)

    @classmethod
    def from_tool_results(cls, results: Iterable[Mapping[str, Any]]) -> "GroundingSet":
        grounding = cls()
        for result in results:
            grounding.add_tool_result(result)
        return grounding

    def add_post(self, item: Mapping[str, Any]) -> None:
        post_id = _norm_id(item.get("postId"))
        thread_id = _norm_id(item.get("threadId"))
        board_id = item.get("boardId")
        if post_id is None or thread_id is None or board_id not in _BOARD_IDS:
            return
        if post_id in self._posts:  # first retrieval wins; later copies are ignored
            return
        title = item.get("title")
        handle = item.get("handle")
        self._posts[post_id] = GroundingEntry(
            postId=post_id, boardId=board_id, threadId=thread_id,
            title=title if isinstance(title, str) else None,
            handle=handle if isinstance(handle, str) else None)
        self._boards.add(board_id)

    def add_tool_result(self, result: Mapping[str, Any]) -> None:
        if not isinstance(result, Mapping):
            return
        root = result.get("root")
        if isinstance(root, Mapping):
            self.add_post(root)
        for key in _POST_LIST_KEYS:
            items = result.get(key)
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, Mapping):
                        self.add_post(item)
        board = result.get("board")
        if isinstance(board, Mapping) and board.get("boardId") in _BOARD_IDS:
            self._boards.add(board["boardId"])
        boards = result.get("boards")
        if isinstance(boards, list):
            for b in boards:
                if isinstance(b, Mapping) and b.get("boardId") in _BOARD_IDS:
                    self._boards.add(b["boardId"])


# --------------------------------------------------------------------------- validation


def _field(entry: Any, name: str) -> Any:
    if isinstance(entry, Mapping):
        return entry.get(name)
    return getattr(entry, name, None)


def _lookup(grounding: Mapping[str, Any], post_id: str) -> Any:
    entry = grounding.get(post_id)
    if entry is None:  # tolerate a grounding mapping keyed with original case
        for key, value in grounding.items():
            if isinstance(key, str) and key.lower() == post_id:
                return value
    return entry


def _label(entry: Any, grounding: Mapping[str, Any], board_id: str, thread_id: str,
           post_id: str) -> str:
    title = clean_text(_field(entry, "title"))
    if title:
        text = title
    else:
        root = _lookup(grounding, thread_id) if thread_id != post_id else None
        root_title = clean_text(_field(root, "title")) if root is not None else ""
        text = f"Re: {root_title}" if root_title else f"Reply in {board_id}"
    return _truncate(text, LABEL_MAX_CHARS)


def _proposed_ids(proposal: Any) -> tuple[str | None, str | None]:
    if isinstance(proposal, str):
        return _norm_id(proposal), None
    if isinstance(proposal, Mapping):
        return _norm_id(proposal.get("postId")), _norm_id(proposal.get("threadId"))
    return None, None


def validate_citations(proposals: Sequence[Any] | None, grounding: Mapping[str, Any], *,
                       limit: int = MAX_CITATIONS) -> list[dict[str, str]]:
    """Resolve model-proposed citations against the request's grounding set.

    A proposal is a ``postId`` string or a mapping with ``postId`` and/or
    ``threadId``. Unknown, malformed, or duplicate IDs are dropped. Output values
    always come from the stored grounding entry.
    """
    if not proposals or limit <= 0:
        return []
    citations: list[dict[str, str]] = []
    seen: set[str] = set()
    for proposal in proposals:
        post_id, thread_id = _proposed_ids(proposal)
        target = post_id or thread_id
        if target is None:
            continue
        entry = _lookup(grounding, target)
        if entry is None:
            continue
        stored_post = _norm_id(_field(entry, "postId")) or target
        stored_thread = _norm_id(_field(entry, "threadId"))
        board_id = _field(entry, "boardId")
        if stored_thread is None or board_id not in _BOARD_IDS:
            continue
        if post_id is None and stored_post != stored_thread:
            continue  # a bare threadId must name a root post
        if stored_post in seen:
            continue
        seen.add(stored_post)
        citations.append({
            "boardId": board_id,
            "threadId": stored_thread,
            "postId": stored_post,
            "label": _label(entry, grounding, board_id, stored_thread, stored_post),
        })
        if len(citations) >= limit:
            break
    return citations


# --------------------------------------------------------------------------- answer output


def word_count(text: str) -> int:
    return len(text.split())


def enforce_answer_limits(text: Any, *, max_words: int = MAX_ANSWER_WORDS) -> str:
    """Plain-text answer with unsafe characters removed and at most ``max_words`` words."""
    cleaned = clean_text(text, keep_newlines=True)
    if word_count(cleaned) <= max_words:
        return cleaned
    # Rebuild from tokens so line breaks before the cut survive.
    out: list[str] = []
    words = 0
    for token in re.split(r"(\s+)", cleaned):
        if not token:
            continue
        if token.isspace():
            out.append(token)
            continue
        if words == max_words:
            break
        out.append(token)
        words += 1
    return "".join(out).rstrip().rstrip(",;:") + _ELLIPSIS


def label_advisory(rationale: Any, *, max_words: int = MAX_ANSWER_WORDS) -> str:
    """Advisory moderation output, always starting with the exact advisory label."""
    body = clean_text(rationale, keep_newlines=True)
    if body.startswith(ADVISORY_LABEL):
        body = body[len(ADVISORY_LABEL):].lstrip(" :-\n")
    if not body:
        return ADVISORY_LABEL
    label_words = word_count(ADVISORY_LABEL)
    body = enforce_answer_limits(body, max_words=max(1, max_words - label_words))
    return f"{ADVISORY_LABEL}: {body}"
