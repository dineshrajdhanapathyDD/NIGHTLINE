"""P1 ModerationService: reports, moderator queue, optimistic review (design 1.4, 4.4 AP21-AP23).

* Disabled (``Moderation_Enabled`` false): every method raises 404 ``NOT_FOUND``
  before reading input or storage.
* Report creation needs an active session (server-resolved ``Identity``); any
  role may report. The reason is trimmed to 10-500 characters. The
  ``Idempotency-Key`` follows the post rules: scope ``(actorId, "create_report",
  key)`` and a SHA-256 canonical request hash over ``postId`` and ``reason``.
* Dedupe: the same reporter and post within 24 hours returns the existing open
  report (202, ``existing=True``) and keeps one queue item. A dedupe pointer to a
  report that is no longer open is replaced by a new report.
* Queue and review re-check on every call that the identity is a moderator and
  that the stored user is still an active moderator; otherwise 403 ``FORBIDDEN``
  with no report data.
* Review is ``open -> reviewed`` only at the current ``version``; anything else
  is 409 ``REPORT_VERSION_CONFLICT`` and the report stays unchanged.
* Post content and visibility are never changed here.
"""

from __future__ import annotations

import copy
import os
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from models.entities import PostStatus
from models.public import public_post
from models.validation import (
    REPORTS_PAGE,
    invalid,
    validate_page_limit,
    validate_public_id,
    validate_report_reason,
)
from repositories.ports import (
    ConditionFailedError,
    ConditionReason,
    IdempotencyScope,
    PagePosition,
    ReportPage,
    ReportRecord,
    ReportStatus,
    ReportSummary,
    new_idempotency_record,
)
from services.identity import Identity
from shared.clock import Clock, SystemClock, now_timestamp
from shared.cursors import CursorKeyring, CursorScope, encode_cursor
from shared.errors import ErrorCode, SafeError
from shared.ids import new_public_id

from .boards import decode_position, not_found
from .posts import IdempotencyService, canonical_request_hash, validate_idempotency_key

OP_CREATE_REPORT = "create_report"
REPORTS_CURSOR_KIND = "reports"
REPORT_VERSION_MAX = 1_000_000
ACTIVE = "active"
MODERATOR = "moderator"


@dataclass(frozen=True, slots=True)
class ReportResult:
    status: int
    body: dict[str, Any]
    existing: bool = False  # an equivalent open report was returned
    replayed: bool = False  # an idempotent replay of an earlier response


def public_report_created(report: ReportRecord) -> dict[str, Any]:
    return {"reportId": report.report_id, "postId": report.post_id, "reason": report.reason,
            "status": report.status.value, "createdAt": report.created_at}


def public_report_reviewed(report: ReportRecord) -> dict[str, Any]:
    return {"reportId": report.report_id, "postId": report.post_id,
            "status": report.status.value, "reviewedAt": report.reviewed_at,
            "version": report.version}


def public_queue_item(summary: ReportSummary, post: dict[str, Any] | None) -> dict[str, Any]:
    """Allowlisted queue view: no reporter, reviewer, session, or storage fields."""
    return {"reportId": summary.report_id, "postId": summary.post_id,
            "boardId": summary.board_id.value, "handle": summary.handle,
            "reason": summary.reason, "status": summary.status.value,
            "createdAt": summary.created_at, "reviewedAt": summary.reviewed_at,
            "version": summary.version, "post": post}


def _dependency() -> SafeError:
    return SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE, retryable=True)


def _version_conflict() -> SafeError:
    return SafeError(ErrorCode.REPORT_VERSION_CONFLICT)


def _forbidden() -> SafeError:
    return SafeError(ErrorCode.FORBIDDEN)


def _field(body: Any, name: str) -> Any:
    if not isinstance(body, Mapping):
        raise invalid("body", "Must be a JSON object.")
    return body.get(name)


def validate_report_status(value: Any, field: str = "status") -> ReportStatus:
    """Queue filter; absent means ``open``."""
    if value is None:
        return ReportStatus.OPEN
    if isinstance(value, str) and value in {s.value for s in ReportStatus}:
        return ReportStatus(value)
    raise invalid(field, "Must be one of: open, reviewed.")


def _validate_version(value: Any) -> int:
    if (isinstance(value, bool) or not isinstance(value, int)
            or not 1 <= value <= REPORT_VERSION_MAX):
        raise invalid("version", "Must be the current report version (a positive integer).")
    return value


class ModerationService:
    """``repo`` implements ``ModerationRepository``, ``PostRepository``,
    ``IdempotencyRepository`` and ``SessionRepository.get_user``."""

    def __init__(self, repo: Any, keyring: CursorKeyring, *, enabled: bool,
                 clock: Clock | None = None, new_id: Callable[[], str] | None = None,
                 random_bytes: Callable[[int], bytes] = os.urandom) -> None:
        self._repo = repo
        self._keyring = keyring
        self._enabled = bool(enabled)
        self._clock = clock or SystemClock()
        self._new_id = new_id or (lambda: new_public_id(random_bytes))
        self._idempotency = IdempotencyService(repo)

    @property
    def enabled(self) -> bool:
        return self._enabled

    # ---------------------------------------------------------------- guards

    def _require_enabled(self) -> None:
        if not self._enabled:
            raise not_found()

    @staticmethod
    def _require_identity(identity: Any) -> Identity:
        if not isinstance(identity, Identity):
            raise SafeError(ErrorCode.UNAUTHENTICATED)
        return identity

    def _require_moderator(self, identity: Any) -> Identity:
        """Per-request re-check against the stored user, not the session snapshot."""
        actor = self._require_identity(identity)
        if not actor.is_moderator:
            raise _forbidden()
        user = self._repo.get_user(actor.user_id)
        if user is None or user.status != ACTIVE or user.role != MODERATOR:
            raise _forbidden()
        return actor

    # ---------------------------------------------------------------- AP21

    def create_report(self, identity: Any, post_id: Any, body: Any,
                      idempotency_key: Any) -> ReportResult:
        self._require_enabled()
        actor = self._require_identity(identity)
        key = validate_idempotency_key(idempotency_key)
        target = validate_public_id(post_id, "postId")
        reason = validate_report_reason(_field(body, "reason"))
        scope = IdempotencyScope(actor.user_id, OP_CREATE_REPORT, key)
        request_hash = canonical_request_hash(OP_CREATE_REPORT, {"postId": target, "reason": reason})
        now = now_timestamp(self._clock)

        replay = self._idempotency.replay(scope, request_hash, now)
        if replay is not None:
            return ReportResult(replay.status, replay.body, replayed=True)
        post = self._repo.get_post(target)
        if post is None or post.status is not PostStatus.ACTIVE:
            raise not_found("postId", "Post was not found.")

        existing, replaces = self._open_duplicate(actor.user_id, target, now)
        if existing is not None:
            return self._return_existing(existing, scope, request_hash, now)

        report = ReportRecord(report_id=self._new_id(), post_id=post.post_id,
                              board_id=post.board_id, handle=post.handle,
                              reporter_id=actor.user_id, reason=reason,
                              status=ReportStatus.OPEN, created_at=now)
        response = {"report": public_report_created(report)}
        record = new_idempotency_record(scope, request_hash=request_hash, response_status=202,
                                        response_body=response, created_at=now)
        try:
            self._repo.create_report(report, idempotency=record, now=now,
                                     replaces_report_id=replaces)
        except ConditionFailedError as exc:
            return self._create_conflict(exc.reason, actor.user_id, target, scope,
                                         request_hash, now)
        return ReportResult(202, copy.deepcopy(response))

    def _open_duplicate(self, reporter_id: str, post_id: str,
                        now: str) -> tuple[ReportRecord | None, str | None]:
        """``(open report, None)`` for a live duplicate, else ``(None, stale pointer)``."""
        dedupe = self._repo.get_report_dedupe(reporter_id, post_id)
        if dedupe is None or dedupe.is_expired(now):
            return None, None
        report = self._repo.get_report(dedupe.report_id)
        if report is not None and report.status is ReportStatus.OPEN:
            return report, None
        return None, dedupe.report_id

    def _return_existing(self, report: ReportRecord, scope: IdempotencyScope,
                         request_hash: str, now: str) -> ReportResult:
        response = {"report": public_report_created(report)}
        record = new_idempotency_record(scope, request_hash=request_hash, response_status=202,
                                        response_body=response, created_at=now)
        try:
            self._repo.put_if_absent(record, now=now)
        except ConditionFailedError:
            replay = self._idempotency.replay(scope, request_hash, now)  # 409 on mismatch
            if replay is not None:
                return ReportResult(replay.status, replay.body, replayed=True)
            raise _dependency() from None
        return ReportResult(202, copy.deepcopy(response), existing=True)

    def _create_conflict(self, reason: ConditionReason, reporter_id: str, post_id: str,
                         scope: IdempotencyScope, request_hash: str, now: str) -> ReportResult:
        if reason is ConditionReason.IDEMPOTENCY_EXISTS:
            replay = self._idempotency.replay(scope, request_hash, now)
            if replay is not None:
                return ReportResult(replay.status, replay.body, replayed=True)
            raise _dependency()
        if reason is ConditionReason.POST_NOT_ACTIVE:
            raise not_found("postId", "Post was not found.")
        if reason is ConditionReason.REPORT_DUPLICATE:
            # A concurrent report by the same reporter committed first.
            existing, _ = self._open_duplicate(reporter_id, post_id, now)
            if existing is not None:
                return self._return_existing(existing, scope, request_hash, now)
        raise _dependency()  # REPORT_EXISTS (ID collision) or an unexpected reason

    # ---------------------------------------------------------------- AP22

    @staticmethod
    def queue_scope(status: ReportStatus) -> CursorScope:
        return CursorScope(kind=REPORTS_CURSOR_KIND, scope=f"reports:{status.value}",
                           direction="asc")

    def list_reports(self, identity: Any, *, status: Any = None, cursor: Any = None,
                     limit: Any = None) -> dict[str, Any]:
        self._require_enabled()
        self._require_moderator(identity)
        wanted = validate_report_status(status)
        size = validate_page_limit(limit, REPORTS_PAGE)
        scope = self.queue_scope(wanted)
        after = decode_position(cursor, scope, self._keyring)
        page: ReportPage = self._repo.list_reports(wanted, limit=size, after=after)
        post_ids = list(dict.fromkeys(r.post_id for r in page.reports))
        posts = self._repo.batch_get_posts(post_ids) if post_ids else {}
        items = []
        for summary in page.reports:
            post = posts.get(summary.post_id)
            items.append(public_queue_item(summary, None if post is None else public_post(post)))
        return {"reports": items, "page": self._page_body(page.next_position, scope)}

    def _page_body(self, position: PagePosition | None, scope: CursorScope) -> dict[str, Any]:
        next_cursor = None if position is None else encode_cursor(position.to_cursor(), scope,
                                                                  self._keyring)
        return {"hasMore": next_cursor is not None, "nextCursor": next_cursor}

    # ---------------------------------------------------------------- AP23

    def review_report(self, identity: Any, report_id: Any, body: Any) -> dict[str, Any]:
        self._require_enabled()
        actor = self._require_moderator(identity)
        rid = validate_public_id(report_id, "reportId")
        if _field(body, "status") != ReportStatus.REVIEWED.value:
            raise invalid("status", "Must be reviewed.")
        version = _validate_version(_field(body, "version"))
        now = now_timestamp(self._clock)
        try:
            updated = self._repo.review_report(rid, expected_version=version,
                                               reviewed_by=actor.user_id, reviewed_at=now)
        except ConditionFailedError as exc:
            if exc.reason is ConditionReason.REPORT_NOT_FOUND:
                raise not_found("reportId", "Report was not found.") from None
            if exc.reason is ConditionReason.REPORT_STATE_CONFLICT:
                raise _version_conflict() from None
            raise _dependency() from None
        return {"report": public_report_reviewed(updated)}


__all__ = [
    "ModerationService",
    "OP_CREATE_REPORT",
    "REPORTS_CURSOR_KIND",
    "ReportResult",
    "public_queue_item",
    "public_report_created",
    "public_report_reviewed",
    "validate_report_status",
]
