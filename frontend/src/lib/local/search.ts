/**
 * Local_Mode bounded lexical search (design 5.1-5.4).
 *
 * This is a TypeScript re-implementation of the backend search contract over
 * in-browser data. It deliberately emulates the backend's bounded index
 * instead of doing a free substring scan, so the two modes return the same
 * results, order, and partial/truncated flags for the same data:
 *
 * - Tokens: NFKC, case-fold, `[a-z0-9]+`, stop words removed, length 2-24.
 * - Each post indexes at most 24 tokens (8 title tokens first, then content
 *   tokens), each by descending frequency then lexical order.
 * - A query uses at most its first three unique terms (`partial` if more).
 * - Each term inspects at most 150 index entries, newest first (`partial` if
 *   a window is cut). A candidate must appear in every term window (AND).
 * - score = 20 * matched terms + per term (8 * min(title tf, 3) + min(content tf, 5)).
 * - Order: score DESC, createdAt DESC, postId DESC.
 * - At most 60 candidates are kept (`truncated` if more), and later pages
 *   traverse that snapshot through the cursor.
 */

import type { BoardId, Post, SearchMeta, SearchResponse, SearchResult } from "../api/schemas";
import { decodeCursor, encodeCursor, invalidCursor } from "./cursor";
import { SEARCH_PAGE, validateBoardId, validateKeyword, validatePageLimit } from "./validation";

export const MIN_TOKEN_LENGTH = 2;
export const MAX_TOKEN_LENGTH = 24;
export const MAX_TITLE_TERMS = 8;
export const MAX_TERMS_PER_POST = 24;
export const MAX_QUERY_TERMS = 3;
export const TERM_WINDOW = 150;
export const MAX_CANDIDATES = 60;
export const EXCERPT_MAX = 240;

export const SEARCH_REASONS = {
  workBound: "WORK_BOUND_REACHED",
  queryTermBound: "QUERY_TERM_BOUND_REACHED",
  multipleWorkBounds: "MULTIPLE_WORK_BOUNDS_REACHED",
  resultBound: "RESULT_BOUND_REACHED",
  multipleSearchBounds: "MULTIPLE_SEARCH_BOUNDS_REACHED",
  noSearchableTerms: "NO_SEARCHABLE_TERMS",
} as const;

/**
 * Fixed English stop-word set. It matches the backend set in
 * `backend/services/tokenize.py` (`STOP_WORDS_TEXT`); change both together.
 */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be but by for from has have i if in is it its of on or so " +
    "that the their them then there these they this to was we were what when which " +
    "who will with you your"
  ).split(" "),
);

const TOKEN_PATTERN = /[a-z0-9]+/g;

/**
 * NFKC then case-fold. JavaScript has no full case-fold, so lower-casing is
 * followed by the folds that produce ASCII letters (sharp s to "ss").
 */
function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\u00df/g, "ss");
}

/** All searchable tokens in text order (duplicates kept). */
export function tokenize(text: string): string[] {
  const matches = normalizeText(text).match(TOKEN_PATTERN) ?? [];
  return matches.filter(
    (token) => token.length >= MIN_TOKEN_LENGTH && token.length <= MAX_TOKEN_LENGTH && !STOP_WORDS.has(token),
  );
}

export interface PostTerm {
  readonly token: string;
  readonly titleFrequency: number;
  readonly contentFrequency: number;
}

function frequencies(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

function ranked(counts: ReadonlyMap<string, number>): string[] {
  return [...counts.keys()].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || compare(a, b));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The at most 24 tokens a post is indexed under (design 5.1 step 3). */
export function selectPostTerms(title: string | null, content: string): PostTerm[] {
  const titleCounts = frequencies(tokenize(title ?? ""));
  const contentCounts = frequencies(tokenize(content));
  const selected = ranked(titleCounts).slice(0, MAX_TITLE_TERMS);
  for (const token of ranked(contentCounts)) {
    if (selected.length >= MAX_TERMS_PER_POST) break;
    if (!selected.includes(token)) selected.push(token);
  }
  return selected.map((token) => ({
    token,
    titleFrequency: titleCounts.get(token) ?? 0,
    contentFrequency: contentCounts.get(token) ?? 0,
  }));
}

export interface NormalizedQuery {
  /** At most three unique terms, in query order. */
  readonly terms: readonly string[];
  /** True when more than three unique terms were present. */
  readonly termBoundReached: boolean;
}

/** Normalizes an already validated keyword (design 5.1 step 5). */
export function normalizeQuery(keyword: string): NormalizedQuery {
  const unique: string[] = [];
  for (const token of tokenize(keyword.trim())) if (!unique.includes(token)) unique.push(token);
  return { terms: unique.slice(0, MAX_QUERY_TERMS), termBoundReached: unique.length > MAX_QUERY_TERMS };
}

// ---------------------------------------------------------------------------
// Candidate retrieval and ranking
// ---------------------------------------------------------------------------

export interface RankedCandidate {
  readonly postId: string;
  readonly score: number;
}

export interface RankResult {
  readonly candidates: readonly RankedCandidate[];
  readonly search: SearchMeta;
}

function newestFirst(a: Post, b: Post): number {
  return compare(b.createdAt, a.createdAt) || compare(b.postId, a.postId);
}

function searchMeta(partialReasons: readonly string[], truncated: boolean): SearchMeta {
  const partial = partialReasons.length > 0;
  let reason: string | null = null;
  if (partial && truncated) reason = SEARCH_REASONS.multipleSearchBounds;
  else if (truncated) reason = SEARCH_REASONS.resultBound;
  else if (partialReasons.length > 1) reason = SEARCH_REASONS.multipleWorkBounds;
  else if (partial) reason = partialReasons[0] ?? null;
  return { partial, truncated, reason };
}

/**
 * Ranks candidates for normalized terms over the given active posts. Posts are
 * indexed under their selected terms only, exactly as the backend index is.
 */
export function rankCandidates(
  posts: readonly Post[],
  query: NormalizedQuery,
  boardId?: BoardId,
): RankResult {
  if (query.terms.length === 0) {
    return { candidates: [], search: { partial: false, truncated: false, reason: SEARCH_REASONS.noSearchableTerms } };
  }
  const scoped = (boardId === undefined ? [...posts] : posts.filter((p) => p.boardId === boardId)).sort(newestFirst);
  const indexed = new Map(scoped.map((post) => [post.postId, selectPostTerms(post.title, post.content)]));

  let windowCut = false;
  const windows: Map<string, PostTerm>[] = query.terms.map((term) => {
    const entries = new Map<string, PostTerm>();
    let seen = 0;
    for (const post of scoped) {
      const entry = indexed.get(post.postId)?.find((t) => t.token === term);
      if (entry === undefined) continue;
      if (seen === TERM_WINDOW) {
        windowCut = true;
        break;
      }
      seen += 1;
      entries.set(post.postId, entry);
    }
    return entries;
  });

  const scored: { post: Post; score: number }[] = [];
  for (const post of scoped) {
    const entries = windows.map((window) => window.get(post.postId));
    if (entries.some((entry) => entry === undefined)) continue;
    let score = 20 * entries.length;
    for (const entry of entries as PostTerm[]) {
      score += 8 * Math.min(entry.titleFrequency, 3) + Math.min(entry.contentFrequency, 5);
    }
    scored.push({ post, score });
  }
  scored.sort((a, b) => b.score - a.score || newestFirst(a.post, b.post));

  const partialReasons: string[] = [];
  if (windowCut) partialReasons.push(SEARCH_REASONS.workBound);
  if (query.termBoundReached) partialReasons.push(SEARCH_REASONS.queryTermBound);
  const truncated = scored.length > MAX_CANDIDATES;
  return {
    candidates: scored.slice(0, MAX_CANDIDATES).map(({ post, score }) => ({ postId: post.postId, score })),
    search: searchMeta(partialReasons, truncated),
  };
}

// ---------------------------------------------------------------------------
// Public search with snapshot pagination
// ---------------------------------------------------------------------------

export interface LocalSearchInput {
  readonly q: string;
  readonly boardId?: BoardId;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface SearchSource {
  /** Every current active post (roots and replies). */
  readonly posts: readonly Post[];
  /** Resolves the current root for a reply's reply-context excerpt. */
  readonly rootOf: (threadId: string) => Post | undefined;
}

export function truncateText(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 3).join("").trimEnd()}...`;
}

/** Root: its own content. Reply: `Reply in "<root title>": <content>`. */
export function searchExcerpt(post: Post, root: Post | undefined): string {
  if (post.threadId === post.postId) return truncateText(post.content, EXCERPT_MAX);
  const context = root?.title ? `Reply in "${root.title}": ` : "Reply: ";
  return truncateText(`${context}${post.content}`, EXCERPT_MAX);
}

function toResult(post: Post, source: SearchSource): SearchResult {
  return {
    postId: post.postId,
    boardId: post.boardId,
    threadId: post.threadId,
    handle: post.handle,
    title: post.threadId === post.postId ? post.title : null,
    excerpt: searchExcerpt(post, source.rootOf(post.threadId)),
    createdAt: post.createdAt,
  };
}

const SEARCH_CURSOR_KIND = "search";

function readSnapshot(body: Record<string, unknown>): { ids: string[]; offset: number; search: SearchMeta } {
  const { ids, o, p, t, r } = body;
  if (!Array.isArray(ids) || ids.length > MAX_CANDIDATES || !ids.every((id) => typeof id === "string")) {
    throw invalidCursor();
  }
  if (typeof o !== "number" || !Number.isSafeInteger(o) || o < 1 || o >= ids.length) throw invalidCursor();
  if (typeof p !== "boolean" || typeof t !== "boolean" || !(r === null || typeof r === "string")) {
    throw invalidCursor();
  }
  return { ids: ids as string[], offset: o, search: { partial: p, truncated: t, reason: r } };
}

/** Local equivalent of `GET /search`. Throws VALIDATION_ERROR or INVALID_CURSOR. */
export function searchPosts(source: SearchSource, input: LocalSearchInput): SearchResponse {
  const keyword = validateKeyword(input.q);
  const boardId = input.boardId === undefined ? undefined : validateBoardId(input.boardId);
  const limit = validatePageLimit(input.limit, SEARCH_PAGE);
  const query = normalizeQuery(keyword);
  const scope = `${boardId ?? "*"}|${query.terms.join(" ")}`;

  let ids: string[];
  let offset: number;
  let search: SearchMeta;
  if (input.cursor === undefined) {
    const ranked = rankCandidates(source.posts, query, boardId);
    ids = ranked.candidates.map((c) => c.postId);
    offset = 0;
    search = ranked.search;
  } else {
    ({ ids, offset, search } = readSnapshot(decodeCursor(input.cursor, SEARCH_CURSOR_KIND, scope)));
  }

  const byId = new Map(source.posts.map((post) => [post.postId, post]));
  const end = Math.min(offset + limit, ids.length);
  const results: SearchResult[] = [];
  for (const id of ids.slice(offset, end)) {
    const post = byId.get(id);
    // A post that is gone or moved out of scope is skipped, never reordered.
    if (post === undefined || (boardId !== undefined && post.boardId !== boardId)) continue;
    results.push(toResult(post, source));
  }
  const nextCursor =
    end < ids.length
      ? encodeCursor(SEARCH_CURSOR_KIND, scope, { ids, o: end, p: search.partial, t: search.truncated, r: search.reason })
      : null;
  return { results, page: { hasMore: nextCursor !== null, nextCursor }, search };
}
