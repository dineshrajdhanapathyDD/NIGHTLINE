"""Deterministic Sysop fallback engine (design 10.5, 12.1, 12.2; Requirements 7.4, 7.5,
7.11, 8.5-8.8).

``FallbackPlanner`` implements ``AnswerPlanner`` without a model. A fixed,
rule-based classifier over the normalized question and explicit context picks
one intent, a bounded retrieval plan runs through ``CommunityTools.call`` under
the request's ``ToolBudget``, and an extractive template builds the answer from
retrieved fields only.

| Intent              | Retrieval (after ``list_boards``)                    |
|---------------------|------------------------------------------------------|
| moderation advice   | ``get_thread`` (threadId context) or ``search_posts``|
| thread help         | ``get_thread`` (root + 20 replies)                   |
| board guidance      | board activity via ``get_recent_posts`` (limit 1)    |
| board summary       | ``summarize_board`` (10 roots)                       |
| topic discovery     | ``search_posts`` (bounded, 10)                       |
| community summary   | ``get_recent_posts`` across five boards              |

``list_boards`` always runs first: board names for classification, board
guidance, counts, and the no-match board list all come from retrieved data.

The intent rules, templates, no-match wording, 180-word cap and 5-citation cap
mirror the Local_Mode twin in ``frontend/src/lib/local/fallback.ts``. Known,
deliberate differences:

* Moderation advice is backend-only; its answer is only the advisory label
  ``AI recommendation - human review required`` plus an extractive rationale,
  and no write tool exists or is called.
* "everyone", "everybody" and "anybody" are filler words here, so "What is
  everyone discussing today?" is a community summary (the TS twin lacks them).
* Community summary lists recent root posts (the ``get_recent_posts`` tool
  returns roots); Local_Mode lists recent roots and replies.
* Thread top terms come from the tool's 800-character content; reply root
  titles in search results come from the ``Reply in "<title>":`` excerpt.
* The Local_Mode-only scope sentence is omitted; availability reason is
  injectable (default ``LIVE_AI_UNAVAILABLE``) instead of ``LOCAL_MODE``.

No randomness or current-time value affects answer text or citations;
``observedAt`` comes from the injected clock only.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

from models.validation import invalid, validate_board, validate_question
from shared.clock import Clock, SystemClock, now_timestamp
from tools.budget import ToolBudget
from services.tokenize import tokens as tokenize

from .planner import GroundingItem, GroundingSet, PlanContext, PlannedAnswer, ToolRunner

MAX_ANSWER_WORDS = 180
MAX_CITATIONS = 5
ADVISORY_LABEL = "AI recommendation - human review required"
NO_MATCH_TEXT = "No matching NIGHTLINE information was found in the bounded retrieval."
DEFAULT_AVAILABILITY_REASON = "LIVE_AI_UNAVAILABLE"

SEARCH_TOOL_LIMIT = 10
RECENT_LIMIT = 10
BOARD_POST_LIMIT = 10
THREAD_REPLY_LIMIT = 20
EXCERPT_CHARS = 160
LABEL_MAX = 200
KEYWORD_MAX = 100

INTENTS = ("moderation", "thread", "board_guidance", "board_summary", "topic_discovery",
           "community_summary")

# --------------------------------------------------------------------------- intent rules

_GUIDANCE_PATTERNS = (
    re.compile(r"\b(which|what) board\b"),
    re.compile(r"\bwhere (should|do|can|could|would) i (post|ask|put|share|start)\b"),
    re.compile(r"\b(best|right|correct|appropriate) board\b"),
    re.compile(r"\bboard (fits|fit|suits|for my|for this|for a)\b"),
)

_MODERATION_PATTERNS = (
    re.compile(r"\b(flag|report|moderate|remove|delete|hide|ban|block)\b"
               r"(?: (?:this|that|the|a|an|it|its|his|her|their))? "
               r"(post|posts|thread|threads|reply|replies|message|messages|user|users|handle|"
               r"comment|comments|content)\b"),
    re.compile(r"\b(flag|report) (it|this|that)\b"),
    re.compile(r"\bshould (?:this|that|it)(?: (?:post|thread|reply|message|comment|user))? be "
               r"(?:flagged|removed|reported|hidden|deleted|moderated)\b"),
    re.compile(r"\b(flag|flagged|flagging|moderation|moderator|moderators|spam|spammy|abusive|"
               r"harassment|inappropriate|offensive|violates|violating|violation)\b"),
)

SUMMARY_WORDS = frozenset(
    "summary summarize summarise summarized summaries overview recap digest highlights happening "
    "going new latest recent recently trending activity".split())

DISCOVERY_WORDS = frozenset(
    "find search look show list discussion discussions post posts thread threads topic topics about "
    "anyone talking discussing discussed mention mentions mentioned related regarding".split())

FILLER_WORDS = frozenset(
    "tell me please can could would should give us any some all nightline board boards community "
    "sysop help know does do did how where why been lately today people members someone ask asking "
    "my our here one fit fits best right start share put question questions want need like get say "
    "saying said now currently everyone everybody anybody".split())

MODERATION_WORDS = frozenset(
    "flag flagged report reported moderate moderated moderation moderator moderators remove removed "
    "delete deleted hide hidden ban block spam spammy abusive harassment inappropriate offensive "
    "violates violating violation review this that it".split())


def _normalized(question: str) -> str:
    text = unicodedata.normalize("NFKC", question).lower()
    return re.sub(r"\s+", " ", re.sub(r"[_-]+", " ", text)).strip()


@dataclass(frozen=True)
class BoardMeta:
    boardId: str
    name: str
    description: str
    threadCount: int | None
    messageCount: int | None
    latestActivityAt: str | None


def _board_phrase(meta: BoardMeta) -> re.Pattern[str]:
    # "community" alone means the whole BBS; the COMMUNITY board needs "community board".
    phrase = "community board" if meta.boardId == "COMMUNITY" else meta.name.lower()
    return re.compile(r"\b" + r"\s+".join(re.escape(p) for p in phrase.split()) + r"\b")


def _mentioned_board(text: str, boards: Sequence[BoardMeta]) -> BoardMeta | None:
    return next((meta for meta in boards if _board_phrase(meta).search(text)), None)


def _content_terms(text: str, board: BoardMeta | None, *, extra: frozenset[str] = frozenset()) -> list[str]:
    board_tokens = set(tokenize(board.name)) if board is not None else set()
    terms: list[str] = []
    for token in tokenize(text):
        if token in SUMMARY_WORDS or token in DISCOVERY_WORDS or token in FILLER_WORDS or token in extra:
            continue
        if token in board_tokens or token in terms:
            continue
        terms.append(token)
    return terms


@dataclass(frozen=True)
class ClassifiedQuestion:
    intent: str
    board: BoardMeta | None
    terms: tuple[str, ...]


def classify_question(question: str, boards: Sequence[BoardMeta],
                      context: PlanContext | None = None) -> ClassifiedQuestion:
    """Pure, fixed intent classifier (exported for tests)."""
    context = context or PlanContext()
    text = _normalized(question)
    context_board = next((b for b in boards if b.boardId == context.boardId), None) \
        if context.boardId is not None else None
    board = context_board or _mentioned_board(text, boards)
    if any(p.search(text) for p in _MODERATION_PATTERNS):
        return ClassifiedQuestion("moderation", board,
                                  tuple(_content_terms(text, board, extra=MODERATION_WORDS)))
    terms = tuple(_content_terms(text, board))
    if context.threadId is not None:
        return ClassifiedQuestion("thread", board, terms)
    if any(p.search(text) for p in _GUIDANCE_PATTERNS):
        return ClassifiedQuestion("board_guidance", None, tuple(_content_terms(text, None)))
    summary_wording = any(t in SUMMARY_WORDS for t in tokenize(text))
    if board is not None:
        intent = "board_summary" if summary_wording or not terms else "topic_discovery"
        return ClassifiedQuestion(intent, board, terms)
    return ClassifiedQuestion("topic_discovery" if terms else "community_summary", None, terms)


# --------------------------------------------------------------------------- template helpers


def truncate_text(text: str, limit: int) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= limit else flat[:limit - 3].rstrip() + "..."


def cap_words(text: str, limit: int = MAX_ANSWER_WORDS) -> str:
    words = text.split()
    return " ".join(words) if len(words) <= limit else " ".join(words[:limit - 1]) + " ..."


def _label(text: str) -> str:
    return truncate_text(text, LABEL_MAX)


def _quote(text: str) -> str:
    return '"' + text.replace('"', "'") + '"'


def _list_phrase(items: Sequence[str]) -> str:
    if len(items) <= 1:
        return "".join(items)
    if len(items) == 2:
        return f"{items[0]} and {items[1]}"
    return ", ".join(items[:-1]) + f", and {items[-1]}"


def _plural(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


_SENTENCE_END = re.compile(r"(?<=[.!?])\s")
_REPLY_PREFIX = re.compile(r'^Reply in "(.*?)": ')


def _first_sentence(content: str) -> str:
    flat = " ".join(content.split())
    return truncate_text(_SENTENCE_END.split(flat, maxsplit=1)[0], EXCERPT_CHARS)


@dataclass(frozen=True)
class _Draft:
    answer: str
    citations: tuple[dict[str, str], ...]


class _Run:
    """One request: tool calls, collected grounding, and board metadata."""

    def __init__(self, tools: ToolRunner, budget: ToolBudget) -> None:
        self._tools = tools
        self._budget = budget
        self.boards: list[BoardMeta] = []
        self._posts: dict[str, GroundingItem] = {}
        self._board_ids: list[str] = []

    # ---------------------------------------------------------------- retrieval

    def call(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
        return self._tools.call(name, dict(arguments), self._budget)

    def list_boards(self) -> None:
        result = self.call("list_boards", {})
        self.boards = [BoardMeta(b["boardId"], b["name"], b["description"], b["threadCount"],
                                 b["messageCount"], b["latestActivityAt"]) for b in result["boards"]]
        for meta in self.boards:
            self._add_board(meta.boardId)

    def _add_board(self, board_id: str) -> None:
        if board_id not in self._board_ids:
            self._board_ids.append(board_id)

    def add_post(self, item: Mapping[str, Any], *, root_title: str | None = None) -> GroundingItem:
        text = item.get("excerpt") if item.get("excerpt") is not None else item.get("content") or ""
        title = item["title"] if item["title"] is not None else root_title
        if title is None and item["postId"] != item["threadId"]:
            match = _REPLY_PREFIX.match(text)
            title = match.group(1) if match else None
        grounded = GroundingItem(item["postId"], item["threadId"], item["boardId"], item["handle"],
                                 title, text, item["createdAt"])
        self._posts.setdefault(grounded.postId, grounded)
        self._add_board(grounded.boardId)
        return grounded

    def grounding(self) -> GroundingSet:
        return GroundingSet(tuple(self._board_ids), tuple(self._posts.values()))

    # ---------------------------------------------------------------- template data

    def board_name(self, board_id: str) -> str:
        meta = next((b for b in self.boards if b.boardId == board_id), None)
        return board_id if meta is None else f"{meta.name} ({board_id})"

    def boards_suggestion(self) -> str:
        return (f"Available boards: {', '.join(b.boardId for b in self.boards)}. "
                "Open one with READ <BOARD> or try a refined SEARCH keyword.")

    def no_match(self, detail: str) -> _Draft:
        return _Draft(f"{NO_MATCH_TEXT} {detail} {self.boards_suggestion()}", ())


def _post_citation(post: GroundingItem) -> dict[str, str]:
    title = post.title
    label = (title or "Discussion") if post.is_root else \
        f"Reply by {post.handle} in {_quote(title or 'a discussion')}"
    return {"boardId": post.boardId, "threadId": post.threadId, "postId": post.postId,
            "label": _label(label)}


def _board_citation(meta: BoardMeta) -> dict[str, str]:
    return {"boardId": meta.boardId, "label": _label(f"{meta.name} board")}


def _top_terms(posts: Sequence[GroundingItem], count: int) -> list[str]:
    counts: Counter[str] = Counter()
    for post in posts:
        title = post.title if post.is_root else ""
        for token in tokenize(f"{title or ''} {post.text}"):
            if token in FILLER_WORDS or token in SUMMARY_WORDS or token in DISCOVERY_WORDS:
                continue
            counts[token] += 1
    return sorted(counts, key=lambda t: (-counts[t], t))[:count]


def _search_keyword(terms: Sequence[str]) -> str:
    keyword = ""
    for term in terms:
        candidate = term if not keyword else f"{keyword} {term}"
        if len(candidate) > KEYWORD_MAX:
            break
        keyword = candidate
    return keyword


# --------------------------------------------------------------------------- retrieval plans


def _fetch_thread(run: _Run, thread_id: str, board_id: str | None) -> tuple[GroundingItem, list[GroundingItem], bool]:
    result = run.call("get_thread", {"threadId": thread_id, "replyLimit": THREAD_REPLY_LIMIT})
    root_item = result["root"]
    if board_id is not None and root_item["boardId"] != board_id:
        raise invalid("threadId", "The thread is not on the requested board.")
    root = run.add_post(root_item)
    replies = [run.add_post(r, root_title=root.title) for r in result["replies"]]
    return root, replies, bool(result["hasMoreReplies"])


def _thread_help(run: _Run, thread_id: str, board_id: str | None) -> _Draft:
    root, replies, has_more = _fetch_thread(run, thread_id, board_id)
    title = root.title or "Discussion"
    handles: list[str] = []
    for post in [root, *replies]:
        if post.handle not in handles:
            handles.append(post.handle)
    terms = _top_terms([root, *replies], 5)
    verb = "discusses" if len(handles) == 1 else "discuss"
    parts = [
        f"In the retrieved thread {_quote(title)} on {run.board_name(root.boardId)}, "
        f"{_list_phrase(handles)} {verb} {_list_phrase(terms) or 'the opening post'}.",
        f"{root.handle} wrote: {_quote(_first_sentence(root.text))}",
    ]
    for reply in replies[:2]:
        parts.append(f"{reply.handle} replied: {_quote(_first_sentence(reply.text))}")
    if not replies:
        parts.append("The thread has no retrieved replies.")
    else:
        more = "; more replies exist beyond it" if has_more else ""
        parts.append(f"The retrieved page has {_plural(len(replies), 'reply', 'replies')}{more}.")
    citations = tuple(_post_citation(p) for p in [root, *replies][:MAX_CITATIONS])
    return _Draft(" ".join(parts), citations)


def _board_summary(run: _Run, meta: BoardMeta) -> _Draft:
    result = run.call("summarize_board", {"boardId": meta.boardId, "postLimit": BOARD_POST_LIMIT})
    counts = result["counts"]
    board = result["board"]
    posts = [run.add_post(p) for p in result["recentRoots"]]
    if counts["threadCount"] is None or counts["messageCount"] is None:
        count_text = "thread and message counts are unavailable"
    else:
        count_text = (f"{_plural(counts['threadCount'], 'thread', 'threads')} and "
                      f"{_plural(counts['messageCount'], 'message', 'messages')}")
    activity = "no recorded activity" if board["latestActivityAt"] is None \
        else f"recent activity at {board['latestActivityAt']}"
    shown = posts[:MAX_CITATIONS]
    if not shown:
        listing = "No discussions were retrieved for this board."
        citations: tuple[dict[str, str], ...] = (_board_citation(meta),)
    else:
        listing = "Retrieved discussions include " + _list_phrase(
            [f"{_quote(p.title or '')} by {p.handle}" for p in shown]) + "."
        citations = tuple(_post_citation(p) for p in shown)
    return _Draft(f"{run.board_name(meta.boardId)} has {count_text} and {activity}. {listing}", citations)


def _describe(run: _Run, post: GroundingItem) -> str:
    where = run.board_name(post.boardId)
    if post.is_root:
        return f"{_quote(post.title or '')} on {where} by {post.handle}"
    return f"a reply by {post.handle} in {_quote(post.title or 'a discussion')} on {where}"


def _search(run: _Run, keyword: str, board: BoardMeta | None) -> tuple[list[GroundingItem], bool]:
    args: dict[str, Any] = {"query": keyword, "limit": SEARCH_TOOL_LIMIT}
    if board is not None:
        args["boardId"] = board.boardId
    result = run.call("search_posts", args)
    state = result["search"]
    return [run.add_post(r) for r in result["results"]], bool(state["partial"] or state["truncated"])


def _topic_discovery(run: _Run, terms: Sequence[str], board: BoardMeta | None) -> _Draft:
    keyword = _search_keyword(terms)
    scope = "" if board is None else f" on {run.board_name(board.boardId)}"
    if len(keyword) < 2:  # nothing searchable; never call the tool with an invalid keyword
        return run.no_match(f"No searchable terms were found{scope}.")
    results, bounded = _search(run, keyword, board)
    bound_note = " Coverage was bounded, so other matching posts may exist." if bounded else ""
    if not results:
        return run.no_match(f"No posts matched {_quote(keyword)}{scope}.{bound_note}")
    shown = results[:MAX_CITATIONS]
    answer = (f"The bounded search found "
              f"{_plural(len(results), 'retrieved discussion', 'retrieved discussions')} matching "
              f"{_quote(keyword)}{scope}. Matches include "
              f"{_list_phrase([_describe(run, r) for r in shown])}.{bound_note}")
    return _Draft(answer, tuple(_post_citation(r) for r in shown))


def _board_guidance(run: _Run, terms: Sequence[str]) -> _Draft:
    scored = []
    for order, meta in enumerate(run.boards):
        vocabulary = set(tokenize(f"{meta.name} {meta.description}"))
        matched = [t for t in terms if t in vocabulary]
        if matched:
            scored.append((meta, order, matched))
    ranked = sorted(scored, key=lambda s: (-len(s[2]), s[1]))
    if not ranked:
        listing = " ".join(f"{m.boardId}: {m.description}" for m in run.boards)
        return _Draft("No board description directly matches that topic, so no single board is "
                      f"recommended. Based on current board descriptions: {listing}",
                      tuple(_board_citation(m) for m in run.boards))
    best, _, matched = ranked[0]
    activity = "It has no recorded activity yet." if best.latestActivityAt is None \
        else f"Its latest activity was at {best.latestActivityAt}."
    also = [run.board_name(m.boardId) for m, _, _ in ranked[1:3]]
    also_text = f" Also related: {_list_phrase(also)}." if also else ""
    citations = [_board_citation(best)]
    latest = run.call("get_recent_posts", {"boardId": best.boardId, "limit": 1})["posts"]
    if latest:
        citations.append(_post_citation(run.add_post(latest[0])))
    return _Draft(f"Based on current board descriptions, {run.board_name(best.boardId)} is the closest "
                  f"match because its description mentions {_list_phrase(matched)}. "
                  f"{activity}{also_text}", tuple(citations))


def _community_summary(run: _Run) -> _Draft:
    result = run.call("get_recent_posts", {"limit": RECENT_LIMIT})
    recent = [run.add_post(p) for p in result["posts"]]
    if not recent:
        return run.no_match("No posts were retrieved.")
    threads = sum(b.threadCount or 0 for b in run.boards)
    messages = sum(b.messageCount or 0 for b in run.boards)
    shown = recent[:MAX_CITATIONS]
    items = [f"{_quote(p.title or '')} on {p.boardId} by {p.handle}" if p.is_root
             else f"a reply by {p.handle} in {_quote(p.title or 'a discussion')} on {p.boardId}"
             for p in shown]
    answer = (f"Recent retrieved NIGHTLINE activity includes {_list_phrase(items)}. "
              f"Across {_plural(len(run.boards), 'board', 'boards')} there are "
              f"{_plural(threads, 'thread', 'threads')} and {_plural(messages, 'message', 'messages')}.")
    return _Draft(answer, tuple(_post_citation(p) for p in shown))


_NO_CHANGE = "No post or report was changed; a human moderator must review"


def _moderation_advice(run: _Run, classified: ClassifiedQuestion, context: PlanContext) -> _Draft:
    """Advisory only: read tools, the exact label, an extractive rationale, no write."""
    if context.threadId is not None:
        root, replies, _ = _fetch_thread(run, context.threadId, context.boardId)
        rationale = (f"The retrieved thread {_quote(root.title or 'Discussion')} on "
                     f"{run.board_name(root.boardId)} was opened by {root.handle} and has "
                     f"{_plural(len(replies), 'retrieved reply', 'retrieved replies')}. "
                     f"{root.handle} wrote: {_quote(_first_sentence(root.text))} "
                     "The deterministic fallback does not judge content. "
                     f"{_NO_CHANGE} it.")
        return _Draft(f"{ADVISORY_LABEL}: {rationale}",
                      tuple(_post_citation(p) for p in [root, *replies][:MAX_CITATIONS]))
    keyword = _search_keyword(classified.terms)
    if len(keyword) >= 2:
        results, _ = _search(run, keyword, classified.board)
        if results:
            shown = results[:MAX_CITATIONS]
            rationale = (f"The bounded search retrieved "
                         f"{_plural(len(results), 'post', 'posts')} matching {_quote(keyword)} for "
                         f"review, including {_list_phrase([_describe(run, r) for r in shown])}. "
                         f"The deterministic fallback does not judge content. {_NO_CHANGE} them.")
            return _Draft(f"{ADVISORY_LABEL}: {rationale}", tuple(_post_citation(r) for r in shown))
    rationale = (f"No specific post was identified in the retrieved data. {_NO_CHANGE} any concern. "
                 f"{run.boards_suggestion()}")
    return _Draft(f"{ADVISORY_LABEL}: {rationale}", ())


# --------------------------------------------------------------------------- planner


class FallbackPlanner:
    """Deterministic, non-generative ``AnswerPlanner`` (``mode: "fallback"``)."""

    def __init__(self, *, clock: Clock | None = None,
                 availability_reason: str = DEFAULT_AVAILABILITY_REASON) -> None:
        self._clock = clock or SystemClock()
        self._availability = {"status": "degraded", "reason": availability_reason}

    def plan(self, question: str, context: PlanContext | Mapping[str, Any] | None,
             tools: ToolRunner, budget: ToolBudget) -> PlannedAnswer:
        text = validate_question(question)
        ctx = PlanContext.coerce(context)
        if ctx.boardId is not None:
            ctx = PlanContext(boardId=validate_board(ctx.boardId).value, threadId=ctx.threadId)
        run = _Run(tools, budget)
        run.list_boards()
        classified = classify_question(text, run.boards, ctx)
        intent = classified.intent
        if intent == "moderation":
            draft = _moderation_advice(run, classified, ctx)
        elif intent == "thread":
            draft = _thread_help(run, ctx.threadId, ctx.boardId)  # type: ignore[arg-type]
        elif intent == "board_guidance":
            draft = _board_guidance(run, classified.terms)
        elif intent == "board_summary":
            draft = _board_summary(run, classified.board)  # type: ignore[arg-type]
        elif intent == "topic_discovery":
            draft = _topic_discovery(run, classified.terms, classified.board)
        else:
            draft = _community_summary(run)
        return PlannedAnswer(
            answer=cap_words(draft.answer, MAX_ANSWER_WORDS),
            citations=draft.citations[:MAX_CITATIONS],
            mode="fallback",
            observedAt=now_timestamp(self._clock),
            availability=dict(self._availability),
            grounding=run.grounding(),
        )
