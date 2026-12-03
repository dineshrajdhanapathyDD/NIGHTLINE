import { useCallback, useState } from "react";
import { Link } from "react-router";
import type { ApiError } from "../../lib/api/errors";
import type { QueueReport, ReportStatus, ReportsResponse, ReviewedReport } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { BUTTON_CLASS, LINK_CLASS, SafeErrorNotice } from "../community/SafeErrorNotice";
import { Timestamp } from "../community/Timestamp";
import { toApiError, useLatestLoad } from "../community/useLatestLoad";
import {
  ADVISORY_LABEL,
  AdvisoryBadge,
  REPORT_STATUS_LABELS,
  ReportStatusBadge,
  USER_REPORT_LABEL,
  UserReportBadge,
} from "./ReportBadges";

/**
 * P1 moderator queue at `/moderation` (Requirements 10.5-10.9, 10.11).
 *
 * - Moderator sessions only. Anyone else sees "moderator session required" and
 *   no request is made; the server still re-checks the role on every call.
 * - Status filter (open/reviewed), oldest first as the API returns them, with
 *   "Load more" via the opaque cursor.
 * - Each item shows the reported post content, board, author handle, reason,
 *   report time, status, and a link to the root thread. Reporter identity is
 *   never part of the response and is never shown.
 * - "Mark reviewed" asks for confirmation, then sends the item's current
 *   version. A 409 `REPORT_VERSION_CONFLICT` reloads the queue so the moderator
 *   sees the current state before acting again.
 */

export const MODERATOR_REQUIRED = "A moderator session is required to view the report queue.";
export const LOCAL_MODERATION_NOTE =
  "Local mode has no moderator sessions because demo access is not available locally. " +
  "Reports submitted here are saved in this browser until you reset local data, but reviewing them needs a moderator session on a deployed BBS.";

const FILTERS: readonly ReportStatus[] = ["open", "reviewed"];

export interface ModerationQueueProps {
  /** Reports per page. Omit to use the API default (20). */
  readonly pageSize?: number;
}

export function ModerationQueue({ pageSize }: ModerationQueueProps) {
  const { status, session, notice } = useSession();
  const { mode } = useFeatures();

  if (status === "restoring" || status === "unknown") {
    return (
      <section aria-labelledby="moderation-title" aria-busy="true">
        <h1 id="moderation-title" className="text-2xl text-primary">Moderation queue</h1>
        <p role="status" className="mt-2 text-text-muted">Checking session...</p>
      </section>
    );
  }
  if (status !== "active" || session === null || session.role !== "moderator") {
    return (
      <section aria-labelledby="moderation-title" className="flex flex-col gap-3" data-testid="moderation-forbidden">
        <h1 id="moderation-title" className="text-2xl text-primary">Moderation queue</h1>
        <p className="text-text-bright">{MODERATOR_REQUIRED}</p>
        {status !== "active" && notice !== null && <p>{notice}</p>}
        {mode === "local" && <p className="text-info" data-testid="moderation-local-note">{LOCAL_MODERATION_NOTE}</p>}
        <div className="flex flex-wrap gap-4">
          {status !== "active" && (
            <Link to="/enter" className={`${BUTTON_CLASS} border-primary text-primary`}>
              Enter the BBS
            </Link>
          )}
          <Link to="/boards" className={LINK_CLASS}>
            Back to boards
          </Link>
        </div>
      </section>
    );
  }
  return <ModeratorQueue key={session.handle} pageSize={pageSize} />;
}

function Legend() {
  return (
    <details className="border border-border p-3">
      <summary className="min-h-11 cursor-pointer content-center text-text-bright">Moderation labels</summary>
      <dl className="mt-2 grid gap-2 sm:grid-cols-[auto_1fr]">
        <dt><UserReportBadge /></dt>
        <dd>{USER_REPORT_LABEL}: sent by a community member. Moderators never see who sent it.</dd>
        <dt><AdvisoryBadge /></dt>
        <dd>{ADVISORY_LABEL}: advisory Sysop text. It never changes posts or reports.</dd>
        <dt><ReportStatusBadge status="open" /></dt>
        <dd>{REPORT_STATUS_LABELS.open}: waiting for a moderator.</dd>
        <dt><ReportStatusBadge status="reviewed" /></dt>
        <dd>{REPORT_STATUS_LABELS.reviewed}: a moderator marked it reviewed. The post is unchanged.</dd>
      </dl>
    </details>
  );
}

interface Conflict {
  readonly reportId: string;
  readonly error: ApiError;
}

function ModeratorQueue({ pageSize }: { readonly pageSize?: number }) {
  const { client } = useFeatures();
  const [filter, setFilter] = useState<ReportStatus>("open");
  const [reviewed, setReviewed] = useState<Readonly<Record<string, ReviewedReport>>>({});
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => client.listReports({ status: filter, limit: pageSize }, { signal }),
    [client, filter, pageSize],
  );
  const { state, retry, loadMore } = useLatestLoad<ReportsResponse>(load);

  const choose = (next: ReportStatus) => {
    if (next === filter) return;
    setReviewed({});
    setConflict(null);
    setFilter(next);
  };

  const onLoadMore = () =>
    loadMore(async (current, signal) => {
      if (current.page.nextCursor === null) return current;
      const next = await client.listReports(
        { status: filter, cursor: current.page.nextCursor, limit: pageSize },
        { signal },
      );
      const seen = new Set(current.reports.map((r) => r.reportId));
      return { reports: [...current.reports, ...next.reports.filter((r) => !seen.has(r.reportId))], page: next.page };
    });

  const onReviewed = (report: ReviewedReport) => {
    setConflict(null);
    setReviewed((prev) => ({ ...prev, [report.reportId]: report }));
  };

  const onConflict = (reportId: string, error: ApiError) => {
    setReviewed({});
    setConflict({ reportId, error });
    retry();
  };

  const label = REPORT_STATUS_LABELS[filter].toLowerCase();

  return (
    <section aria-labelledby="moderation-title" aria-busy={state.status === "loading"} className="flex flex-col gap-4">
      <h1 id="moderation-title" className="text-2xl text-primary">Moderation queue</h1>
      <p className="text-text-muted">
        Human review of user reports, oldest first. Reviewing a report never edits or hides the post.
      </p>
      <Legend />
      <div role="group" aria-label="Report status filter" className="flex flex-wrap gap-2">
        {FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            className={`${BUTTON_CLASS} ${filter === value ? "border-secondary text-secondary" : ""}`}
            onClick={() => choose(value)}
          >
            {REPORT_STATUS_LABELS[value]} reports
          </button>
        ))}
      </div>
      {conflict !== null && (
        <div className="flex flex-col gap-1" data-testid="review-conflict">
          <SafeErrorNotice error={conflict.error} />
          <p className="text-text-bright">
            Report <span className="break-all">{conflict.reportId}</span> changed before your review was saved. The
            queue was reloaded with its current state; check the report before acting again.
          </p>
        </div>
      )}
      {state.status === "loading" && (
        <p role="status" className="text-text-muted">Loading reports...</p>
      )}
      {state.status === "error" && (
        <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading reports" />
      )}
      {state.status === "ready" && (
        <>
          {state.data.reports.length === 0 ? (
            <div className="flex flex-col gap-2">
              <p role="status" data-testid="moderation-empty">No {label} reports.</p>
              <div>
                <button
                  type="button"
                  className={BUTTON_CLASS}
                  onClick={() => choose(filter === "open" ? "reviewed" : "open")}
                >
                  Show {filter === "open" ? "reviewed" : "open"} reports
                </button>
              </div>
            </div>
          ) : (
            <ol className="flex flex-col gap-3" aria-label={`${REPORT_STATUS_LABELS[filter]} reports`}>
              {state.data.reports.map((item) => (
                <QueueItem
                  key={item.reportId}
                  item={withReview(item, reviewed[item.reportId])}
                  onReviewed={onReviewed}
                  onConflict={onConflict}
                />
              ))}
            </ol>
          )}
          {state.data.page.hasMore && state.more.status !== "error" && (
            <div>
              <button
                type="button"
                className={BUTTON_CLASS}
                disabled={state.more.status === "loading"}
                onClick={onLoadMore}
              >
                {state.more.status === "loading" ? "Loading more..." : "Load more reports"}
              </button>
            </div>
          )}
          {state.more.status === "error" && (
            <SafeErrorNotice error={state.more.error} onRetry={onLoadMore} retryLabel="Retry loading more" />
          )}
        </>
      )}
      <Link to="/boards" className={LINK_CLASS}>
        Back to boards
      </Link>
    </section>
  );
}

/** Applies a confirmed review result when it is newer than the loaded item. */
function withReview(item: QueueReport, review: ReviewedReport | undefined): QueueReport {
  if (review === undefined || review.version <= item.version) return item;
  return { ...item, status: review.status, reviewedAt: review.reviewedAt, version: review.version };
}

type ReviewState =
  | { readonly status: "idle" }
  | { readonly status: "confirming" }
  | { readonly status: "pending" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "done" };

interface QueueItemProps {
  readonly item: QueueReport;
  readonly onReviewed: (report: ReviewedReport) => void;
  readonly onConflict: (reportId: string, error: ApiError) => void;
}

function QueueItem({ item, onReviewed, onConflict }: QueueItemProps) {
  const { client } = useFeatures();
  const [review, setReview] = useState<ReviewState>({ status: "idle" });

  async function confirm() {
    if (review.status === "pending") return;
    setReview({ status: "pending" });
    try {
      const { report } = await client.reviewReport(item.reportId, { version: item.version });
      setReview({ status: "done" });
      onReviewed(report);
    } catch (raw) {
      const error = toApiError(raw);
      if (error.code === "REPORT_VERSION_CONFLICT") {
        onConflict(item.reportId, error);
        return;
      }
      setReview({ status: "error", error });
    }
  }

  const post = item.post;
  return (
    <li className="flex flex-col gap-2 border border-border p-3" data-testid="report-item">
      <div className="flex flex-wrap items-center gap-2">
        <UserReportBadge />
        <ReportStatusBadge status={item.status} />
        <span className="break-all text-text-muted">Report {item.reportId}</span>
      </div>
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt className="text-text-muted">Reason</dt>
        <dd className="whitespace-pre-wrap break-words text-text-bright" data-testid="report-reason">{item.reason}</dd>
        <dt className="text-text-muted">Board</dt>
        <dd>{item.boardId}</dd>
        <dt className="text-text-muted">Author</dt>
        <dd className="text-secondary">{item.handle}</dd>
        <dt className="text-text-muted">Reported at</dt>
        <dd><Timestamp value={item.createdAt} /></dd>
        {item.reviewedAt !== null && (
          <>
            <dt className="text-text-muted">Reviewed at</dt>
            <dd><Timestamp value={item.reviewedAt} /></dd>
          </>
        )}
      </dl>
      <div className="border border-border p-2" data-testid="report-post">
        <p className="text-text-muted">Reported post</p>
        {post === null ? (
          <p>The reported post is no longer available.</p>
        ) : (
          <>
            {post.title !== null && <p className="break-words text-text-bright">{post.title}</p>}
            <p className="whitespace-pre-wrap break-words">{post.content}</p>
          </>
        )}
      </div>
      <div className="flex flex-wrap gap-4">
        {post !== null ? (
          <Link to={`/threads/${encodeURIComponent(post.threadId)}`} className={LINK_CLASS}>
            Open root thread
          </Link>
        ) : (
          <Link to={`/boards/${encodeURIComponent(item.boardId)}`} className={LINK_CLASS}>
            Open board {item.boardId}
          </Link>
        )}
      </div>
      {item.status === "open" && review.status === "idle" && (
        <div>
          <button type="button" className={BUTTON_CLASS} onClick={() => setReview({ status: "confirming" })}>
            Mark reviewed
          </button>
        </div>
      )}
      {review.status === "confirming" && (
        <div className="flex flex-col gap-2 border border-secondary p-2" data-testid="review-confirm">
          <p className="text-secondary">Mark this report reviewed? The post itself is not changed.</p>
          <div className="flex flex-wrap gap-4">
            <button type="button" className={`${BUTTON_CLASS} border-primary text-primary`} onClick={() => void confirm()}>
              Confirm mark reviewed
            </button>
            <button type="button" className={BUTTON_CLASS} onClick={() => setReview({ status: "idle" })}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {review.status === "pending" && (
        <p role="status" className="text-text-muted">Saving review...</p>
      )}
      {review.status === "error" && (
        <SafeErrorNotice error={review.error} onRetry={() => void confirm()} retryLabel="Retry marking reviewed" />
      )}
      {review.status === "done" && (
        <p role="status" className="text-primary" data-testid="review-success">
          Report marked reviewed.
        </p>
      )}
    </li>
  );
}
