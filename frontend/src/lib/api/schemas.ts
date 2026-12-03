/**
 * Hand-written response schema checks for the public API types
 * (design 8.1-8.6; requirements API Contract).
 *
 * Each parser builds a new allowlisted object, so unexpected members in a
 * response (for example an internal key) are never copied into client state.
 * A malformed response throws SchemaError, which the client maps to an
 * `INVALID_RESPONSE` ApiError.
 */

export const BOARD_IDS = ["TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"] as const;
export type BoardId = (typeof BOARD_IDS)[number];

export const ROLES = ["guest", "member", "moderator"] as const;
export type Role = (typeof ROLES)[number];

export const SYSOP_MODES = ["live", "fallback"] as const;
export type SysopMode = (typeof SYSOP_MODES)[number];

export const AVAILABILITY_STATUSES = ["available", "degraded", "unavailable"] as const;
export type AvailabilityStatus = (typeof AVAILABILITY_STATUSES)[number];

export interface Session {
  readonly handle: string;
  readonly role: Role;
  readonly expiresAt: string;
}

export interface SessionResponse {
  readonly session: Session;
}

export interface Board {
  readonly boardId: BoardId;
  readonly name: string;
  readonly description: string;
  readonly threadCount: number | null;
  readonly messageCount: number | null;
  readonly latestActivityAt: string | null;
}

export interface BoardsResponse {
  readonly boards: readonly Board[];
  readonly unavailable: readonly string[];
}

export interface BoardResponse {
  readonly board: Board;
}

export interface Post {
  readonly postId: string;
  readonly boardId: BoardId;
  readonly threadId: string;
  readonly handle: string;
  readonly title: string | null;
  readonly content: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: "active";
}

export interface Page {
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface BoardPostsResponse {
  readonly posts: readonly Post[];
  readonly page: Page;
}

export interface ThreadResponse {
  readonly post: Post;
  readonly replies: readonly Post[];
  readonly page: Page;
}

export interface PostResponse {
  readonly post: Post;
}

export interface SearchResult {
  readonly postId: string;
  readonly boardId: BoardId;
  readonly threadId: string;
  readonly handle: string;
  readonly title: string | null;
  readonly excerpt: string;
  readonly createdAt: string;
}

export interface SearchMeta {
  readonly partial: boolean;
  readonly truncated: boolean;
  readonly reason: string | null;
}

export interface SearchResponse {
  readonly results: readonly SearchResult[];
  readonly page: Page;
  readonly search: SearchMeta;
}

export interface Citation {
  readonly boardId: BoardId;
  readonly threadId?: string;
  readonly postId?: string;
  readonly label: string;
}

export interface Availability {
  readonly status: AvailabilityStatus;
  readonly reason: string | null;
}

export interface SysopResponse {
  readonly answer: string;
  readonly mode: SysopMode;
  readonly citations: readonly Citation[];
  readonly observedAt: string;
  readonly availability: Availability;
}

export interface SystemStatus {
  readonly bbsName: string;
  readonly sessionHandle: string | null;
  readonly counts: {
    readonly boards: number | null;
    readonly threads: number | null;
    readonly messages: number | null;
  };
  readonly ai: { readonly status: string; readonly checkedAt: string | null };
  readonly backend: { readonly status: string };
  readonly serverTime: string;
  /** Public application version, or null when the deployment does not set one. */
  readonly version: string | null;
  /** When the server observed these values. */
  readonly observedAt: string;
  readonly unavailable: readonly string[];
}

// P1 moderation (backend `services/moderation.py` public shapes).

export const REPORT_STATUSES = ["open", "reviewed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** `POST /posts/{postId}/report` 202 body. */
export interface CreatedReport {
  readonly reportId: string;
  readonly postId: string;
  readonly reason: string;
  readonly status: ReportStatus;
  readonly createdAt: string;
}

export interface CreatedReportResponse {
  readonly report: CreatedReport;
}

/** `PATCH /moderation/reports/{reportId}` 200 body. */
export interface ReviewedReport {
  readonly reportId: string;
  readonly postId: string;
  readonly status: ReportStatus;
  readonly reviewedAt: string | null;
  readonly version: number;
}

export interface ReviewedReportResponse {
  readonly report: ReviewedReport;
}

/** Queue item: no reporter, reviewer, session, or storage fields. */
export interface QueueReport {
  readonly reportId: string;
  readonly postId: string;
  readonly boardId: BoardId;
  readonly handle: string;
  readonly reason: string;
  readonly status: ReportStatus;
  readonly createdAt: string;
  readonly reviewedAt: string | null;
  readonly version: number;
  /** The current public post, or null when it is no longer available. */
  readonly post: Post | null;
}

export interface ReportsResponse {
  readonly reports: readonly QueueReport[];
  readonly page: Page;
}

export class SchemaError extends Error {
  readonly path: string;

  constructor(path: string, detail: string) {
    super(`Invalid response at ${path}: ${detail}`);
    this.name = "SchemaError";
    this.path = path;
  }
}

// ---------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

const HANDLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_ITEMS = 100;
const MAX_CURSOR_LENGTH = 8192;

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function obj(value: unknown, path: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SchemaError(path, "expected an object");
  }
  return value as Obj;
}

function str(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== "string") throw new SchemaError(path, "expected a string");
  const length = codePointLength(value);
  if (length < min || length > max) throw new SchemaError(path, `expected ${min}-${max} characters`);
  return value;
}

function nullable<T>(value: unknown, path: string, check: (v: unknown, p: string) => T): T | null {
  return value === null ? null : check(value, path);
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new SchemaError(path, "expected a boolean");
  return value;
}

function count(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new SchemaError(path, "expected a non-negative integer");
  }
  return value;
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new SchemaError(path, `expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function matches(value: unknown, path: string, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new SchemaError(path, `expected ${label}`);
  return value;
}

const id = (value: unknown, path: string): string => matches(value, path, ID_PATTERN, "an identifier");
const handle = (value: unknown, path: string): string => matches(value, path, HANDLE_PATTERN, "a handle");
const boardId = (value: unknown, path: string): BoardId => oneOf(value, path, BOARD_IDS);

function timestamp(value: unknown, path: string): string {
  const text = matches(value, path, TIMESTAMP_PATTERN, "an RFC 3339 UTC timestamp");
  if (Number.isNaN(Date.parse(text))) throw new SchemaError(path, "expected a valid timestamp");
  return text;
}

function arr<T>(value: unknown, path: string, item: (v: unknown, p: string) => T, max = MAX_ITEMS): T[] {
  if (!Array.isArray(value)) throw new SchemaError(path, "expected an array");
  if (value.length > max) throw new SchemaError(path, `expected at most ${max} items`);
  return value.map((entry, index) => item(entry, `${path}[${index}]`));
}

const shortText = (value: unknown, path: string): string => str(value, path, 1, 200);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export function parseSession(value: unknown, path = "session"): Session {
  const o = obj(value, path);
  return {
    handle: handle(o.handle, `${path}.handle`),
    role: oneOf(o.role, `${path}.role`, ROLES),
    expiresAt: timestamp(o.expiresAt, `${path}.expiresAt`),
  };
}

export function parseSessionResponse(value: unknown): SessionResponse {
  return { session: parseSession(obj(value, "$").session, "$.session") };
}

export function parseBoard(value: unknown, path = "board"): Board {
  const o = obj(value, path);
  return {
    boardId: boardId(o.boardId, `${path}.boardId`),
    name: str(o.name, `${path}.name`, 1, 100),
    description: str(o.description, `${path}.description`, 0, 1000),
    threadCount: nullable(o.threadCount, `${path}.threadCount`, count),
    messageCount: nullable(o.messageCount, `${path}.messageCount`, count),
    latestActivityAt: nullable(o.latestActivityAt, `${path}.latestActivityAt`, timestamp),
  };
}

export function parseBoardsResponse(value: unknown): BoardsResponse {
  const o = obj(value, "$");
  return {
    boards: arr(o.boards, "$.boards", parseBoard, BOARD_IDS.length),
    unavailable: arr(o.unavailable, "$.unavailable", shortText, 50),
  };
}

export function parseBoardResponse(value: unknown): BoardResponse {
  return { board: parseBoard(obj(value, "$").board, "$.board") };
}

/**
 * Validates a Post and the root/reply invariant: a root has
 * `threadId === postId` and a non-null title; a reply has a different
 * `threadId` and a null title.
 */
export function parsePost(value: unknown, path = "post"): Post {
  const o = obj(value, path);
  const post: Post = {
    postId: id(o.postId, `${path}.postId`),
    boardId: boardId(o.boardId, `${path}.boardId`),
    threadId: id(o.threadId, `${path}.threadId`),
    handle: handle(o.handle, `${path}.handle`),
    title: nullable(o.title, `${path}.title`, (v, p) => str(v, p, 3, 120)),
    content: str(o.content, `${path}.content`, 1, 5000),
    createdAt: timestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: timestamp(o.updatedAt, `${path}.updatedAt`),
    status: oneOf(o.status, `${path}.status`, ["active"] as const),
  };
  const isRoot = post.threadId === post.postId;
  if (isRoot && post.title === null) throw new SchemaError(`${path}.title`, "a root post requires a title");
  if (!isRoot && post.title !== null) throw new SchemaError(`${path}.title`, "a reply must have a null title");
  return post;
}

function parseRootPost(value: unknown, path: string): Post {
  const post = parsePost(value, path);
  if (post.threadId !== post.postId) throw new SchemaError(path, "expected a root post");
  return post;
}

export function parsePage(value: unknown, path = "page"): Page {
  const o = obj(value, path);
  const hasMore = bool(o.hasMore, `${path}.hasMore`);
  const nextCursor = nullable(o.nextCursor, `${path}.nextCursor`, (v, p) => str(v, p, 1, MAX_CURSOR_LENGTH));
  if (hasMore !== (nextCursor !== null)) {
    throw new SchemaError(`${path}.nextCursor`, "expected a cursor exactly when hasMore is true");
  }
  return { hasMore, nextCursor };
}

/** `expectedBoardId`, when supplied, must match every returned post. */
export function parseBoardPostsResponse(value: unknown, expectedBoardId?: BoardId): BoardPostsResponse {
  const o = obj(value, "$");
  const posts = arr(o.posts, "$.posts", parseRootPost, 50);
  posts.forEach((post, index) => {
    if (expectedBoardId !== undefined && post.boardId !== expectedBoardId) {
      throw new SchemaError(`$.posts[${index}].boardId`, "expected the requested board");
    }
  });
  return { posts, page: parsePage(o.page, "$.page") };
}

export function parseThreadResponse(value: unknown): ThreadResponse {
  const o = obj(value, "$");
  const post = parseRootPost(o.post, "$.post");
  const replies = arr(o.replies, "$.replies", parsePost, 100);
  replies.forEach((reply, index) => {
    const path = `$.replies[${index}]`;
    if (reply.threadId !== post.postId) throw new SchemaError(`${path}.threadId`, "expected the root thread");
    if (reply.boardId !== post.boardId) throw new SchemaError(`${path}.boardId`, "expected the root board");
  });
  return { post, replies, page: parsePage(o.page, "$.page") };
}

export function parsePostResponse(value: unknown): PostResponse {
  return { post: parsePost(obj(value, "$").post, "$.post") };
}

function parseSearchResult(value: unknown, path: string): SearchResult {
  const o = obj(value, path);
  const result: SearchResult = {
    postId: id(o.postId, `${path}.postId`),
    boardId: boardId(o.boardId, `${path}.boardId`),
    threadId: id(o.threadId, `${path}.threadId`),
    handle: handle(o.handle, `${path}.handle`),
    title: nullable(o.title, `${path}.title`, (v, p) => str(v, p, 3, 120)),
    excerpt: str(o.excerpt, `${path}.excerpt`, 0, 1000),
    createdAt: timestamp(o.createdAt, `${path}.createdAt`),
  };
  const isRoot = result.threadId === result.postId;
  if (isRoot !== (result.title !== null)) {
    throw new SchemaError(`${path}.title`, "expected a title for roots and null for replies");
  }
  return result;
}

export function parseSearchResponse(value: unknown): SearchResponse {
  const o = obj(value, "$");
  const meta = obj(o.search, "$.search");
  return {
    results: arr(o.results, "$.results", parseSearchResult, 50),
    page: parsePage(o.page, "$.page"),
    search: {
      partial: bool(meta.partial, "$.search.partial"),
      truncated: bool(meta.truncated, "$.search.truncated"),
      reason: nullable(meta.reason, "$.search.reason", shortText),
    },
  };
}

function parseCitation(value: unknown, path: string): Citation {
  const o = obj(value, path);
  const citation: { boardId: BoardId; threadId?: string; postId?: string; label: string } = {
    boardId: boardId(o.boardId, `${path}.boardId`),
    label: shortText(o.label, `${path}.label`),
  };
  if (o.threadId !== undefined && o.threadId !== null) citation.threadId = id(o.threadId, `${path}.threadId`);
  if (o.postId !== undefined && o.postId !== null) citation.postId = id(o.postId, `${path}.postId`);
  return citation;
}

export function parseSysopResponse(value: unknown): SysopResponse {
  const o = obj(value, "$");
  const availability = obj(o.availability, "$.availability");
  return {
    answer: str(o.answer, "$.answer", 1, 8000),
    mode: oneOf(o.mode, "$.mode", SYSOP_MODES),
    citations: arr(o.citations, "$.citations", parseCitation, 20),
    observedAt: timestamp(o.observedAt, "$.observedAt"),
    availability: {
      status: oneOf(availability.status, "$.availability.status", AVAILABILITY_STATUSES),
      reason: nullable(availability.reason, "$.availability.reason", shortText),
    },
  };
}

export function parseSystemStatus(value: unknown): SystemStatus {
  const o = obj(value, "$");
  const counts = obj(o.counts, "$.counts");
  const ai = obj(o.ai, "$.ai");
  const backend = obj(o.backend, "$.backend");
  return {
    bbsName: str(o.bbsName, "$.bbsName", 1, 100),
    sessionHandle: nullable(o.sessionHandle, "$.sessionHandle", handle),
    counts: {
      boards: nullable(counts.boards, "$.counts.boards", count),
      threads: nullable(counts.threads, "$.counts.threads", count),
      messages: nullable(counts.messages, "$.counts.messages", count),
    },
    ai: {
      status: str(ai.status, "$.ai.status", 1, 50),
      checkedAt: nullable(ai.checkedAt, "$.ai.checkedAt", timestamp),
    },
    backend: { status: str(backend.status, "$.backend.status", 1, 50) },
    serverTime: timestamp(o.serverTime, "$.serverTime"),
    version: nullable(o.version, "$.version", (v, p) => str(v, p, 1, 100)),
    observedAt: timestamp(o.observedAt, "$.observedAt"),
    unavailable: arr(o.unavailable, "$.unavailable", shortText, 50),
  };
}

// ---------------------------------------------------------------------------
// P1 moderation
// ---------------------------------------------------------------------------

const REPORT_VERSION_MAX = 1_000_000;
const reason = (value: unknown, path: string): string => str(value, path, 10, 500);
const reportStatus = (value: unknown, path: string): ReportStatus => oneOf(value, path, REPORT_STATUSES);

function reportVersion(value: unknown, path: string): number {
  const version = count(value, path);
  if (version < 1 || version > REPORT_VERSION_MAX) throw new SchemaError(path, "expected a report version");
  return version;
}

export function parseCreatedReportResponse(value: unknown): CreatedReportResponse {
  const o = obj(obj(value, "$").report, "$.report");
  return {
    report: {
      reportId: id(o.reportId, "$.report.reportId"),
      postId: id(o.postId, "$.report.postId"),
      reason: reason(o.reason, "$.report.reason"),
      status: reportStatus(o.status, "$.report.status"),
      createdAt: timestamp(o.createdAt, "$.report.createdAt"),
    },
  };
}

export function parseReviewedReportResponse(value: unknown): ReviewedReportResponse {
  const o = obj(obj(value, "$").report, "$.report");
  return {
    report: {
      reportId: id(o.reportId, "$.report.reportId"),
      postId: id(o.postId, "$.report.postId"),
      status: reportStatus(o.status, "$.report.status"),
      reviewedAt: nullable(o.reviewedAt, "$.report.reviewedAt", timestamp),
      version: reportVersion(o.version, "$.report.version"),
    },
  };
}

function parseQueueReport(value: unknown, path: string): QueueReport {
  const o = obj(value, path);
  const item: QueueReport = {
    reportId: id(o.reportId, `${path}.reportId`),
    postId: id(o.postId, `${path}.postId`),
    boardId: boardId(o.boardId, `${path}.boardId`),
    handle: handle(o.handle, `${path}.handle`),
    reason: reason(o.reason, `${path}.reason`),
    status: reportStatus(o.status, `${path}.status`),
    createdAt: timestamp(o.createdAt, `${path}.createdAt`),
    reviewedAt: nullable(o.reviewedAt, `${path}.reviewedAt`, timestamp),
    version: reportVersion(o.version, `${path}.version`),
    post: nullable(o.post, `${path}.post`, parsePost),
  };
  if (item.post !== null && item.post.postId !== item.postId) {
    throw new SchemaError(`${path}.post.postId`, "expected the reported post");
  }
  return item;
}

/** `expectedStatus`, when supplied, must match every returned report. */
export function parseReportsResponse(value: unknown, expectedStatus?: ReportStatus): ReportsResponse {
  const o = obj(value, "$");
  const reports = arr(o.reports, "$.reports", parseQueueReport, 50);
  reports.forEach((report, index) => {
    if (expectedStatus !== undefined && report.status !== expectedStatus) {
      throw new SchemaError(`$.reports[${index}].status`, "expected the requested status");
    }
  });
  return { reports, page: parsePage(o.page, "$.page") };
}
