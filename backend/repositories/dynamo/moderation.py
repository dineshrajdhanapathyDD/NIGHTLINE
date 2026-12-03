"""P1 ModerationRepository over the single table (design 4.2, 4.4 AP21-AP23, 4.5).

Items:

* ``REPORT#<reportId> / META``: ``reportId``, ``postId``, ``boardId``, ``handle``,
  ``reporterId``, ``reason``, ``status``, ``createdAt``, ``reviewedAt``,
  ``reviewedBy``, ``version`` plus the sparse queue keys
  ``GSI3PK = REPORT_STATUS#<status>`` and ``GSI3SK = <createdAt>#<reportId>``.
* ``REPORT_DEDUPE#<reporterId>#<postId> / META``: ``reportId``, ``status``,
  ``expiresAt``, ``expiresAtEpoch`` (and the table TTL attribute).

Sparse GSI 3 ``ReportsByStatus``: partition ``GSI3PK``, sort ``GSI3SK`` (both
strings), INCLUDE projection of ``reportId``, ``postId``, ``boardId``, ``handle``,
``reason``, ``status``, ``createdAt``, ``reviewedAt``, ``version``. Only report
items carry the GSI3 attributes; no P0 item does.

AP21 is one transaction: post ConditionCheck, report Put, dedupe conditional
Put, and the idempotency Put. AP22 is one ascending index Query. AP23 is one
conditional UpdateItem on ``status = open AND version = :expected`` that also
moves ``GSI3PK`` to the new status partition.
"""

from __future__ import annotations

from typing import Any, Sequence

from botocore.exceptions import ClientError

from models.entities import PostStatus

from ..ports import (
    REPORTS_PAGE_MAX,
    ConditionFailedError,
    ConditionReason,
    IdempotencyRecord,
    PagePosition,
    ReportDedupe,
    ReportPage,
    ReportRecord,
    ReportStatus,
    ReportSummary,
    report_dedupe_expiry,
)
from .idempotency import idempotency_transact_item
from .table import (
    PK,
    SK,
    TTL_ATTRIBUTE,
    DynamoTable,
    StorageUnavailableError,
    TransactItem,
    epoch_seconds,
    position_from_sort_key,
    post_key,
    sort_position,
)

GSI3PK, GSI3SK = "GSI3PK", "GSI3SK"
REPORTS_BY_STATUS_INDEX = "ReportsByStatus"
REPORTS_BY_STATUS_PROJECTION: tuple[str, ...] = (
    "reportId", "postId", "boardId", "handle", "reason", "status", "createdAt",
    "reviewedAt", "version",
)

# Same order as the in-memory adapter checks them.
_CREATE_PRECEDENCE: tuple[ConditionReason, ...] = (
    ConditionReason.IDEMPOTENCY_EXISTS,
    ConditionReason.POST_NOT_ACTIVE,
    ConditionReason.REPORT_DUPLICATE,
    ConditionReason.REPORT_EXISTS,
)
_ABSENT = {"#pk": PK}


def report_key(report_id: str) -> dict[str, str]:
    return {PK: f"REPORT#{report_id}", SK: "META"}


def report_dedupe_key(reporter_id: str, post_id: str) -> dict[str, str]:
    return {PK: f"REPORT_DEDUPE#{reporter_id}#{post_id}", SK: "META"}


def report_status_pk(status: ReportStatus) -> str:
    return f"REPORT_STATUS#{ReportStatus(status).value}"


def report_item(report: ReportRecord) -> dict[str, Any]:
    return {
        **report_key(report.report_id), "entityType": "REPORT",
        "reportId": report.report_id, "postId": report.post_id,
        "boardId": report.board_id.value, "handle": report.handle,
        "reporterId": report.reporter_id, "reason": report.reason,
        "status": report.status.value, "createdAt": report.created_at,
        "reviewedAt": report.reviewed_at, "reviewedBy": report.reviewed_by,
        "version": report.version,
        GSI3PK: report_status_pk(report.status),
        GSI3SK: sort_position(report.created_at, report.report_id),
    }


def report_from_item(item: dict[str, Any]) -> ReportRecord:
    return ReportRecord(
        report_id=item["reportId"], post_id=item["postId"], board_id=item["boardId"],
        handle=item["handle"], reporter_id=item["reporterId"], reason=item["reason"],
        status=item["status"], created_at=item["createdAt"],
        reviewed_at=item.get("reviewedAt"), reviewed_by=item.get("reviewedBy"),
        version=int(item["version"]))


def summary_from_item(item: dict[str, Any]) -> ReportSummary:
    return ReportSummary(
        report_id=item["reportId"], post_id=item["postId"], board_id=item["boardId"],
        handle=item["handle"], reason=item["reason"], status=item["status"],
        created_at=item["createdAt"], reviewed_at=item.get("reviewedAt"),
        version=int(item["version"]))


def _transact(table: DynamoTable, items: Sequence[TransactItem]) -> None:
    """One TransactWriteItems call mapped with the moderation reason precedence.

    A cancellation without a failed condition (for example ``TransactionConflict``)
    propagates unchanged because it is retryable, not a domain conflict.
    """
    table.work.transact_write += 1
    try:
        table.client.transact_write_items(TransactItems=[dict(i.request) for i in items])
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") != "TransactionCanceledException":
            raise
        outcomes = error.response.get("CancellationReasons") or []
        failed = [entry.reason for entry, outcome in zip(items, outcomes)
                  if outcome.get("Code") == "ConditionalCheckFailed"]
        if not failed:
            raise
        raise ConditionFailedError(min(failed, key=_CREATE_PRECEDENCE.index)) from None


class DynamoModerationStore:
    def __init__(self, table: DynamoTable) -> None:
        self._t = table

    # ---------------------------------------------------------------- AP21

    def create_report(self, report: ReportRecord, *, idempotency: IdempotencyRecord | None,
                      now: str, replaces_report_id: str | None = None) -> None:
        if report.status is not ReportStatus.OPEN or report.version != 1:
            raise ValueError("a new report must be open at version 1")
        t = self._t
        items: list[TransactItem] = []
        if idempotency is not None:
            items.append(idempotency_transact_item(t, idempotency, now))
        items.append(TransactItem(
            t.t_check(post_key(report.post_id),
                      condition="attribute_exists(#pk) AND #status = :active AND #postId = :postId",
                      names={**_ABSENT, "#status": "status", "#postId": "postId"},
                      values={":active": PostStatus.ACTIVE.value, ":postId": report.post_id}),
            ConditionReason.POST_NOT_ACTIVE))
        items.append(TransactItem(
            t.t_put(report_item(report), condition="attribute_not_exists(#pk)", names=_ABSENT),
            ConditionReason.REPORT_EXISTS))
        expires_at = report_dedupe_expiry(report.created_at)
        ttl = epoch_seconds(expires_at)
        dedupe_condition = "attribute_not_exists(#pk) OR #exp <= :now"
        dedupe_values: dict[str, Any] = {":now": now}
        dedupe_names = {**_ABSENT, "#exp": "expiresAt"}
        if replaces_report_id is not None:
            dedupe_condition += " OR #rid = :replaces"
            dedupe_values[":replaces"] = replaces_report_id
            dedupe_names["#rid"] = "reportId"
        items.append(TransactItem(
            t.t_put({**report_dedupe_key(report.reporter_id, report.post_id),
                     "entityType": "REPORT_DEDUPE", "reportId": report.report_id,
                     "status": ReportStatus.OPEN.value, "expiresAt": expires_at,
                     "expiresAtEpoch": ttl, TTL_ATTRIBUTE: ttl},
                    condition=dedupe_condition, names=dedupe_names, values=dedupe_values),
            ConditionReason.REPORT_DUPLICATE))
        _transact(t, items)

    def get_report(self, report_id: str) -> ReportRecord | None:
        item = self._t.get_item(report_key(report_id), consistent=True)
        return None if item is None else report_from_item(item)

    def get_report_dedupe(self, reporter_id: str, post_id: str) -> ReportDedupe | None:
        item = self._t.get_item(report_dedupe_key(reporter_id, post_id), consistent=True)
        if item is None:
            return None
        return ReportDedupe(reporter_id, post_id, item["reportId"], item["expiresAt"])

    # ---------------------------------------------------------------- AP22

    def list_reports(self, status: ReportStatus, *, limit: int,
                     after: PagePosition | None = None) -> ReportPage:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= REPORTS_PAGE_MAX:
            raise ValueError(f"limit must be an integer from 1 to {REPORTS_PAGE_MAX}")
        wanted = ReportStatus(status)
        names = {"#pk": GSI3PK, "#sk": GSI3SK}
        values: dict[str, Any] = {":pk": report_status_pk(wanted)}
        condition = "#pk = :pk"
        if after is not None:
            condition += " AND #sk > :after"
            values[":after"] = sort_position(after.created_at, after.post_id)
        result = self._t.query(index=REPORTS_BY_STATUS_INDEX, key_condition=condition,
                               names=names, values=values, limit=limit + 1, forward=True)
        window = result["Items"][:limit + 1]
        if len(window) > limit:
            window = window[:limit]
            next_position: PagePosition | None = position_from_sort_key(window[-1][GSI3SK])
        elif result["LastEvaluatedKey"] is not None and window:
            next_position = position_from_sort_key(window[-1][GSI3SK])
        else:
            next_position = None
        # The index is eventually consistent: skip an entry whose projected
        # status no longer matches the partition it was read from.
        reports = tuple(summary_from_item(i) for i in window if i.get("status") == wanted.value)
        return ReportPage(reports, next_position)

    # ---------------------------------------------------------------- AP23

    def review_report(self, report_id: str, *, expected_version: int, reviewed_by: str,
                      reviewed_at: str) -> ReportRecord:
        try:
            item = self._t.update(
                report_key(report_id),
                update=("SET #status = :reviewed, #reviewedAt = :at, #reviewedBy = :by,"
                        " #version = :next, #gsi3pk = :pk"),
                condition="attribute_exists(#pk) AND #status = :open AND #version = :expected",
                names={**_ABSENT, "#status": "status", "#reviewedAt": "reviewedAt",
                       "#reviewedBy": "reviewedBy", "#version": "version", "#gsi3pk": GSI3PK},
                values={":reviewed": ReportStatus.REVIEWED.value, ":open": ReportStatus.OPEN.value,
                        ":at": reviewed_at, ":by": reviewed_by, ":expected": expected_version,
                        ":next": expected_version + 1,
                        ":pk": report_status_pk(ReportStatus.REVIEWED)},
                reason=ConditionReason.REPORT_STATE_CONFLICT, return_values="ALL_NEW")
        except ConditionFailedError:
            if self._t.get_item(report_key(report_id), consistent=True) is None:
                raise ConditionFailedError(ConditionReason.REPORT_NOT_FOUND) from None
            raise
        if item is None:
            raise StorageUnavailableError("review update returned no attributes")
        return report_from_item(item)
