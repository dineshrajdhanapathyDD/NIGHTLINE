/**
 * Local_Mode implementation of the `ApiClient` interface, so UI code can swap
 * between the HTTP client and local data without branching (design 12.3).
 *
 * The session lives in memory only. Creates honor `MutationIntent` the same
 * way the server does: a retry with the same intent replays the first result.
 */

import { MutationIntent, canonicalJson, type ApiClient } from "../api/client";
import { abortedError } from "../api/errors";
import type { PostResponse, Session } from "../api/schemas";
import { localError } from "./errors";
import { answerLocalSysop } from "./fallback";
import { createLocalRepository, type LocalRepositoryOptions } from "./repository";
import { searchPosts } from "./search";
import { validateHandle } from "./validation";

export const LOCAL_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LOCAL_VERSION = "local";

export function createLocalApiClient(options: LocalRepositoryOptions): ApiClient {
  const now = options.now ?? Date.now;
  const repo = createLocalRepository({ ...options, now });
  let session: Session | null = null;
  const replays = new Map<string, PostResponse>();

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
          serverTime: new Date(now()).toISOString(),
          version: LOCAL_VERSION,
          unavailable: [],
        };
      });
    },
  };
}
