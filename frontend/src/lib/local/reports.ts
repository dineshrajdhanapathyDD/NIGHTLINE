/**
 * Local_Mode twin of the P1 ModerationService (backend `services/moderation.py`,
 * `handlers/moderation.py`; Requirements 10.3-10.8, 15.4).
 *
 * - Disabled (Moderation_Enabled false): every operation is 404 `NOT_FOUND`
 *   before input or storage is read, like the gated backend routes.
 * - Report creation needs an active session; any role may report. The reason
 *   is trimmed to 10-500 code points. Idempotent replays are handled by the
 *   local client with the caller's `MutationIntent`.
 * - Dedupe: the same reporter and post within 24 hours of the reporter's latest
 *   report returns that report while it is still open. A reviewed one is
 *   replaced by a new report.
 * - Queue and review need the `moderator` role, else 403 `FORBIDDEN` with no
 *   report data. The queue is `createdAt ASC, reportId ASC` per status with an
 *   opaque status-scoped cursor and the backend page limits.
 * - Review is `open -> reviewed` at the current `version` only; anything else is
 *   409 `REPORT_VERSION_CONFLICT` and the stored report is unchanged.
 * - Reports live in the `reports` member of the versioned local namespace, so
 *   the confirmation-protected reset clears them with local posts. The reporter
 *   key is stored for dedupe but never returned. Post content is never changed.
 *
 * Local_Mode has no moderator session (demo access is refused locally), so in
 * the browser the queue and review always answer 403. The moderator rules are
 * still implemented and tested here with an explicit actor.
 */

import {
  REPORT_STATUSES,
  parsePost,
  type CreatedReportResponse,
  type Post,
  type QueueReport,
  type ReportStatus,
  type ReportsResponse,
  type ReviewedReportResponse,
  type Role,
} from "../api/schemas";
import { decodeCursor, encodeCursor, invalidCursor } from "./cursor";
import { localError, validationError } from "./errors";
import { readNamespace, writeNamespaceMember, type LocalStorageLike } from "./repository";
import {
  PUBLIC_ID_PATTERN,
  REPORTS_PAGE,
  isBoardId,
  validatePageLimit,
  validatePublicId,
  validateReportReason,
} from "./validation";

export const REPORT_DEDUPE_MS = 24 * 60 * 60 * 1000;
export const REPORT_VERSION_MAX = 1_000_000;
const CURSOR_KIND = "reports";

/** The server-resolved caller. `reporter` is a stable per-session key (the handle locally). */
export interface ReportActor {
  readonly reporter: string;
  readonly role: Role;
}

/** Stored form. `reporter` and `reviewedBy` are internal and never returned. */
interface StoredReport {
  readonly reportId: string;
  readonly postId: string;
  readonly boardId: Post["boardId"];
  readonly handle: string;
  readonly reporter: string;
  readonly reason: string;
  readonly status: ReportStatus;
  readonly createdAt: string;
  readonly reviewedAt: string | null;
  readonly reviewedBy: string | null;
  readonly version: number;
}

export interface LocalReportsOptions {
  readonly storage: LocalStorageLike;
  readonly enabled: boolean;
  /** Resolves a public post ID to the current post (seed or local). */
  readonly findPost: (postId: string) => Post | undefined;
  readonly now?: () => number;
  /** Generates the ID for the n-th local report (1-based). Must be UUID-compatible. */
  readonly newReportId?: (sequence: number) => string;
}

export interface LocalReportsQuery {
  readonly status?: unknown;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface LocalReports {
  create(actor: ReportActor, postId: string, body: { readonly reason: unknown }): CreatedReportResponse;
  list(actor: ReportActor, query?: LocalReportsQuery): ReportsResponse;
  review(actor: ReportActor, reportId: string, body: { readonly status: unknown; readonly version: unknown }): ReviewedReportResponse;
}

/** Deterministic local report IDs: `10ca0000-0000-4000-a000-<12-digit sequence>`. */
export function defaultLocalReportId(sequence: number): string {
  return `10ca0000-0000-4000-a000-${String(sequence).padStart(12, "0")}`;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/** Validates one stored entry; anything malformed is ignored rather than trusted. */
function readStored(value: unknown): StoredReport | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const status = r.status;
  if (
    typeof r.reportId !== "string" || !PUBLIC_ID_PATTERN.test(r.reportId) ||
    typeof r.postId !== "string" || !PUBLIC_ID_PATTERN.test(r.postId) ||
    !isBoardId(r.boardId) || typeof r.handle !== "string" || typeof r.reporter !== "string" ||
    typeof r.reason !== "string" ||
    typeof status !== "string" || !(REPORT_STATUSES as readonly string[]).includes(status) ||
    !isTimestamp(r.createdAt) ||
    !(r.reviewedAt === null || isTimestamp(r.reviewedAt)) ||
    !(r.reviewedBy === null || typeof r.reviewedBy === "string") ||
    typeof r.version !== "number" || !Number.isSafeInteger(r.version) || r.version < 1
  ) {
    return null;
  }
  try {
    validateReportReason(r.reason);
  } catch {
    return null;
  }
  return {
    reportId: r.reportId,
    postId: r.postId,
    boardId: r.boardId,
    handle: r.handle,
    reporter: r.reporter,
    reason: r.reason,
    status: status as ReportStatus,
    createdAt: r.createdAt,
    reviewedAt: r.reviewedAt,
    reviewedBy: r.reviewedBy,
    version: r.version,
  };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const queueOrder = (a: StoredReport, b: StoredReport): number =>
  compare(a.createdAt, b.createdAt) || compare(a.reportId, b.reportId);

function validateStatus(value: unknown): ReportStatus {
  if (value === undefined || value === null) return "open";
  if (typeof value === "string" && (REPORT_STATUSES as readonly string[]).includes(value)) return value as ReportStatus;
  throw validationError("status", "Must be one of: open, reviewed.");
}

function validateVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > REPORT_VERSION_MAX) {
    throw validationError("version", "Must be the current report version (a positive integer).");
  }
  return value;
}

function requireModerator(actor: ReportActor | null): void {
  if (actor === null) throw localError("UNAUTHENTICATED");
  if (actor.role !== "moderator") throw localError("FORBIDDEN");
}

export function createLocalReports(options: LocalReportsOptions): LocalReports {
  const { storage, enabled, findPost } = options;
  const now = options.now ?? Date.now;
  const newReportId = options.newReportId ?? defaultLocalReportId;

  function requireEnabled(): void {
    if (!enabled) throw localError("NOT_FOUND");
  }

  function stored(): StoredReport[] {
    const ns = readNamespace(storage);
    if (ns === null || !Array.isArray(ns.reports)) return [];
    const seen = new Set<string>();
    const result: StoredReport[] = [];
    for (const value of ns.reports) {
      const report = readStored(value);
      if (report === null || seen.has(report.reportId)) continue;
      seen.add(report.reportId);
      result.push(report);
    }
    return result;
  }

  function save(reports: readonly StoredReport[]): void {
    writeNamespaceMember(storage, "reports", reports);
  }

  function timestamp(): string {
    const ms = now();
    if (!Number.isFinite(ms)) throw new RangeError("Local clock returned an invalid time.");
    return new Date(ms).toISOString();
  }

  function created(report: StoredReport): CreatedReportResponse {
    return {
      report: {
        reportId: report.reportId,
        postId: report.postId,
        reason: report.reason,
        status: report.status,
        createdAt: report.createdAt,
      },
    };
  }

  function queueItem(report: StoredReport): QueueReport {
    const post = findPost(report.postId);
    return {
      reportId: report.reportId,
      postId: report.postId,
      boardId: report.boardId,
      handle: report.handle,
      reason: report.reason,
      status: report.status,
      createdAt: report.createdAt,
      reviewedAt: report.reviewedAt,
      version: report.version,
      post: post === undefined ? null : parsePost(post),
    };
  }

  return {
    create(actor, rawPostId, body) {
      requireEnabled();
      const postId = validatePublicId(rawPostId, "postId");
      const reason = validateReportReason(body.reason);
      const post = findPost(postId);
      if (post === undefined || post.status !== "active") {
        throw localError("NOT_FOUND", { postId: "Post was not found." });
      }
      const at = timestamp();
      const reports = stored();
      const latest = reports
        .filter((r) => r.reporter === actor.reporter && r.postId === postId)
        .sort(queueOrder)
        .at(-1);
      if (latest !== undefined && Date.parse(latest.createdAt) + REPORT_DEDUPE_MS > Date.parse(at) && latest.status === "open") {
        return created(latest);
      }
      let sequence = reports.length + 1;
      let reportId = newReportId(sequence).toLowerCase();
      while (reports.some((r) => r.reportId === reportId)) {
        sequence += 1;
        reportId = newReportId(sequence).toLowerCase();
      }
      const report: StoredReport = {
        reportId,
        postId: post.postId,
        boardId: post.boardId,
        handle: post.handle,
        reporter: actor.reporter,
        reason,
        status: "open",
        createdAt: at,
        reviewedAt: null,
        reviewedBy: null,
        version: 1,
      };
      save([...reports, report]);
      return created(report);
    },

    list(actor, query = {}) {
      requireEnabled();
      requireModerator(actor);
      const status = validateStatus(query.status);
      const limit = validatePageLimit(query.limit, REPORTS_PAGE);
      const scope = `reports:${status}`;
      const sorted = stored().filter((r) => r.status === status).sort(queueOrder);
      let start = 0;
      if (query.cursor !== undefined) {
        const { a, i } = decodeCursor(query.cursor, CURSOR_KIND, scope);
        if (typeof a !== "string" || typeof i !== "string") throw invalidCursor();
        start = sorted.findIndex((r) => (compare(r.createdAt, a) || compare(r.reportId, i)) > 0);
        if (start === -1) start = sorted.length;
      }
      const items = sorted.slice(start, start + limit);
      const last = items.at(-1);
      const next =
        start + limit < sorted.length && last !== undefined
          ? encodeCursor(CURSOR_KIND, scope, { a: last.createdAt, i: last.reportId })
          : null;
      return { reports: items.map(queueItem), page: { hasMore: next !== null, nextCursor: next } };
    },

    review(actor, rawReportId, body) {
      requireEnabled();
      requireModerator(actor);
      const reportId = validatePublicId(rawReportId, "reportId");
      if (body.status !== "reviewed") throw validationError("status", "Must be reviewed.");
      const version = validateVersion(body.version);
      const reports = stored();
      const index = reports.findIndex((r) => r.reportId === reportId);
      const current = reports[index];
      if (current === undefined) throw localError("NOT_FOUND", { reportId: "Report was not found." });
      if (current.status !== "open" || current.version !== version) throw localError("REPORT_VERSION_CONFLICT");
      const updated: StoredReport = {
        ...current,
        status: "reviewed",
        reviewedAt: timestamp(),
        reviewedBy: actor.reporter,
        version: current.version + 1,
      };
      save(reports.map((r, i) => (i === index ? updated : r)));
      return {
        report: {
          reportId: updated.reportId,
          postId: updated.postId,
          status: updated.status,
          reviewedAt: updated.reviewedAt,
          version: updated.version,
        },
      };
    },
  };
}
