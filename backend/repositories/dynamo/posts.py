"""PostRepository over the single table (design 4.2 GSIs, 4.4 AP04-AP08, 4.5, 4.6).

Paging reads the sparse index with one Query, then hydrates current posts with
at most one strongly consistent BatchGetItem and drops anything no longer
active or no longer associated. Positions are ``PagePosition`` values derived
from the index sort key; callers never see a ``LastEvaluatedKey``.

Search token entries are written by task 5.3 through the ``SearchEntryBuilder``
hook: it returns extra TransactWriteItems entries that commit in the same
transaction as the post.
"""

from __future__ import annotations

from typing import Any, Callable, Sequence

from models.entities import Post, PostKind, PostStatus
from models.validation import Board

from ..ports import (
    BATCH_GET_MAX,
    MAX_SEARCH_TERMS_PER_POST,
    REPLIES_PAGE_MAX,
    ROOTS_PAGE_MAX,
    ConditionReason,
    IdempotencyRecord,
    PagePosition,
    PostPage,
    SearchTerm,
)
from .idempotency import idempotency_transact_item
from .table import (
    BOARD_ROOTS_INDEX,
    GSI1PK,
    GSI1SK,
    GSI2PK,
    GSI2SK,
    PK,
    THREAD_REPLIES_INDEX,
    DynamoTable,
    TransactItem,
    activity_key,
    board_key,
    board_pk,
    position_from_sort_key,
    post_key,
    sort_position,
    thread_pk,
)

SearchEntryBuilder = Callable[[DynamoTable, Post, tuple[SearchTerm, ...]], list[TransactItem]]
"""Build the search-entry Puts for one new post (task 5.3). Must return at most
``2 * MAX_SEARCH_TERMS_PER_POST`` entries."""


def no_search_entries(table: DynamoTable, post: Post,
                      terms: tuple[SearchTerm, ...]) -> list[TransactItem]:
    """Default until task 5.3: the token list is stored on the post item (so
    reconciliation can repair entries later) but no token entries are written."""
    return []


_ABSENT = {"#pk": PK}


def _check_limit(limit: int, maximum: int) -> int:
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= maximum:
        raise ValueError(f"limit must be an integer from 1 to {maximum}")
    return limit


def _check_terms(terms: Sequence[SearchTerm]) -> tuple[SearchTerm, ...]:
    terms = tuple(terms)
    if len(terms) > MAX_SEARCH_TERMS_PER_POST:
        raise ValueError(f"at most {MAX_SEARCH_TERMS_PER_POST} search terms per post")
    tokens = [t.token for t in terms]
    if len(set(tokens)) != len(tokens) or not all(isinstance(t, str) and t for t in tokens):
        raise ValueError("search terms must be unique non-empty tokens")
    return terms


def post_item(post: Post, terms: tuple[SearchTerm, ...]) -> dict[str, Any]:
    """Internal item for a post; sparse GSI keys only on the matching kind."""
    item: dict[str, Any] = {
        **post_key(post.post_id), "entityType": "POST", "kind": post.kind.value,
        "postId": post.post_id, "boardId": post.board_id.value, "threadId": post.thread_id,
        "userId": post.user_id, "handle": post.handle, "title": post.title,
        "content": post.content, "createdAt": post.created_at, "updatedAt": post.updated_at,
        "status": post.status.value, "threadTitle": post.thread_title,
        "searchTokens": [t.token for t in terms], "searchVersion": 1,
    }
    sk = sort_position(post.created_at, post.post_id)
    if post.is_root:
        item[GSI1PK], item[GSI1SK] = board_pk(post.board_id), sk
    else:
        item[GSI2PK], item[GSI2SK] = thread_pk(post.thread_id), sk
    return item


def post_from_item(item: dict[str, Any]) -> Post:
    return Post(kind=PostKind(item["kind"]), post_id=item["postId"], board_id=item["boardId"],
                thread_id=item["threadId"], user_id=item["userId"], handle=item["handle"],
                title=item.get("title"), content=item["content"], created_at=item["createdAt"],
                updated_at=item["updatedAt"], status=item["status"],
                thread_title=item.get("threadTitle"))


def _is_active(item: dict[str, Any]) -> bool:
    return item.get("status") == PostStatus.ACTIVE.value


class DynamoPostStore:
    def __init__(self, table: DynamoTable,
                 search_entries: SearchEntryBuilder = no_search_entries) -> None:
        self._t = table
        self._search_entries = search_entries

    # ---------------------------------------------------------------- reads

    def get_post(self, post_id: str) -> Post | None:
        item = self._t.get_item(post_key(post_id), consistent=True)
        return None if item is None else post_from_item(item)

    def batch_get_posts(self, post_ids: Sequence[str]) -> dict[str, Post]:
        unique = list(dict.fromkeys(post_ids))
        if len(unique) > BATCH_GET_MAX:
            raise ValueError("too many keys for one BatchGet")
        items = self._t.batch_get([post_key(p) for p in unique], consistent=True)
        return {i["postId"]: post_from_item(i) for i in items}

    def list_board_roots(self, board_id: Board, *, limit: int,
                         after: PagePosition | None = None) -> PostPage:
        _check_limit(limit, ROOTS_PAGE_MAX)
        board = Board(board_id)
        return self._page(
            index=BOARD_ROOTS_INDEX, pk_name=GSI1PK, sk_name=GSI1SK, pk_value=board_pk(board),
            limit=limit, after=after, forward=False,
            keep=lambda i: i.get("kind") == PostKind.ROOT.value and i.get("boardId") == board.value)

    def list_thread_replies(self, root_id: str, *, limit: int,
                            after: PagePosition | None = None) -> PostPage:
        _check_limit(limit, REPLIES_PAGE_MAX)
        return self._page(
            index=THREAD_REPLIES_INDEX, pk_name=GSI2PK, sk_name=GSI2SK, pk_value=thread_pk(root_id),
            limit=limit, after=after, forward=True,
            keep=lambda i: i.get("kind") == PostKind.REPLY.value and i.get("threadId") == root_id)

    def _page(self, *, index: str, pk_name: str, sk_name: str, pk_value: str, limit: int,
              after: PagePosition | None, forward: bool,
              keep: Callable[[dict[str, Any]], bool]) -> PostPage:
        """One index Query (``limit + 1`` to detect the end exactly), then at
        most one strongly consistent BatchGet of at most ``limit`` keys."""
        names = {"#pk": pk_name, "#sk": sk_name}
        values: dict[str, Any] = {":pk": pk_value}
        condition = "#pk = :pk"
        if after is not None:
            condition += " AND #sk > :after" if forward else " AND #sk < :after"
            values[":after"] = sort_position(after.created_at, after.post_id)
        result = self._t.query(index=index, key_condition=condition, names=names, values=values,
                               limit=limit + 1, forward=forward, projection="#sk")
        window = [position_from_sort_key(i[sk_name]) for i in result["Items"]][:limit + 1]
        if len(window) > limit:
            window = window[:limit]
            next_position: PagePosition | None = window[-1]
        elif result["LastEvaluatedKey"] is not None and window:
            next_position = window[-1]  # response size cap reached before Limit
        else:
            next_position = None
        if not window:
            return PostPage((), next_position)
        items = self._t.batch_get([post_key(p.post_id) for p in window], consistent=True)
        current = {i["postId"]: i for i in items}
        posts = tuple(post_from_item(current[p.post_id]) for p in window
                      if p.post_id in current and _is_active(current[p.post_id])
                      and keep(current[p.post_id]))
        return PostPage(posts, next_position)

    # ---------------------------------------------------------------- writes

    def create_root(self, post: Post, *, search_terms: Sequence[SearchTerm] = (),
                    idempotency: IdempotencyRecord | None = None, now: str) -> None:
        if not post.is_root:
            raise ValueError("create_root requires a root post")
        self._create(post, _check_terms(search_terms), idempotency, now,
                     thread_title=post.title or "", root_check=None)

    def create_reply(self, reply: Post, *, search_terms: Sequence[SearchTerm] = (),
                     idempotency: IdempotencyRecord | None = None, now: str) -> None:
        if reply.is_root:
            raise ValueError("create_reply requires a reply")
        t = self._t

        def classify_root(old: dict[str, Any] | None) -> ConditionReason:
            if (old is None or old.get("kind") != PostKind.ROOT.value or not _is_active(old)
                    or old.get("postId") != reply.thread_id):
                return ConditionReason.ROOT_NOT_ACTIVE
            return ConditionReason.REPLY_ASSOCIATION_MISMATCH

        root_check = TransactItem(
            t.t_check(post_key(reply.thread_id),
                      condition=("attribute_exists(#pk) AND #kind = :root AND #status = :active"
                                 " AND #postId = :threadId AND #boardId = :boardId"),
                      names={**_ABSENT, "#kind": "kind", "#status": "status",
                             "#postId": "postId", "#boardId": "boardId"},
                      values={":root": PostKind.ROOT.value, ":active": PostStatus.ACTIVE.value,
                              ":threadId": reply.thread_id, ":boardId": reply.board_id.value}),
            ConditionReason.ROOT_NOT_ACTIVE, classify_root)
        self._create(reply, _check_terms(search_terms), idempotency, now,
                     thread_title=reply.thread_title or "", root_check=root_check)

    def _create(self, post: Post, terms: tuple[SearchTerm, ...],
                idempotency: IdempotencyRecord | None, now: str, *, thread_title: str,
                root_check: TransactItem | None) -> None:
        t = self._t
        items: list[TransactItem] = []
        if idempotency is not None:
            items.append(idempotency_transact_item(t, idempotency, now))
        if root_check is not None:
            items.append(root_check)
        items.append(TransactItem(
            t.t_put(post_item(post, terms), condition="attribute_not_exists(#pk)", names=_ABSENT),
            ConditionReason.POST_EXISTS))
        counters = "ADD #threads :threads, #messages :one, #version :one"
        items.append(TransactItem(
            t.t_update(board_key(post.board_id), update=counters,
                       condition="attribute_exists(#pk) AND #status = :active",
                       names={**_ABSENT, "#status": "status", "#threads": "threadCount",
                              "#messages": "messageCount", "#version": "counterVersion"},
                       values={":active": "active", ":one": 1,
                               ":threads": 1 if post.is_root else 0}),
            ConditionReason.BOARD_NOT_ACTIVE))
        items.append(TransactItem(
            t.t_put({**activity_key(post.board_id, post.created_at, post.post_id),
                     "entityType": "ACTIVITY", "boardId": post.board_id.value,
                     "postId": post.post_id, "threadId": post.thread_id, "kind": post.kind.value,
                     "handle": post.handle, "threadTitle": thread_title,
                     "createdAt": post.created_at},
                    condition="attribute_not_exists(#pk)", names=_ABSENT),
            ConditionReason.POST_EXISTS))
        search = self._search_entries(t, post, terms)
        if len(search) > 2 * MAX_SEARCH_TERMS_PER_POST:
            raise ValueError("too many search entries for one post")
        items.extend(search)
        t.transact(items)
