/**
 * Local_Mode deterministic Sysop fallback (design 12.1, 12.3, 13.6;
 * Requirements 7.4, 7.5, 8.6, 8.7, 15.3, 15.5).
 *
 * A fixed intent classifier over the normalized question and explicit context
 * selects one bounded retrieval plan, then an extractive template builds the
 * answer from retrieved records only:
 *
 * | Intent            | Retrieval                         |
 * |-------------------|-----------------------------------|
 * | thread help       | `get_thread` (root + 20 replies)  |
 * | board guidance    | `list_boards` + board activity    |
 * | board summary     | `summarize_board` (10 roots)      |
 * | topic discovery   | `search_posts` (bounded, 10)      |
 * | community summary | `get_recent_posts` + `list_boards`|
 *
 * No randomness, model, or current-time component affects answer text or
 * citations; `observedAt` is the only clock-dependent field. Answers are
 * capped at 180 words and five citations. Citations use the root `threadId`
 * and the specific `postId`. Output is labeled `mode: "fallback"` with the
 * `LOCAL_MODE` availability reason.
 */

import type { Availability, BoardId, Citation, Post, SearchResult, SysopResponse } from "../api/schemas";
import type { BoardMeta, LocalRepository } from "./repository";
import { newestFirst } from "./repository";
import { searchPosts, tokenize, truncateText } from "./search";
import { validationError } from "./errors";
import { validateBoardId, validateQuestion } from "./validation";

export const MAX_ANSWER_WORDS = 180;
export const MAX_CITATIONS = 5;
export const LOCAL_AVAILABILITY: Availability = { status: "degraded", reason: "LOCAL_MODE" };
export const LOCAL_MODE_LABEL = "LOCAL MODE - SAMPLE DATA";
export const NO_MATCH_TEXT = "No matching NIGHTLINE information was found in the bounded retrieval.";
export const LOCAL_SCOPE_TEXT = "Local mode searched only the sample data and posts saved in this browser.";

const SEARCH_TOOL_LIMIT = 10;
const RECENT_LIMIT = 10;
const BOARD_POST_LIMIT = 10;
const THREAD_REPLY_LIMIT = 20;
const EXCERPT_CHARS = 160;
const LABEL_MAX = 200;

export type FallbackIntent = "thread" | "board_guidance" | "board_summary" | "topic_discovery" | "community_summary";

export interface LocalSysopInput {
  readonly question: string;
  readonly boardId?: BoardId;
  readonly threadId?: string;
}

export interface LocalSysopOptions {
  /** Milliseconds since the epoch, used only for `observedAt`. Defaults to `Date.now`. */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Intent classification
// ---------------------------------------------------------------------------

const GUIDANCE_PATTERNS: readonly RegExp[] = [
  /\b(which|what) board\b/,
  /\bwhere (should|do|can|could|would) i (post|ask|put|share|start)\b/,
  /\b(best|right|correct|appropriate) board\b/,
  /\bboard (fits|fit|suits|for my|for this|for a)\b/,
];

const SUMMARY_WORDS = new Set([
  "summary", "summarize", "summarise", "summarized", "summaries", "overview", "recap", "digest",
  "highlights", "happening", "going", "new", "latest", "recent", "recently", "trending", "activity",
]);

const DISCOVERY_WORDS = new Set([
  "find", "search", "look", "show", "list", "discussion", "discussions", "post", "posts", "thread",
  "threads", "topic", "topics", "about", "anyone", "talking", "discussing", "discussed", "mention",
  "mentions", "mentioned", "related", "regarding",
]);

const FILLER_WORDS = new Set([
  "tell", "me", "please", "can", "could", "would", "should", "give", "us", "any", "some", "all",
  "nightline", "board", "boards", "community", "sysop", "help", "know", "does", "do", "did", "how",
  "where", "why", "been", "lately", "today", "people", "members", "someone", "ask", "asking", "my",
  "our", "here", "one", "fit", "fits", "best", "right", "start", "share", "put", "question",
  "questions", "want", "need", "like", "get", "say", "saying", "said", "now", "currently",
  // Same as the backend fallback: "What is everyone discussing today?" is a community summary.
  "everyone", "everybody", "anybody",
]);

function normalizedQuestion(question: string): string {
  return question.normalize("NFKC").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

function boardPhrase(meta: BoardMeta): RegExp {
  // "community" alone means the whole BBS; the COMMUNITY board needs "community board".
  const phrase = meta.boardId === "COMMUNITY" ? "community board" : meta.name.toLowerCase();
  return new RegExp(`\\b${phrase.replace(/\s+/g, "\\s+")}\\b`);
}

function mentionedBoard(text: string, boards: readonly BoardMeta[]): BoardMeta | undefined {
  return boards.find((meta) => boardPhrase(meta).test(text));
}

function contentTerms(text: string, board: BoardMeta | undefined): string[] {
  const boardTokens = new Set(board === undefined ? [] : tokenize(board.name));
  const terms: string[] = [];
  for (const token of tokenize(text)) {
    if (SUMMARY_WORDS.has(token) || DISCOVERY_WORDS.has(token) || FILLER_WORDS.has(token)) continue;
    if (boardTokens.has(token) || terms.includes(token)) continue;
    terms.push(token);
  }
  return terms;
}

export interface ClassifiedQuestion {
  readonly intent: FallbackIntent;
  readonly board: BoardMeta | undefined;
  readonly terms: readonly string[];
}

/** Pure, fixed intent classifier (exported for tests). */
export function classifyQuestion(
  question: string,
  boards: readonly BoardMeta[],
  context: { readonly boardId?: BoardId; readonly threadId?: string } = {},
): ClassifiedQuestion {
  const text = normalizedQuestion(question);
  const contextBoard = context.boardId === undefined ? undefined : boards.find((b) => b.boardId === context.boardId);
  const board = contextBoard ?? mentionedBoard(text, boards);
  const terms = contentTerms(text, board);
  if (context.threadId !== undefined) return { intent: "thread", board, terms };
  if (GUIDANCE_PATTERNS.some((pattern) => pattern.test(text))) {
    return { intent: "board_guidance", board: undefined, terms: contentTerms(text, undefined) };
  }
  const summaryWording = tokenize(text).some((token) => SUMMARY_WORDS.has(token));
  if (board !== undefined) {
    return { intent: summaryWording || terms.length === 0 ? "board_summary" : "topic_discovery", board, terms };
  }
  return { intent: terms.length > 0 ? "topic_discovery" : "community_summary", board, terms };
}

// ---------------------------------------------------------------------------
// Template helpers
// ---------------------------------------------------------------------------

interface Draft {
  readonly answer: string;
  readonly citations: readonly Citation[];
}

function capWords(text: string, max: number): string {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  return words.length <= max ? words.join(" ") : `${words.slice(0, max - 1).join(" ")} ...`;
}

function label(text: string): string {
  return truncateText(text, LABEL_MAX);
}

function boardName(boards: readonly BoardMeta[], boardId: BoardId): string {
  const meta = boards.find((b) => b.boardId === boardId);
  return meta === undefined ? boardId : `${meta.name} (${boardId})`;
}

function firstSentence(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  const sentence = flat.split(/(?<=[.!?])\s/)[0] ?? flat;
  return truncateText(sentence, EXCERPT_CHARS);
}

function quote(text: string): string {
  return `"${text.replace(/"/g, "'")}"`;
}

function listPhrase(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function postCitation(post: Pick<Post, "boardId" | "threadId" | "postId" | "handle">, rootTitle: string | null): Citation {
  const isRoot = post.threadId === post.postId;
  return {
    boardId: post.boardId,
    threadId: post.threadId,
    postId: post.postId,
    label: label(isRoot ? (rootTitle ?? "Discussion") : `Reply by ${post.handle} in ${quote(rootTitle ?? "a discussion")}`),
  };
}

function boardsSuggestion(boards: readonly BoardMeta[]): string {
  return `Available boards: ${boards.map((b) => b.boardId).join(", ")}. Open one with READ <BOARD> or try a refined SEARCH keyword.`;
}

function noMatch(boards: readonly BoardMeta[], detail: string): Draft {
  return { answer: `${NO_MATCH_TEXT} ${detail} ${LOCAL_SCOPE_TEXT} ${boardsSuggestion(boards)}`, citations: [] };
}

function topTerms(posts: readonly Post[], count: number): string[] {
  const counts = new Map<string, number>();
  for (const post of posts) {
    for (const token of tokenize(`${post.title ?? ""} ${post.content}`)) {
      if (FILLER_WORDS.has(token) || SUMMARY_WORDS.has(token) || DISCOVERY_WORDS.has(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return [...counts.keys()]
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, count);
}

// ---------------------------------------------------------------------------
// Retrieval plans
// ---------------------------------------------------------------------------

function threadHelp(repo: LocalRepository, threadId: string, boardId: BoardId | undefined): Draft {
  const { post: root, replies, page } = repo.getThread(threadId, { limit: THREAD_REPLY_LIMIT });
  if (boardId !== undefined && root.boardId !== boardId) {
    throw validationError("threadId", "The thread is not on the requested board.");
  }
  const title = root.title ?? "Discussion";
  const handles: string[] = [];
  for (const post of [root, ...replies]) if (!handles.includes(post.handle)) handles.push(post.handle);
  const terms = topTerms([root, ...replies], 5);
  const parts = [
    `In the retrieved thread ${quote(title)} on ${boardName(repo.boards, root.boardId)}, ${listPhrase(handles)} ${handles.length === 1 ? "discusses" : "discuss"} ${listPhrase(terms) || "the opening post"}.`,
    `${root.handle} wrote: ${quote(firstSentence(root.content))}`,
  ];
  for (const reply of replies.slice(0, 2)) parts.push(`${reply.handle} replied: ${quote(firstSentence(reply.content))}`);
  parts.push(
    replies.length === 0
      ? "The thread has no retrieved replies."
      : `The retrieved page has ${plural(replies.length, "reply", "replies")}${page.hasMore ? "; more replies exist beyond it" : ""}.`,
  );
  const citations = [root, ...replies].slice(0, MAX_CITATIONS).map((post) => postCitation(post, title));
  return { answer: parts.join(" "), citations };
}

function boardSummary(repo: LocalRepository, meta: BoardMeta): Draft {
  const { board } = repo.getBoard(meta.boardId);
  const { posts } = repo.listBoardPosts(meta.boardId, { limit: BOARD_POST_LIMIT });
  const counts =
    board.threadCount === null || board.messageCount === null
      ? "thread and message counts are unavailable"
      : `${plural(board.threadCount, "thread", "threads")} and ${plural(board.messageCount, "message", "messages")}`;
  const activity = board.latestActivityAt === null ? "no recorded activity" : `recent activity at ${board.latestActivityAt}`;
  const shown = posts.slice(0, MAX_CITATIONS);
  const listing =
    shown.length === 0
      ? "No discussions were retrieved for this board."
      : `Retrieved discussions include ${listPhrase(shown.map((p) => `${quote(p.title ?? "")} by ${p.handle}`))}.`;
  const citations: Citation[] =
    shown.length === 0
      ? [{ boardId: meta.boardId, label: label(`${meta.name} board`) }]
      : shown.map((post) => postCitation(post, post.title));
  return { answer: `${boardName(repo.boards, meta.boardId)} has ${counts} and ${activity}. ${listing}`, citations };
}

function searchKeyword(terms: readonly string[]): string {
  let keyword = "";
  for (const term of terms) {
    const next = keyword === "" ? term : `${keyword} ${term}`;
    if (next.length > 100) break;
    keyword = next;
  }
  return keyword;
}

function describeResult(result: SearchResult, repo: LocalRepository): string {
  const where = boardName(repo.boards, result.boardId);
  if (result.title !== null) return `${quote(result.title)} on ${where} by ${result.handle}`;
  const root = repo.findPost(result.threadId);
  return `a reply by ${result.handle} in ${quote(root?.title ?? "a discussion")} on ${where}`;
}

function topicDiscovery(repo: LocalRepository, terms: readonly string[], board: BoardMeta | undefined): Draft {
  const keyword = searchKeyword(terms);
  const scope = board === undefined ? "" : ` on ${boardName(repo.boards, board.boardId)}`;
  const response = searchPosts(
    { posts: repo.allPosts(), rootOf: (id) => repo.findPost(id) },
    { q: keyword, boardId: board?.boardId, limit: SEARCH_TOOL_LIMIT },
  );
  const bounded = response.search.partial || response.search.truncated;
  const boundNote = bounded ? " Coverage was bounded, so other matching posts may exist." : "";
  if (response.results.length === 0) {
    return noMatch(repo.boards, `No posts matched ${quote(keyword)}${scope}.${boundNote}`);
  }
  const shown = response.results.slice(0, MAX_CITATIONS);
  const answer =
    `The bounded search found ${plural(response.results.length, "retrieved discussion", "retrieved discussions")} matching ${quote(keyword)}${scope}. ` +
    `Matches include ${listPhrase(shown.map((r) => describeResult(r, repo)))}.${boundNote}`;
  const citations = shown.map((result) =>
    postCitation(result, result.title ?? repo.findPost(result.threadId)?.title ?? null),
  );
  return { answer, citations };
}

function boardGuidance(repo: LocalRepository, terms: readonly string[]): Draft {
  const { boards } = repo.listBoards();
  const scored = repo.boards.map((meta, order) => {
    const vocabulary = new Set(tokenize(`${meta.name} ${meta.description}`));
    const matched = terms.filter((term) => vocabulary.has(term));
    return { meta, order, matched };
  });
  const ranked = scored.filter((s) => s.matched.length > 0).sort((a, b) => b.matched.length - a.matched.length || a.order - b.order);
  const best = ranked[0];
  if (best === undefined) {
    const listing = repo.boards.map((meta) => `${meta.boardId}: ${meta.description}`).join(" ");
    return {
      answer: `No board description directly matches that topic, so no single board is recommended. Based on current board descriptions: ${listing}`,
      citations: repo.boards.map((meta) => ({ boardId: meta.boardId, label: label(`${meta.name} board`) })),
    };
  }
  const view = boards.find((b) => b.boardId === best.meta.boardId);
  const activity =
    view?.latestActivityAt == null ? "It has no recorded activity yet." : `Its latest activity was at ${view.latestActivityAt}.`;
  const also = ranked.slice(1, 3).map((s) => boardName(repo.boards, s.meta.boardId));
  const alsoText = also.length === 0 ? "" : ` Also related: ${listPhrase(also)}.`;
  const citations: Citation[] = [{ boardId: best.meta.boardId, label: label(`${best.meta.name} board`) }];
  const latestRoot = repo.listBoardPosts(best.meta.boardId, { limit: 1 }).posts[0];
  if (latestRoot !== undefined) citations.push(postCitation(latestRoot, latestRoot.title));
  return {
    answer:
      `Based on current board descriptions, ${boardName(repo.boards, best.meta.boardId)} is the closest match because its description mentions ${listPhrase(best.matched)}. ${activity}${alsoText}`,
    citations,
  };
}

function communitySummary(repo: LocalRepository): Draft {
  const posts = repo.allPosts();
  const recent = [...posts].sort(newestFirst).slice(0, RECENT_LIMIT);
  if (recent.length === 0) return noMatch(repo.boards, "No posts were retrieved.");
  const { boards } = repo.listBoards();
  const threads = boards.reduce((sum, b) => sum + (b.threadCount ?? 0), 0);
  const messages = boards.reduce((sum, b) => sum + (b.messageCount ?? 0), 0);
  const shown = recent.slice(0, MAX_CITATIONS);
  const rootTitle = (post: Post) => (post.title ?? repo.findPost(post.threadId)?.title ?? null);
  const items = shown.map((post) =>
    post.title !== null
      ? `${quote(post.title)} on ${post.boardId} by ${post.handle}`
      : `a reply by ${post.handle} in ${quote(rootTitle(post) ?? "a discussion")} on ${post.boardId}`,
  );
  return {
    answer:
      `Recent retrieved NIGHTLINE activity includes ${listPhrase(items)}. ` +
      `Across ${plural(boards.length, "board", "boards")} there are ${plural(threads, "thread", "threads")} and ${plural(messages, "message", "messages")}.`,
    citations: shown.map((post) => postCitation(post, rootTitle(post))),
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Answers a Sysop question from local data. Throws the same Safe_Errors as the
 * backend for invalid input (VALIDATION_ERROR, NOT_FOUND, ROOT_POST_REQUIRED).
 */
export function answerLocalSysop(
  repo: LocalRepository,
  input: LocalSysopInput,
  options: LocalSysopOptions = {},
): SysopResponse {
  const question = validateQuestion(input.question);
  const boardId = input.boardId === undefined ? undefined : validateBoardId(input.boardId);
  const classified = classifyQuestion(question, repo.boards, { boardId, threadId: input.threadId });

  let draft: Draft;
  switch (classified.intent) {
    case "thread":
      draft = threadHelp(repo, input.threadId as string, boardId);
      break;
    case "board_guidance":
      draft = boardGuidance(repo, classified.terms);
      break;
    case "board_summary":
      draft = boardSummary(repo, classified.board as BoardMeta);
      break;
    case "topic_discovery":
      draft = topicDiscovery(repo, classified.terms, classified.board);
      break;
    case "community_summary":
      draft = communitySummary(repo);
      break;
  }

  const ms = (options.now ?? Date.now)();
  return {
    answer: capWords(draft.answer, MAX_ANSWER_WORDS),
    mode: "fallback",
    citations: draft.citations.slice(0, MAX_CITATIONS),
    observedAt: new Date(ms).toISOString(),
    availability: LOCAL_AVAILABILITY,
  };
}
