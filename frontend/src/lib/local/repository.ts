/**
 * Local_Mode repository (design 3.4, 12.3, 13.6; Requirements 15.3, 15.4).
 *
 * - Boards and seed discussions are imported from `sample-data/` at build
 *   time and validated with the public schema parsers. The seed `kind` field
 *   is a fixture hint and never reaches public output.
 * - Posts created locally are persisted in one versioned storage key
 *   (`nightline:local:v1`). Storage is injectable; seed data is never written.
 * - Board roots are ordered `createdAt DESC, postId DESC` and replies
 *   `createdAt ASC, postId ASC`, with the backend page limits and an opaque
 *   cursor that resumes after the last returned position.
 * - Root/reply invariants match the backend: a root has `threadId == postId`
 *   and a title; a reply belongs to a root in the same board and has a null
 *   title. Replying to a reply is a 400 `ROOT_POST_REQUIRED`.
 * - The clock and ID generator are injectable, so identical data and input
 *   give identical output.
 */

import boardsFixture from "../../../../sample-data/boards.json";
import discussionsFixture from "../../../../sample-data/discussions.json";
import {
  BOARD_IDS,
  parseBoard,
  parsePost,
  type Board,
  type BoardId,
  type BoardPostsResponse,
  type BoardResponse,
  type BoardsResponse,
  type Post,
  type PostResponse,
  type ThreadResponse,
} from "../api/schemas";
import { decodeCursor, encodeCursor, invalidCursor } from "./cursor";
import { localError } from "./errors";
import {
  REPLIES_PAGE,
  ROOTS_PAGE,
  isBoardId,
  validateBoardId,
  validateContent,
  validateHandle,
  validatePageLimit,
  validatePublicId,
  validateTitle,
} from "./validation";

/** The versioned browser-profile namespace for local data. */
export const LOCAL_NAMESPACE = "nightline:local:v1";
export const LOCAL_SCHEMA_VERSION = 1;

/** The subset of the Web Storage API the local adapters use. */
export interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** In-memory storage for tests and for browsers where `localStorage` is unavailable. */
export function createMemoryStorage(initial: Readonly<Record<string, string>> = {}): LocalStorageLike & {
  keys(): string[];
} {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
    keys: () => [...items.keys()].sort(),
  };
}

// ---------------------------------------------------------------------------
// Sample data
// ---------------------------------------------------------------------------

export interface BoardMeta {
  readonly boardId: BoardId;
  readonly name: string;
  readonly description: string;
}

export interface SampleData {
  readonly boards: readonly BoardMeta[];
  readonly posts: readonly Post[];
}

/** Validates raw fixtures into public shapes. Throws on any invariant violation. */
export function parseSampleData(boardsJson: unknown, discussionsJson: unknown): SampleData {
  const rawBoards = (boardsJson as { boards?: unknown }).boards;
  const rawPosts = (discussionsJson as { posts?: unknown }).posts;
  if (!Array.isArray(rawBoards) || !Array.isArray(rawPosts)) throw new Error("Invalid sample-data fixtures.");

  const boards = rawBoards.map((raw, index) => {
    const parsed = parseBoard({ ...(raw as object), threadCount: null, messageCount: null, latestActivityAt: null },
      `boards[${index}]`);
    return { boardId: parsed.boardId, name: parsed.name, description: parsed.description };
  });
  const ids = boards.map((b) => b.boardId);
  if (ids.length !== BOARD_IDS.length || BOARD_IDS.some((id, i) => ids[i] !== id)) {
    throw new Error("Sample boards must be the five configured boards in order.");
  }

  const roots = new Map<string, Post>();
  const posts: Post[] = [];
  rawPosts.forEach((raw, index) => {
    const { kind, ...fields } = raw as Record<string, unknown>;
    // Allowlisted public object: `kind` is dropped here.
    const post = parsePost(fields, `posts[${index}]`);
    const isRoot = post.threadId === post.postId;
    if ((kind === "root") !== isRoot) throw new Error(`posts[${index}] kind does not match its invariants.`);
    if (isRoot) roots.set(post.postId, post);
    posts.push(post);
  });
  for (const post of posts) {
    if (post.threadId === post.postId) continue;
    const root = roots.get(post.threadId);
    if (root === undefined || root.boardId !== post.boardId) {
      throw new Error(`Reply ${post.postId} must reference a root in the same board.`);
    }
  }
  if (new Set(posts.map((p) => p.postId)).size !== posts.length) throw new Error("Duplicate sample post IDs.");
  return { boards, posts };
}

let cachedSample: SampleData | null = null;

/** The bundled `sample-data/` fixtures, validated once. */
export function loadSampleData(): SampleData {
  cachedSample ??= parseSampleData(boardsFixture, discussionsFixture);
  return cachedSample;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * The current namespace object when it is readable and at the current schema
 * version, else null. Members: `posts` (this module) and `reports` (P1,
 * `reports.ts`). Callers still validate every member they read.
 */
export function readNamespace(storage: LocalStorageLike): Record<string, unknown> | null {
  let raw: string | null;
  try {
    raw = storage.getItem(LOCAL_NAMESPACE);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const ns = parsed as Record<string, unknown>;
  return ns.version === LOCAL_SCHEMA_VERSION ? ns : null;
}

/**
 * Replaces one member of the namespace and keeps the others, so posts and
 * reports share the single versioned key that reset removes.
 */
export function writeNamespaceMember(storage: LocalStorageLike, member: "posts" | "reports", value: unknown): void {
  const current = readNamespace(storage) ?? {};
  const next = { ...current, version: LOCAL_SCHEMA_VERSION, [member]: value };
  try {
    storage.setItem(LOCAL_NAMESPACE, JSON.stringify(next));
  } catch {
    throw localError("DEPENDENCY_UNAVAILABLE");
  }
}

/**
 * Reads valid local posts. Unreadable or wrong-version data is ignored rather
 * than trusted; each post must still pass the public schema and reference a
 * known root in the same board.
 */
function readLocalPosts(storage: LocalStorageLike, seedById: ReadonlyMap<string, Post>): Post[] {
  const ns = readNamespace(storage);
  if (ns === null || !Array.isArray(ns.posts)) return [];
  const accepted = new Map<string, Post>();
  for (const value of ns.posts) {
    let post: Post;
    try {
      post = parsePost(value);
    } catch {
      continue;
    }
    if (seedById.has(post.postId) || accepted.has(post.postId)) continue;
    if (post.threadId !== post.postId) {
      const root = seedById.get(post.threadId) ?? accepted.get(post.threadId);
      if (root === undefined || root.threadId !== root.postId || root.boardId !== post.boardId) continue;
    }
    accepted.set(post.postId, post);
  }
  return [...accepted.values()];
}

function writeLocalPosts(storage: LocalStorageLike, posts: readonly Post[]): void {
  writeNamespaceMember(storage, "posts", posts);
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export interface LocalPageQuery {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface LocalCreateRootInput {
  readonly boardId: BoardId;
  readonly title: string;
  readonly content: string;
}

export interface LocalCreateReplyInput {
  readonly content: string;
}

export interface LocalRepositoryOptions {
  readonly storage: LocalStorageLike;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Generates the ID for the n-th local post (1-based). Must be UUID-compatible. */
  readonly newPostId?: (sequence: number) => string;
  /** Defaults to the bundled `sample-data/` fixtures. */
  readonly sample?: SampleData;
}

export interface LocalRepository {
  readonly boards: readonly BoardMeta[];
  listBoards(): BoardsResponse;
  getBoard(boardId: string): BoardResponse;
  listBoardPosts(boardId: string, page?: LocalPageQuery): BoardPostsResponse;
  getThread(postId: string, page?: LocalPageQuery): ThreadResponse;
  createRootPost(input: LocalCreateRootInput, handle: string): PostResponse;
  createReply(postId: string, input: LocalCreateReplyInput, handle: string): PostResponse;
  /** Every current post (seed and local), ordered `createdAt ASC, postId ASC`. */
  allPosts(): Post[];
  /** Resolves a public ID to the current post, or undefined. */
  findPost(postId: string): Post | undefined;
}

/** Deterministic local IDs: `10ca1000-0000-4000-8000-<12-digit sequence>`. */
export function defaultLocalPostId(sequence: number): string {
  return `10ca1000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const oldestFirst = (a: Post, b: Post): number => compare(a.createdAt, b.createdAt) || compare(a.postId, b.postId);
export const newestFirst = (a: Post, b: Post): number => compare(b.createdAt, a.createdAt) || compare(b.postId, a.postId);

interface Position {
  readonly createdAt: string;
  readonly postId: string;
}

function readPosition(body: Record<string, unknown>): Position {
  const { a, i } = body;
  if (typeof a !== "string" || typeof i !== "string") throw invalidCursor();
  return { createdAt: a, postId: i };
}

/** Pages `sorted` from just after `cursor`'s position in the same order. */
function paginate(
  sorted: readonly Post[],
  order: (a: Post, b: Post) => number,
  kind: string,
  scope: string,
  page: LocalPageQuery,
  limit: number,
): { items: Post[]; next: string | null } {
  let start = 0;
  if (page.cursor !== undefined) {
    const after = readPosition(decodeCursor(page.cursor, kind, scope));
    const marker = { createdAt: after.createdAt, postId: after.postId } as Post;
    start = sorted.findIndex((post) => order(post, marker) > 0);
    if (start === -1) start = sorted.length;
  }
  const items = sorted.slice(start, start + limit);
  const last = items[items.length - 1];
  const next =
    start + limit < sorted.length && last !== undefined
      ? encodeCursor(kind, scope, { a: last.createdAt, i: last.postId })
      : null;
  return { items, next };
}

export function createLocalRepository(options: LocalRepositoryOptions): LocalRepository {
  const { storage } = options;
  const now = options.now ?? Date.now;
  const newPostId = options.newPostId ?? defaultLocalPostId;
  const sample = options.sample ?? loadSampleData();
  const seedById = new Map(sample.posts.map((post) => [post.postId, post]));

  function localPosts(): Post[] {
    return readLocalPosts(storage, seedById);
  }

  function allPosts(): Post[] {
    return [...sample.posts, ...localPosts()].sort(oldestFirst);
  }

  function findPost(postId: string): Post | undefined {
    return seedById.get(postId) ?? localPosts().find((post) => post.postId === postId);
  }

  function boardView(meta: BoardMeta, posts: readonly Post[]): Board {
    const inBoard = posts.filter((post) => post.boardId === meta.boardId);
    const latest = inBoard.reduce<string | null>(
      (max, post) => (max === null || post.createdAt > max ? post.createdAt : max),
      null,
    );
    return {
      boardId: meta.boardId,
      name: meta.name,
      description: meta.description,
      threadCount: inBoard.filter((post) => post.threadId === post.postId).length,
      messageCount: inBoard.length,
      latestActivityAt: latest,
    };
  }

  function requireBoard(boardId: string): BoardMeta {
    const meta = isBoardId(boardId) ? sample.boards.find((b) => b.boardId === boardId) : undefined;
    if (meta === undefined) throw localError("NOT_FOUND");
    return meta;
  }

  /** Resolves a root post; a reply ID is a 400 ROOT_POST_REQUIRED naming the root. */
  function requireRoot(rawPostId: string): Post {
    const postId = validatePublicId(rawPostId);
    const post = findPost(postId);
    if (post === undefined) throw localError("NOT_FOUND");
    if (post.threadId !== post.postId) {
      throw localError("ROOT_POST_REQUIRED", { postId: `Use the root post threadId ${post.threadId}.` });
    }
    return post;
  }

  function timestamp(): string {
    const ms = now();
    if (!Number.isFinite(ms)) throw new RangeError("Local clock returned an invalid time.");
    return new Date(ms).toISOString();
  }

  function insert(build: (postId: string, at: string) => Post): PostResponse {
    const existing = localPosts();
    let sequence = existing.length + 1;
    let postId = newPostId(sequence).toLowerCase();
    while (seedById.has(postId) || existing.some((post) => post.postId === postId)) {
      sequence += 1;
      postId = newPostId(sequence).toLowerCase();
    }
    const post = parsePost(build(postId, timestamp()));
    writeLocalPosts(storage, [...existing, post]);
    return { post };
  }

  return {
    boards: sample.boards,

    listBoards() {
      const posts = allPosts();
      return { boards: sample.boards.map((meta) => boardView(meta, posts)), unavailable: [] };
    },

    getBoard(boardId) {
      return { board: boardView(requireBoard(boardId), allPosts()) };
    },

    listBoardPosts(boardId, page = {}) {
      const meta = requireBoard(boardId);
      const limit = validatePageLimit(page.limit, ROOTS_PAGE);
      const roots = allPosts()
        .filter((post) => post.boardId === meta.boardId && post.threadId === post.postId)
        .sort(newestFirst);
      const { items, next } = paginate(roots, newestFirst, "board", meta.boardId, page, limit);
      return { posts: items, page: { hasMore: next !== null, nextCursor: next } };
    },

    getThread(postId, page = {}) {
      const root = requireRoot(postId);
      const limit = validatePageLimit(page.limit, REPLIES_PAGE);
      const replies = allPosts().filter((post) => post.threadId === root.postId && post.postId !== root.postId);
      const { items, next } = paginate(replies, oldestFirst, "thread", root.postId, page, limit);
      return { post: root, replies: items, page: { hasMore: next !== null, nextCursor: next } };
    },

    createRootPost(input, handle) {
      const author = validateHandle(handle);
      const boardId = validateBoardId(input.boardId);
      const title = validateTitle(input.title);
      const content = validateContent(input.content);
      return insert((postId, at) => ({
        postId,
        boardId,
        threadId: postId,
        handle: author,
        title,
        content,
        createdAt: at,
        updatedAt: at,
        status: "active",
      }));
    },

    createReply(postId, input, handle) {
      const author = validateHandle(handle);
      const root = requireRoot(postId);
      const content = validateContent(input.content);
      // Associations come from the stored root, never from client values.
      return insert((replyId, at) => ({
        postId: replyId,
        boardId: root.boardId,
        threadId: root.postId,
        handle: author,
        title: null,
        content,
        createdAt: at,
        updatedAt: at,
        status: "active",
      }));
    },

    allPosts,
    findPost,
  };
}
