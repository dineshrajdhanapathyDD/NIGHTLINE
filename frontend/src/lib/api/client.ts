/**
 * Typed NIGHTLINE API client (design 7.2, 7.5, 8, 13.2; Requirements 6.1, 6.4, 8.1, 18.7).
 *
 * - Every request is JSON over `fetch` with `credentials: "include"` so the
 *   HttpOnly session cookie travels with it. No credential is held in script.
 * - HTTP errors become typed ApiErrors parsed from the Safe_Error envelope.
 * - Success bodies pass hand-written schema checks before reaching callers.
 * - Only GET requests are retried automatically (bounded, with backoff and
 *   `Retry-After`). POST, PATCH, and DELETE are never retried by the client;
 *   a user retry of a create reuses the same MutationIntent, so the server
 *   replays the original result instead of creating a duplicate.
 * - `fetch` and timers are injectable for tests.
 */

import type { AppConfig } from "../../app/config";
import {
  ApiError,
  abortedError,
  invalidResponseError,
  isRetryableReadError,
  networkError,
  parseSafeError,
} from "./errors";
import {
  SchemaError,
  parseBoardPostsResponse,
  parseBoardResponse,
  parseBoardsResponse,
  parseCreatedReportResponse,
  parsePostResponse,
  parseReportsResponse,
  parseReviewedReportResponse,
  parseSearchResponse,
  parseSessionResponse,
  parseSysopResponse,
  parseSystemStatus,
  parseThreadResponse,
  type BoardId,
  type BoardPostsResponse,
  type BoardResponse,
  type BoardsResponse,
  type CreatedReportResponse,
  type PostResponse,
  type ReportStatus,
  type ReportsResponse,
  type ReviewedReportResponse,
  type SearchResponse,
  type SessionResponse,
  type SysopResponse,
  type SystemStatus,
  type ThreadResponse,
} from "./schemas";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;
export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface RetryPolicy {
  /** Additional attempts after the first GET. */
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** A `Retry-After` longer than this is surfaced to the caller instead of waited out. */
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 300,
  maxDelayMs: 3000,
  maxRetryAfterMs: 10_000,
};

export interface ApiClientOptions {
  /** Absolute or same-origin base, for example `/api` or `https://host/api`. */
  readonly baseUrl: string;
  readonly fetch?: FetchLike;
  readonly sleep?: Sleep;
  /** Returns a value in [0, 1) for retry jitter. */
  readonly random?: () => number;
  readonly now?: () => number;
  readonly retry?: Partial<RetryPolicy>;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
}

export interface MutationOptions extends RequestOptions {
  /**
   * The user intent this request belongs to. Pass the same intent when the
   * user retries the same action; omit it to start a new intent.
   */
  readonly intent?: MutationIntent;
}

export interface PageQuery {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CreateSessionInput {
  readonly handle: string;
  readonly accountType: "guest" | "demo";
  /** Request-only value for privileged demo access. Never stored by the client. */
  readonly demoCredential?: string;
}

export interface CreateRootPostInput {
  readonly boardId: BoardId;
  readonly title: string;
  readonly content: string;
}

export interface CreateReplyInput {
  readonly content: string;
}

export interface SearchInput extends PageQuery {
  readonly q: string;
  readonly boardId?: BoardId;
}

export interface SysopChatInput {
  readonly question: string;
  readonly boardId?: BoardId;
  readonly threadId?: string;
}

/** P1 `POST /posts/{postId}/report` body. */
export interface ReportPostInput {
  readonly reason: string;
}

/** P1 `GET /moderation/reports` query. `status` defaults to `open` on the server. */
export interface ListReportsInput extends PageQuery {
  readonly status?: ReportStatus;
}

/** P1 `PATCH /moderation/reports/{reportId}`: the report version the moderator saw. */
export interface ReviewReportInput {
  readonly version: number;
}

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{16,128}$/;

export function generateIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

/** JSON with object keys sorted, so the same intent always sends identical bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
    return sorted;
  });
}

/**
 * One user intent to create something. The Idempotency-Key is generated once
 * and reused on every retry of that intent. The first use binds the intent to
 * an operation and canonical body; reusing it for a different request throws,
 * because the server would reject it with IDEMPOTENCY_CONFLICT. Discard the
 * intent once the operation reaches a terminal result.
 */
export class MutationIntent {
  readonly key: string;
  #binding: string | null = null;

  constructor(key: string = generateIdempotencyKey()) {
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new TypeError("Idempotency key must be 16-128 visible ASCII characters.");
    }
    this.key = key;
  }

  /** @internal Called by the client before sending. */
  bind(operation: string, canonicalBody: string): void {
    const binding = `${operation}\n${canonicalBody}`;
    if (this.#binding === null) {
      this.#binding = binding;
    } else if (this.#binding !== binding) {
      throw new TypeError("A MutationIntent can only be retried with the same operation and body.");
    }
  }
}

export function createMutationIntent(key?: string): MutationIntent {
  return new MutationIntent(key);
}

// ---------------------------------------------------------------------------
// Out-of-order protection
// ---------------------------------------------------------------------------

export type Sequenced<T> =
  | { readonly status: "current"; readonly value: T }
  | { readonly status: "superseded" };

const SUPERSEDED: Sequenced<never> = { status: "superseded" };

export interface LatestRequest {
  /**
   * Starts `task`, aborting any earlier task from this sequencer. Resolves to
   * `superseded` (and never rejects) if a newer run or `cancel()` happened
   * before this task settled, so a stale response cannot replace newer state.
   */
  run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<Sequenced<T>>;
  cancel(): void;
}

export function createLatestRequest(): LatestRequest {
  let generation = 0;
  let controller: AbortController | null = null;

  return {
    async run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<Sequenced<T>> {
      controller?.abort();
      const mine = new AbortController();
      controller = mine;
      const current = ++generation;
      try {
        const value = await task(mine.signal);
        return current === generation ? { status: "current", value } : SUPERSEDED;
      } catch (error) {
        if (current !== generation) return SUPERSEDED;
        throw error;
      } finally {
        if (controller === mine) controller = null;
      }
    },
    cancel(): void {
      generation += 1;
      controller?.abort();
      controller = null;
    },
  };
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

interface RequestSpec<T> {
  readonly method: HttpMethod;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  /** Parses a JSON success body. Omit for endpoints that return 204. */
  readonly parse?: (value: unknown) => T;
}

export const defaultSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function segment(value: string): string {
  return encodeURIComponent(value);
}

function isJsonContentType(headers: Headers): boolean {
  const type = headers.get("content-type");
  return type !== null && type.split(";")[0]?.trim().toLowerCase() === "application/json";
}

type JsonRead = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

export interface ApiClient {
  createSession(input: CreateSessionInput, options?: RequestOptions): Promise<SessionResponse>;
  getCurrentSession(options?: RequestOptions): Promise<SessionResponse>;
  deleteCurrentSession(options?: RequestOptions): Promise<void>;
  listBoards(options?: RequestOptions): Promise<BoardsResponse>;
  getBoard(boardId: BoardId, options?: RequestOptions): Promise<BoardResponse>;
  listBoardPosts(boardId: BoardId, page?: PageQuery, options?: RequestOptions): Promise<BoardPostsResponse>;
  getThread(postId: string, page?: PageQuery, options?: RequestOptions): Promise<ThreadResponse>;
  createRootPost(input: CreateRootPostInput, options?: MutationOptions): Promise<PostResponse>;
  createReply(postId: string, input: CreateReplyInput, options?: MutationOptions): Promise<PostResponse>;
  search(input: SearchInput, options?: RequestOptions): Promise<SearchResponse>;
  askSysop(input: SysopChatInput, options?: RequestOptions): Promise<SysopResponse>;
  getSystemStatus(options?: RequestOptions): Promise<SystemStatus>;
  /** P1, Moderation_Enabled only (404 otherwise). Needs an active session. */
  reportPost(postId: string, input: ReportPostInput, options?: MutationOptions): Promise<CreatedReportResponse>;
  /** P1 moderator queue. Non-moderators get 403 with no report data. */
  listReports(input?: ListReportsInput, options?: RequestOptions): Promise<ReportsResponse>;
  /** P1 `open -> reviewed` at the given version; a stale version is 409 `REPORT_VERSION_CONFLICT`. */
  reviewReport(reportId: string, input: ReviewReportInput, options?: RequestOptions): Promise<ReviewedReportResponse>;
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
  if (baseUrl === "") throw new TypeError("API base URL is required.");
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };

  function buildUrl(path: string, query: RequestSpec<unknown>["query"]): string {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) params.set(name, String(value));
    }
    const search = params.toString();
    return `${baseUrl}${path}${search ? `?${search}` : ""}`;
  }

  async function readJson(response: Response, signal: AbortSignal | undefined): Promise<JsonRead> {
    if (!isJsonContentType(response.headers)) return { ok: false };
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw signal?.aborted ? abortedError() : networkError();
    }
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false };
    }
  }

  async function sendOnce<T>(spec: RequestSpec<T>): Promise<T> {
    const { signal } = spec;
    if (signal?.aborted) throw abortedError();

    const headers: Record<string, string> = { Accept: "application/json" };
    let body: string | undefined;
    if (spec.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = canonicalJson(spec.body);
    }
    if (spec.idempotencyKey !== undefined) headers["Idempotency-Key"] = spec.idempotencyKey;

    let response: Response;
    try {
      response = await fetchImpl(buildUrl(spec.path, spec.query), {
        method: spec.method,
        headers,
        body,
        credentials: "include",
        cache: "no-store",
        signal,
      });
    } catch {
      throw signal?.aborted ? abortedError() : networkError();
    }
    // A response that arrives after the caller aborted is ignored.
    if (signal?.aborted) throw abortedError();

    if (!response.ok) {
      const read = await readJson(response, signal);
      throw parseSafeError(response.status, read.ok ? read.value : undefined, response.headers, now());
    }

    if (spec.parse === undefined) {
      if (response.status === 204) return undefined as T;
      throw invalidResponseError(response.status, response.headers);
    }
    if (response.status === 204) throw invalidResponseError(response.status, response.headers);

    const read = await readJson(response, signal);
    if (signal?.aborted) throw abortedError();
    if (!read.ok) throw invalidResponseError(response.status, response.headers);
    try {
      return spec.parse(read.value);
    } catch (error) {
      if (error instanceof SchemaError) throw invalidResponseError(response.status, response.headers);
      throw error;
    }
  }

  function retryDelayMs(error: ApiError, retryIndex: number): number | null {
    if (error.retryAfter !== null) {
      const ms = error.retryAfter * 1000;
      return ms <= policy.maxRetryAfterMs ? ms : null;
    }
    const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** retryIndex);
    return Math.round(ceiling / 2 + random() * (ceiling / 2));
  }

  async function send<T>(spec: RequestSpec<T>): Promise<T> {
    const retryable = spec.method === "GET";
    for (let retryIndex = 0; ; retryIndex += 1) {
      try {
        return await sendOnce(spec);
      } catch (error) {
        if (!(error instanceof ApiError) || !retryable) throw error;
        if (retryIndex >= policy.maxRetries || !isRetryableReadError(error)) throw error;
        const delay = retryDelayMs(error, retryIndex);
        if (delay === null) throw error;
        await sleep(delay, spec.signal);
        if (spec.signal?.aborted) throw abortedError();
      }
    }
  }

  function sendCreate<T>(
    operation: string,
    path: string,
    body: unknown,
    parse: (value: unknown) => T,
    options: MutationOptions,
  ): Promise<T> {
    const intent = options.intent ?? new MutationIntent();
    try {
      intent.bind(operation, canonicalJson(body));
    } catch (error) {
      return Promise.reject(error);
    }
    return send({ method: "POST", path, body, idempotencyKey: intent.key, signal: options.signal, parse });
  }

  return {
    createSession(input, options = {}) {
      const body: Record<string, string> = { handle: input.handle, accountType: input.accountType };
      if (input.demoCredential !== undefined) body.demoCredential = input.demoCredential;
      return send({ method: "POST", path: "/sessions", body, signal: options.signal, parse: parseSessionResponse });
    },
    getCurrentSession(options = {}) {
      return send({ method: "GET", path: "/sessions/current", signal: options.signal, parse: parseSessionResponse });
    },
    deleteCurrentSession(options = {}) {
      return send<void>({ method: "DELETE", path: "/sessions/current", signal: options.signal });
    },
    listBoards(options = {}) {
      return send({ method: "GET", path: "/boards", signal: options.signal, parse: parseBoardsResponse });
    },
    getBoard(boardId, options = {}) {
      return send({
        method: "GET",
        path: `/boards/${segment(boardId)}`,
        signal: options.signal,
        parse: parseBoardResponse,
      });
    },
    listBoardPosts(boardId, page = {}, options = {}) {
      return send({
        method: "GET",
        path: `/boards/${segment(boardId)}/posts`,
        query: { cursor: page.cursor, limit: page.limit },
        signal: options.signal,
        parse: (value) => parseBoardPostsResponse(value, boardId),
      });
    },
    getThread(postId, page = {}, options = {}) {
      return send({
        method: "GET",
        path: `/posts/${segment(postId)}`,
        query: { cursor: page.cursor, limit: page.limit },
        signal: options.signal,
        parse: parseThreadResponse,
      });
    },
    createRootPost(input, options = {}) {
      const body = { boardId: input.boardId, title: input.title, content: input.content };
      return sendCreate("createRootPost", "/posts", body, parsePostResponse, options);
    },
    createReply(postId, input, options = {}) {
      const path = `/posts/${segment(postId)}/replies`;
      return sendCreate(`createReply:${postId}`, path, { content: input.content }, parsePostResponse, options);
    },
    search(input, options = {}) {
      return send({
        method: "GET",
        path: "/search",
        query: { q: input.q, boardId: input.boardId, cursor: input.cursor, limit: input.limit },
        signal: options.signal,
        parse: parseSearchResponse,
      });
    },
    askSysop(input, options = {}) {
      const body: Record<string, string> = { question: input.question };
      if (input.boardId !== undefined) body.boardId = input.boardId;
      if (input.threadId !== undefined) body.threadId = input.threadId;
      return send({ method: "POST", path: "/sysop/chat", body, signal: options.signal, parse: parseSysopResponse });
    },
    getSystemStatus(options = {}) {
      return send({ method: "GET", path: "/system/status", signal: options.signal, parse: parseSystemStatus });
    },
    reportPost(postId, input, options = {}) {
      const path = `/posts/${segment(postId)}/report`;
      return sendCreate(`reportPost:${postId}`, path, { reason: input.reason }, parseCreatedReportResponse, options);
    },
    listReports(input = {}, options = {}) {
      return send({
        method: "GET",
        path: "/moderation/reports",
        query: { status: input.status, cursor: input.cursor, limit: input.limit },
        signal: options.signal,
        parse: (value) => parseReportsResponse(value, input.status ?? "open"),
      });
    },
    reviewReport(reportId, input, options = {}) {
      return send({
        method: "PATCH",
        path: `/moderation/reports/${segment(reportId)}`,
        body: { status: "reviewed", version: input.version },
        signal: options.signal,
        parse: parseReviewedReportResponse,
      });
    },
  };
}

/**
 * Builds the AWS-mode client from validated public config. Returns null in
 * Local_Mode, where the local adapter is used instead of HTTP.
 */
export function createApiClientFromConfig(
  config: Pick<AppConfig, "apiBaseUrl" | "localMode">,
  deps: Omit<ApiClientOptions, "baseUrl"> = {},
): ApiClient | null {
  if (config.localMode || config.apiBaseUrl === null) return null;
  return createApiClient({ ...deps, baseUrl: config.apiBaseUrl });
}
