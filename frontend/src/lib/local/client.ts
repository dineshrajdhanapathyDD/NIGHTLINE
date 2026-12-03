/**
 * Local_Mode implementation of the `ApiClient` interface, so UI code can swap
 * between the HTTP client and local data without branching (design 12.3).
 *
 * The session lives in memory only. Creates honor `MutationIntent` the same
 * way the server does: a retry with the same intent replays the first result.
 */

import { MutationIntent, canonicalJson, type ApiClient } from "../api/client";
import { abortedError } from "../api/errors";
import type { CreatedReportResponse, PostResponse, Session } from "../api/schemas";
import { localError } from "./errors";
import { answerLocalSysop } from "./fallback";
import { createLocalReports, type ReportActor } from "./reports";
import { createLocalRepository, type LocalRepositoryOptions } from "./repository";
import { searchPosts } from "./search";
import { validateHandle } from "./validation";

export const LOCAL_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LOCAL_VERSION = "local";

export interface LocalApiClientOptions extends LocalRepositoryOptions {
  /** Mirrors `Moderation_Enabled`: when false every report operation is 404. */
  readonly moderationEnabled?: boolean;
  /** Generates the ID for the n-th local report (1-based). */
  readonly newReportId?: (sequence: number) => string;
}

export function createLocalApiClient(options: LocalApiClientOptions): ApiClient {
  const now = options.now ?? Date.now;
  const repo = createLocalRepository({ ...options, now });
  const reports = createLocalReports({
    storage: options.storage,
    enabled: options.moderationEnabled ?? false,
    findPost: repo.findPost,
    now,
    newReportId: options.newReportId,
  });
  let session: Session | null = null;
  const replays = new Map<string, PostResponse>();
  const reportReplays = new Map<string, CreatedReportResponse>();

  function run<T>(signal: AbortSignal | undefined, task: () => T): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortedError());
    try {
      return Promise.resolve(task());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function activeSession(): Session {
    if (session === null || Date.parse(session.expiresAt) <= now()) {
      session = null;
      throw localError("UNAUTHENTICATED");
    }
    return session;
  }

  /** Local sessions carry no user ID; the handle is the reporter key. */
  function actor(): ReportActor {
    const { handle, role } = activeSession();
    return { reporter: handle, role };
  }

  function create(operation: string, body: unknown, intent: MutationIntent | undefined, make: () => PostResponse) {
    const mutation = intent ?? new MutationIntent();
    mutation.bind(operation, canonicalJson(body));
    const replay = replays.get(mutation.key);
    if (replay !== undefined) return replay;
    const result = make();
    replays.set(mutation.key, result);
    return result;
  }

  return {
    createSession(input, opts = {}) {
      return run(opts.signal, () => {
        if (input.accountType !== "guest") throw localError("DEMO_ACCESS_DENIED");
        const handle = validateHandle(input.handle);
        session = { handle, role: "guest", expiresAt: new Date(now() + LOCAL_SESSION_TTL_MS).toISOString() };
        return { session };
      });
    },
    getCurrentSession(opts = {}) {
      return run(opts.signal, () => ({ session: activeSession() }));
    },
    deleteCurrentSession(opts = {}) {
      return run(opts.signal, () => {
        session = null;
      });
    },
    listBoards(opts = {}) {
      return run(opts.signal, () => repo.listBoards());
    },
    getBoard(boardId, opts = {}) {
      return run(opts.signal, () => repo.getBoard(boardId));
    },
    listBoardPosts(boardId, page = {}, opts = {}) {
      return run(opts.signal, () => repo.listBoardPosts(boardId, page));
    },
    getThread(postId, page = {}, opts = {}) {
      return run(opts.signal, () => repo.getThread(postId, page));
    },
    createRootPost(input, opts = {}) {
      return run(opts.signal, () => {
        const { handle } = activeSession();
        const body = { boardId: input.boardId, title: input.title, content: input.content };
        return create("createRootPost", body, opts.intent, () => repo.createRootPost(input, handle));
      });
    },
    createReply(postId, input, opts = {}) {
      return run(opts.signal, () => {
        const { handle } = activeSession();
        return create(`createReply:${postId}`, { content: input.content }, opts.intent, () =>
          repo.createReply(postId, input, handle),
        );
      });
    },
    search(input, opts = {}) {
      return run(opts.signal, () =>
        searchPosts({ posts: repo.allPosts(), rootOf: (id) => repo.findPost(id) }, input),
      );
    },
    askSysop(input, opts = {}) {
      return run(opts.signal, () => {
        activeSession();
        return answerLocalSysop(repo, input, { now });
      });
    },
    getSystemStatus(opts = {}) {
      return run(opts.signal, () => {
        const { boards } = repo.listBoards();
        const observedAt = new Date(now()).toISOString();
        return {
          bbsName: "NIGHTLINE",
          sessionHandle: session?.handle ?? null,
          counts: {
            boards: boards.length,
            threads: boards.reduce((sum, b) => sum + (b.threadCount ?? 0), 0),
            messages: boards.reduce((sum, b) => sum + (b.messageCount ?? 0), 0),
          },
          ai: { status: "fallback", checkedAt: null },
          backend: { status: "local" },
          serverTime: observedAt,
          version: LOCAL_VERSION,
          observedAt,
          unavailable: [],
        };
      });
    },
    reportPost(postId, input, opts = {}) {
      return run(opts.signal, () => {
        if (!(options.moderationEnabled ?? false)) throw localError("NOT_FOUND");
        const reporter = actor();
        const mutation = opts.intent ?? new MutationIntent();
        mutation.bind(`reportPost:${postId}`, canonicalJson({ reason: input.reason }));
        const replay = reportReplays.get(mutation.key);
        if (replay !== undefined) return replay;
        const result = reports.create(reporter, postId, { reason: input.reason });
        reportReplays.set(mutation.key, result);
        return result;
      });
    },
    listReports(input = {}, opts = {}) {
      return run(opts.signal, () => {
        if (!(options.moderationEnabled ?? false)) throw localError("NOT_FOUND");
        return reports.list(actor(), input);
      });
    },
    reviewReport(reportId, input, opts = {}) {
      return run(opts.signal, () => {
        if (!(options.moderationEnabled ?? false)) throw localError("NOT_FOUND");
        return reports.review(actor(), reportId, { status: "reviewed", version: input.version });
      });
    },
  };
}
