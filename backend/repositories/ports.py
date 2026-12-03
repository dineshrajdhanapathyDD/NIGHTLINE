"""Repository ports (design section 3.4).

Services depend on these protocols, never on DynamoDB expressions. Every port is
expressed in domain terms: records, page positions, and condition failures. An
adapter (in-memory here, DynamoDB in task 5.2) must honour the semantics below.

Ordering and paging (design 4.2 and 4.4):

* Board roots: ``createdAt DESC, postId DESC``; default 20, maximum 50.
* Thread replies: ``createdAt ASC, postId ASC``; default 50, maximum 100.
* Board activity: ``createdAt DESC, postId DESC``; maximum 20 per Query.
* Search term window: ``createdAt DESC, postId DESC``; maximum 150 per Query.

Paging is position based. ``PagePosition`` is the last *evaluated* index key,
not the last visible post, so a stale or inactive entry can shorten a page but
never causes a skipped key range. ``next_position is None`` means the end.

Work model: every application read is a GetItem, a Query, or a bounded
BatchGet. There is no Scan operation on any port. Adapters count their calls in
``WorkCounters`` so tests can assert page and search bounds.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum
from typing import Any, Mapping, Protocol, Sequence, runtime_checkable

from models.entities import Post, PostKind
from models.validation import Board
from shared.clock import format_timestamp, is_timestamp, parse_timestamp

# --------------------------------------------------------------------------- bounds

ROOTS_PAGE_MAX = 50
REPLIES_PAGE_MAX = 100
ACTIVITY_QUERY_MAX = 20
TERM_QUERY_MAX = 150
BATCH_GET_MAX = 100
MAX_SEARCH_TERMS_PER_POST = 24
IDEMPOTENCY_TTL = timedelta(hours=24)
REPORTS_PAGE_MAX = 50
REPORT_DEDUPE_TTL = timedelta(hours=24)


# --------------------------------------------------------------------------- errors


class ConditionReason(StrEnum):
    POST_EXISTS = "POST_EXISTS"
    BOARD_NOT_ACTIVE = "BOARD_NOT_ACTIVE"
    ROOT_NOT_ACTIVE = "ROOT_NOT_ACTIVE"
    REPLY_ASSOCIATION_MISMATCH = "REPLY_ASSOCIATION_MISMATCH"
    IDEMPOTENCY_EXISTS = "IDEMPOTENCY_EXISTS"
    HANDLE_RESERVED = "HANDLE_RESERVED"
    USER_EXISTS = "USER_EXISTS"
    SESSION_EXISTS = "SESSION_EXISTS"
    NOT_OWNER = "NOT_OWNER"
    VERSION_MISMATCH = "VERSION_MISMATCH"
    # P1 moderation (task 20.1)
    POST_NOT_ACTIVE = "POST_NOT_ACTIVE"
    REPORT_DUPLICATE = "REPORT_DUPLICATE"
    REPORT_EXISTS = "REPORT_EXISTS"
    REPORT_NOT_FOUND = "REPORT_NOT_FOUND"
    REPORT_STATE_CONFLICT = "REPORT_STATE_CONFLICT"


class ConditionFailedError(Exception):
    """A conditional write or transaction was rejected; nothing was written.

    Internal only. Services map the reason to a Safe_Error; the reason never
    reaches a client verbatim.
    """

    def __init__(self, reason: ConditionReason) -> None:
        self.reason = ConditionReason(reason)
        super().__init__(self.reason.value)


# --------------------------------------------------------------------------- work


@dataclass
class WorkCounters:
    """Storage calls made by an adapter. There is intentionally no scan field."""

    get_item: int = 0
    query: int = 0
    batch_get: int = 0
    batch_get_keys: int = 0
    entries_inspected: int = 0  # search-structure entries returned by term Queries
    write: int = 0
    transact_write: int = 0

    def reset(self) -> None:
        for name in self.__dataclass_fields__:
            setattr(self, name, 0)

    def snapshot(self) -> dict[str, int]:
        return {name: getattr(self, name) for name in self.__dataclass_fields__}


# --------------------------------------------------------------------------- paging


@dataclass(frozen=True, order=True, slots=True)
class PagePosition:
    """An index sort key ``<createdAt>#<postId>`` as a domain value."""

    created_at: str
    post_id: str

    def __post_init__(self) -> None:
        if not is_timestamp(self.created_at) or not isinstance(self.post_id, str) or not self.post_id:
            raise ValueError("invalid page position")

    def to_cursor(self) -> list[str]:
        """Plain value for ``shared.cursors.encode_cursor`` (no storage keys)."""
        return [self.created_at, self.post_id]

    @classmethod
    def from_cursor(cls, value: Any) -> "PagePosition":
        if not (isinstance(value, (list, tuple)) and len(value) == 2
                and all(isinstance(v, str) for v in value)):
            raise ValueError("invalid page position")
        return cls(value[0], value[1])

    @classmethod
    def of(cls, post: Post) -> "PagePosition":
        return cls(post.created_at, post.post_id)


@dataclass(frozen=True, slots=True)
class PostPage:
    posts: tuple[Post, ...]
    next_position: PagePosition | None


# --------------------------------------------------------------------------- records


@dataclass(frozen=True, slots=True)
class UserRecord:
    user_id: str
    handle: str
    role: str
    status: str
    created_at: str
    updated_at: str

    @property
    def handle_lower(self) -> str:
        return self.handle.lower()


@dataclass(frozen=True, slots=True)
class HandleReservation:
    handle_lower: str
    kind: str  # "guest" or "demo"
    owner_session_id: str
    expires_at: str

    def is_expired(self, now: str) -> bool:
        return self.expires_at <= now


@dataclass(frozen=True, slots=True)
class SessionRecord:
    session_id: str
    user_id: str
    credential_hash: str
    created_at: str
    expires_at: str
    role_at_issue: str

    def is_expired(self, now: str) -> bool:
        return self.expires_at <= now


@dataclass(frozen=True, slots=True)
class BoardRecord:
    board_id: Board
    name: str
    description: str
    status: str
    created_at: str
    thread_count: int = 0
    message_count: int = 0
    counter_version: int = 0

    def __post_init__(self) -> None:
        object.__setattr__(self, "board_id", Board(self.board_id))

    @property
    def is_active(self) -> bool:
        return self.status == "active"


@dataclass(frozen=True, slots=True)
class BoardCounters:
    board_id: Board
    thread_count: int
    message_count: int
    counter_version: int


@dataclass(frozen=True, slots=True)
class ActivityRef:
    """Board activity reference: root or reply, newest first per board."""

    board_id: Board
    post_id: str
    thread_id: str
    kind: PostKind
    handle: str
    thread_title: str
    created_at: str


@dataclass(frozen=True, slots=True)
class SearchTerm:
    """A selected token for one post with its per-field frequencies."""

    token: str
    title_count: int
    content_count: int


@dataclass(frozen=True, slots=True)
class SearchEntry:
    """A candidate reference. Never returned to a client directly."""

    token: str
    post_id: str
    board_id: Board
    thread_id: str
    created_at: str
    title_count: int
    content_count: int
    search_version: int = 1


@dataclass(frozen=True, slots=True)
class SearchEntryKey:
    """Exact key of one search entry: global (``board_id=None``) or board-scoped
    token partition plus the post's ``<createdAt>#<postId>`` position."""

    token: str
    board_id: Board | None
    created_at: str
    post_id: str

    def __post_init__(self) -> None:
        if self.board_id is not None:
            object.__setattr__(self, "board_id", Board(self.board_id))


@dataclass(frozen=True, slots=True)
class TermWindow:
    entries: tuple[SearchEntry, ...]
    has_more: bool  # True: older entries exist beyond the window (search is partial)


@dataclass(frozen=True, slots=True)
class IdempotencyScope:
    actor_id: str
    operation: str
    key: str

    @property
    def key_hash(self) -> str:
        return hashlib.sha256(self.key.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class IdempotencyRecord:
    scope: IdempotencyScope
    request_hash: str
    response_status: int
    response_body: Mapping[str, Any]
    created_at: str
    expires_at: str

    def is_expired(self, now: str) -> bool:
        return self.expires_at <= now


@dataclass(frozen=True, slots=True)
class AiHealth:
    status: str
    checked_at: str
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class Checkpoint:
    job_name: str
    position: Any
    updated_at: str
    version: int = 0


class ReportStatus(StrEnum):
    OPEN = "open"
    REVIEWED = "reviewed"


@dataclass(frozen=True, slots=True)
class ReportRecord:
    """P1 moderation report. ``reporter_id`` and ``reviewed_by`` are internal
    user IDs; ``board_id``/``handle`` snapshot the reported post for the queue."""

    report_id: str
    post_id: str
    board_id: Board
    handle: str
    reporter_id: str
    reason: str
    status: ReportStatus
    created_at: str
    reviewed_at: str | None = None
    reviewed_by: str | None = None
    version: int = 1

    def __post_init__(self) -> None:
        object.__setattr__(self, "board_id", Board(self.board_id))
        object.__setattr__(self, "status", ReportStatus(self.status))


@dataclass(frozen=True, slots=True)
class ReportSummary:
    """A ``ReportsByStatus`` queue entry: only the index projection, so it
    carries no reporter or reviewer identity."""

    report_id: str
    post_id: str
    board_id: Board
    handle: str
    reason: str
    status: ReportStatus
    created_at: str
    reviewed_at: str | None
    version: int

    def __post_init__(self) -> None:
        object.__setattr__(self, "board_id", Board(self.board_id))
        object.__setattr__(self, "status", ReportStatus(self.status))


@dataclass(frozen=True, slots=True)
class ReportDedupe:
    """Reporter/post dedupe pointer; logically absent once ``expires_at <= now``."""

    reporter_id: str
    post_id: str
    report_id: str
    expires_at: str

    def is_expired(self, now: str) -> bool:
        return self.expires_at <= now


@dataclass(frozen=True, slots=True)
class ReportPage:
    reports: tuple[ReportSummary, ...]
    next_position: PagePosition | None  # ``post_id`` holds the report ID


@dataclass(frozen=True, slots=True)
class SeedResult:
    boards_created: int = 0
    posts_created: int = 0
    boards_skipped: int = 0
    posts_skipped: int = 0


# --------------------------------------------------------------------------- ports


@runtime_checkable
class SessionRepository(Protocol):
    def create_session(self, user: UserRecord, reservation: HandleReservation,
                       session: SessionRecord, *, now: str) -> None:
        """Atomically write user, handle reservation, and session.

        Conditions: user and session absent; reservation absent or expired.
        Raises ``ConditionFailedError`` and writes nothing on failure.
        """
        ...

    def get_session(self, session_id: str) -> SessionRecord | None:
        """Strongly consistent read. Expiry is checked by the caller, not TTL."""
        ...

    def get_user(self, user_id: str) -> UserRecord | None: ...

    def get_reservation(self, handle_lower: str) -> HandleReservation | None: ...

    def delete_session(self, session_id: str, *, user_id: str,
                       release_handle: str | None = None) -> bool:
        """Owner-scoped delete; optionally release the session's own reservation.

        Returns False when the session is absent. Raises ``NOT_OWNER`` (no write)
        when the session or reservation belongs to someone else.
        """
        ...


@runtime_checkable
class BoardRepository(Protocol):
    def get_boards(self, board_ids: Sequence[Board]) -> list[BoardRecord]:
        """One BatchGet; returns found boards in requested order."""
        ...

    def get_board(self, board_id: Board) -> BoardRecord | None: ...

    def latest_activity(self, board_id: Board, limit: int = 1) -> list[ActivityRef]:
        """One Query, newest first, ``1 <= limit <= 20``."""
        ...


@runtime_checkable
class PostRepository(Protocol):
    def get_post(self, post_id: str) -> Post | None:
        """Strongly consistent GetItem by public ID (root or reply)."""
        ...

    def batch_get_posts(self, post_ids: Sequence[str]) -> dict[str, Post]:
        """One strongly consistent BatchGet of at most 100 keys."""
        ...

    def list_board_roots(self, board_id: Board, *, limit: int,
                         after: PagePosition | None = None) -> PostPage:
        """Active roots, ``createdAt DESC, postId DESC``; one Query + at most one BatchGet."""
        ...

    def list_thread_replies(self, root_id: str, *, limit: int,
                            after: PagePosition | None = None) -> PostPage:
        """Active replies, ``createdAt ASC, postId ASC``; one Query + at most one BatchGet."""
        ...

    def create_root(self, post: Post, *, search_terms: Sequence[SearchTerm] = (),
                    idempotency: IdempotencyRecord | None = None, now: str) -> None:
        """Atomic: post (absent), active board threadCount+1 and messageCount+1,
        activity reference, search entries, and optional idempotency record."""
        ...

    def create_reply(self, reply: Post, *, search_terms: Sequence[SearchTerm] = (),
                     idempotency: IdempotencyRecord | None = None, now: str) -> None:
        """Atomic: root condition check (exists, root, active, same board/thread),
        reply (absent), messageCount+1, activity, search entries, idempotency."""
        ...


@runtime_checkable
class SearchRepository(Protocol):
    def query_term(self, token: str, *, board_id: Board | None = None,
                   limit: int = TERM_QUERY_MAX) -> TermWindow:
        """One Query on the global or board-scoped token partition, newest first,
        ``1 <= limit <= 150``. Entries are hints; hydrate via ``batch_get_posts``."""
        ...


@runtime_checkable
class SearchMaintenanceRepository(Protocol):
    """Exact-key search-entry reads and repairs for bounded reconciliation (AP25).

    Every method addresses known keys; none lists a partition or Scans.
    """

    def get_search_tokens(self, post_ids: Sequence[str]) -> dict[str, tuple[str, ...]]:
        """One strongly consistent BatchGet (at most 100 posts) of each post's
        stored ``searchTokens`` list. Missing posts are absent from the result."""
        ...

    def get_search_entries(self, keys: Sequence[SearchEntryKey]) -> dict[SearchEntryKey, SearchEntry]:
        """One strongly consistent BatchGet of at most 100 exact entry keys."""
        ...

    def put_search_entry(self, key: SearchEntryKey, entry: SearchEntry) -> bool:
        """Repair write: put the entry unless the key holds another post's entry.
        Returns False (nothing written) when that condition fails."""
        ...

    def delete_search_entry(self, key: SearchEntryKey) -> bool:
        """Remove an orphaned entry only if it still references ``key.post_id``."""
        ...


@runtime_checkable
class StatusRepository(Protocol):
    def get_board_counters(self, board_ids: Sequence[Board]) -> dict[Board, BoardCounters | None]:
        """One BatchGet. A missing board maps to None, never to zero."""
        ...

    def get_ai_health(self) -> AiHealth | None: ...

    def put_ai_health(self, health: AiHealth) -> None: ...


@runtime_checkable
class IdempotencyRepository(Protocol):
    def get(self, scope: IdempotencyScope) -> IdempotencyRecord | None:
        """Strongly consistent read; caller checks expiry and request hash."""
        ...

    def put_if_absent(self, record: IdempotencyRecord, *, now: str) -> None:
        """Conditional put: absent or expired, else ``IDEMPOTENCY_EXISTS``."""
        ...


@runtime_checkable
class RateRepository(Protocol):
    def increment(self, session_id: str, operation: str, window_start: int,
                  *, expires_at_epoch: int) -> int:
        """Atomic add-one on the fixed window counter; returns the new count."""
        ...


@runtime_checkable
class ModerationRepository(Protocol):
    """P1 reports (AP21-AP23). Used only when Moderation_Enabled is active."""

    def create_report(self, report: ReportRecord, *, idempotency: IdempotencyRecord | None,
                      now: str, replaces_report_id: str | None = None) -> None:
        """Atomic: post check (exists, active), report (absent), reporter/post
        dedupe (absent, expired, or still pointing at ``replaces_report_id``)
        expiring 24 h after ``report.created_at``, and optional idempotency.

        Reasons, in precedence order: ``IDEMPOTENCY_EXISTS``, ``POST_NOT_ACTIVE``,
        ``REPORT_DUPLICATE``, ``REPORT_EXISTS``. Nothing is written on failure.
        """
        ...

    def get_report(self, report_id: str) -> ReportRecord | None:
        """Strongly consistent GetItem."""
        ...

    def get_report_dedupe(self, reporter_id: str, post_id: str) -> ReportDedupe | None:
        """Strongly consistent GetItem; the caller checks expiry."""
        ...

    def list_reports(self, status: ReportStatus, *, limit: int,
                     after: PagePosition | None = None) -> ReportPage:
        """One ``ReportsByStatus`` Query, ``createdAt ASC, reportId ASC``, ``1 <= limit <= 50``."""
        ...

    def review_report(self, report_id: str, *, expected_version: int, reviewed_by: str,
                      reviewed_at: str) -> ReportRecord:
        """Conditional ``open -> reviewed`` when the stored version matches; the
        version is incremented. ``REPORT_NOT_FOUND`` or ``REPORT_STATE_CONFLICT``
        otherwise, with the stored report unchanged."""
        ...


@runtime_checkable
class MaintenanceRepository(Protocol):
    def seed_board(self, board: BoardRecord) -> bool:
        """Conditional put by stable ID. Returns False if it already exists."""
        ...

    def seed_post(self, post: Post, *, search_terms: Sequence[SearchTerm] = (),
                  now: str) -> bool:
        """Create through the normal root/reply path unless the stable ID exists."""
        ...

    def repair_board_counters(self, board_id: Board, *, thread_count: int,
                              message_count: int, expected_version: int) -> None:
        """Version-conditioned counter repair, else ``VERSION_MISMATCH``."""
        ...

    def get_checkpoint(self, job_name: str) -> Checkpoint | None: ...

    def put_checkpoint(self, checkpoint: Checkpoint, *, expected_version: int | None) -> Checkpoint:
        """Conditional on the stored version (None: must be absent)."""
        ...

    def get_schema_version(self) -> int | None: ...

    def put_schema_version(self, version: int, *, now: str) -> None: ...


def new_idempotency_record(scope: IdempotencyScope, *, request_hash: str,
                           response_status: int, response_body: Mapping[str, Any],
                           created_at: str) -> IdempotencyRecord:
    """Build a record that expires 24 hours after ``created_at``."""
    expires = format_timestamp(parse_timestamp(created_at) + IDEMPOTENCY_TTL)
    return IdempotencyRecord(scope, request_hash, response_status, dict(response_body),
                             created_at, expires)


def report_dedupe_expiry(created_at: str) -> str:
    """The reporter/post dedupe window ends 24 hours after the report."""
    return format_timestamp(parse_timestamp(created_at) + REPORT_DEDUPE_TTL)


def fixed_window_start(epoch_seconds: int, window_seconds: int) -> int:
    """Start of the fixed rate window containing ``epoch_seconds``."""
    if window_seconds <= 0:
        raise ValueError("window_seconds must be positive")
    return epoch_seconds - (epoch_seconds % window_seconds)
