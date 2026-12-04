import { useCallback, useId, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { searchPath } from "../../app/commandRouter";
import {
  BOARD_IDS,
  codePointLength,
  isBoardId,
  KEYWORD_MAX_LENGTH,
  KEYWORD_MIN_LENGTH,
  trimOuter,
  type BoardId,
} from "../../lib/commands/model";
import type { SearchResponse, SearchResult } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { ProgressBar } from "../fx/ProgressBar";
import { AsciiRule, BoardTag } from "./retro";
import { BUTTON_CLASS, CARD_CLASS, FIELD_CLASS, LINK_CLASS, SafeErrorNotice } from "./SafeErrorNotice";
import { Timestamp } from "./Timestamp";
import { useLatestLoad } from "./useLatestLoad";

/**
 * Search view at `/search?q=&boardId=` (Requirements 5.14, 5.15, 5.17): a
 * labeled form, bounded results linking to their threads, cursor "Load more",
 * a visible disclosure when results are partial or truncated (design 5.4),
 * a no-match message naming the keyword and board filter, and
 * loading/error/retry states. The result count is never shown as a total.
 */

export const BOUNDED_NOTICE = "Bounded search: these results may not include every matching post.";

const REASON_TEXT: Readonly<Record<string, string>> = {
  WORK_BOUND_REACHED: "the search reached its per-request work limit.",
  QUERY_TERM_BOUND_REACHED: "only the first three search terms were used.",
  MULTIPLE_WORK_BOUNDS_REACHED: "more than one search work limit was reached.",
  RESULT_BOUND_REACHED: "more posts matched than a bounded search keeps.",
  MULTIPLE_SEARCH_BOUNDS_REACHED: "both the work limit and the result limit were reached.",
  NO_SEARCHABLE_TERMS: "the keyword has no searchable terms (only common words or symbols).",
};

/** Plain-language explanation of a search reason code; unknown codes are shown as-is. */
export function describeSearchReason(reason: string | null): string {
  if (reason === null) return "the search reached its bounded coverage limit.";
  return REASON_TEXT[reason] ?? reason;
}

export interface SearchQuery {
  readonly q: string;
  readonly boardId?: BoardId;
}

export interface SearchValidation {
  readonly keyword?: string;
  readonly boardId?: string;
}

/** Validates a keyword (2-100 code points after trimming) and optional board filter. */
export function validateSearch(rawKeyword: string, rawBoardId: string): { query: SearchQuery } | { errors: SearchValidation } {
  const q = trimOuter(rawKeyword);
  const errors: { keyword?: string; boardId?: string } = {};
  const length = codePointLength(q);
  if (length < KEYWORD_MIN_LENGTH || length > KEYWORD_MAX_LENGTH) {
    errors.keyword = `Enter a keyword of ${KEYWORD_MIN_LENGTH}-${KEYWORD_MAX_LENGTH} characters.`;
  }
  if (rawBoardId !== "" && !isBoardId(rawBoardId)) {
    errors.boardId = "Choose one of the listed boards, or All boards.";
  }
  if (errors.keyword !== undefined || errors.boardId !== undefined) return { errors };
  return { query: rawBoardId === "" ? { q } : { q, boardId: rawBoardId as BoardId } };
}

/** Thread link for a result; replies anchor to their own post within the thread. */
export function resultHref(result: SearchResult): string {
  const base = `/threads/${encodeURIComponent(result.threadId)}`;
  return result.postId === result.threadId ? base : `${base}#post-${encodeURIComponent(result.postId)}`;
}

function boardLabel(boardId: BoardId | undefined): string {
  return boardId === undefined ? "All boards" : boardId;
}

function isBounded(response: SearchResponse): boolean {
  return response.search.partial || response.search.truncated;
}

export function SearchView() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const urlKeyword = params.get("q") ?? "";
  const urlBoard = params.get("boardId") ?? "";
  const hasQuery = params.has("q");
  const checked = hasQuery ? validateSearch(urlKeyword, urlBoard) : null;

  // Same URL shape the SEARCH command produces (shared command router).
  const onSearch = (query: SearchQuery) => void navigate(searchPath(query.q, query.boardId));

  return (
    <section aria-labelledby="search-title" className="flex flex-col gap-4">
      <div>
        <h1 id="search-title" className="text-2xl text-primary">
          Search
        </h1>
        <AsciiRule char="=" className="mt-2" />
      </div>
      <SearchForm
        key={`${urlKeyword}\u0000${urlBoard}`}
        initialKeyword={urlKeyword}
        initialBoard={urlBoard}
        initialErrors={checked !== null && "errors" in checked ? checked.errors : {}}
        onSearch={onSearch}
      />
      {checked === null && (
        <p className="text-text-muted" data-testid="search-idle">
          Enter a keyword to search posts and replies across the boards.
        </p>
      )}
      {checked !== null && "query" in checked && (
        <SearchResults key={`${checked.query.q}\u0000${checked.query.boardId ?? ""}`} query={checked.query} />
      )}
    </section>
  );
}

interface SearchFormProps {
  readonly initialKeyword: string;
  readonly initialBoard: string;
  readonly initialErrors: SearchValidation;
  onSearch(query: SearchQuery): void;
}

function SearchForm({ initialKeyword, initialBoard, initialErrors, onSearch }: SearchFormProps) {
  const id = useId();
  const [keyword, setKeyword] = useState(initialKeyword);
  const [board, setBoard] = useState(isBoardId(initialBoard) || initialBoard === "" ? initialBoard : "");
  const [errors, setErrors] = useState<SearchValidation>(initialErrors);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = validateSearch(keyword, board);
    if ("errors" in result) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    onSearch(result.query);
  };

  const keywordHint = `${id}-keyword-hint`;
  const keywordError = `${id}-keyword-error`;
  const boardError = `${id}-board-error`;

  return (
    <form role="search" aria-label="Search posts" noValidate onSubmit={onSubmit} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-keyword`}>Keyword</label>
        <input
          id={`${id}-keyword`}
          name="q"
          type="search"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          aria-invalid={errors.keyword !== undefined}
          aria-describedby={errors.keyword !== undefined ? `${keywordHint} ${keywordError}` : keywordHint}
          className={`${FIELD_CLASS} w-full max-w-xl`}
        />
        <p id={keywordHint} className="text-text-muted">
          {KEYWORD_MIN_LENGTH}-{KEYWORD_MAX_LENGTH} characters. Matches whole words in titles and content.
        </p>
        {errors.keyword !== undefined && (
          <p id={keywordError} className="text-error">
            {errors.keyword}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-board`}>Board filter</label>
        <select
          id={`${id}-board`}
          name="boardId"
          value={board}
          onChange={(event) => setBoard(event.target.value)}
          aria-invalid={errors.boardId !== undefined}
          aria-describedby={errors.boardId !== undefined ? boardError : undefined}
          className={`${FIELD_CLASS} w-full max-w-xs`}
        >
          <option value="">All boards</option>
          {BOARD_IDS.map((boardId) => (
            <option key={boardId} value={boardId}>
              {boardId}
            </option>
          ))}
        </select>
        {errors.boardId !== undefined && (
          <p id={boardError} className="text-error">
            {errors.boardId}
          </p>
        )}
      </div>
      <div>
        <button type="submit" className={`${BUTTON_CLASS} border-primary text-primary`}>
          Search
        </button>
      </div>
    </form>
  );
}

function ResultItem({ result }: { readonly result: SearchResult }) {
  const isReply = result.postId !== result.threadId;
  return (
    <li className={`${CARD_CLASS} flex min-w-0 flex-col gap-1 p-3`} data-testid="search-result">
      <p className="flex flex-wrap items-center gap-x-2 break-words text-text-muted">
        <BoardTag boardId={result.boardId} />
        <span aria-hidden="true">{isReply ? "REPLY" : "ROOT"}</span>
        <span>
          <span className="text-warning">{result.handle}</span> at <Timestamp value={result.createdAt} />
        </span>
      </p>
      <Link to={resultHref(result)} className={`${LINK_CLASS} min-w-0 break-words text-primary`}>
        <span aria-hidden="true" className="mr-2 text-text-muted">
          &gt;&gt;
        </span>
        {isReply ? "Reply in discussion" : result.title}
      </Link>
      <p className="whitespace-pre-wrap break-words border-l-2 border-border pl-3">{result.excerpt}</p>
    </li>
  );
}

function BoundedNotice({ response }: { readonly response: SearchResponse }) {
  return (
    <div role="status" className="border border-info px-3 py-2 text-info" data-testid="search-bounded">
      <p>{BOUNDED_NOTICE}</p>
      <p>Reason: {describeSearchReason(response.search.reason)}</p>
    </div>
  );
}

function SearchResults({ query }: { readonly query: SearchQuery }) {
  const { client } = useFeatures();
  const { q, boardId } = query;
  // Primitive deps: the parent rebuilds `query` on every render.
  const load = useCallback(
    (signal: AbortSignal) => client.search(boardId === undefined ? { q } : { q, boardId }, { signal }),
    [client, q, boardId],
  );
  const { state, retry, loadMore } = useLatestLoad<SearchResponse>(load);

  const onLoadMore = () =>
    loadMore(async (current, signal) => {
      if (current.page.nextCursor === null) return current;
      const next = await client.search({ ...query, cursor: current.page.nextCursor }, { signal });
      const seen = new Set(current.results.map((r) => r.postId));
      return {
        results: [...current.results, ...next.results.filter((r) => !seen.has(r.postId))],
        page: next.page,
        search: {
          partial: current.search.partial || next.search.partial,
          truncated: current.search.truncated || next.search.truncated,
          reason: next.search.reason ?? current.search.reason,
        },
      };
    });

  const filter = boardLabel(query.boardId);

  return (
    <div aria-busy={state.status === "loading"} className="flex flex-col gap-3" data-testid="search-results">
      <h2 className="text-lg text-text-bright">
        Results for <span className="break-words">&quot;{query.q}&quot;</span> in {filter}
      </h2>
      {state.status === "loading" && (
        <div role="status" className="flex flex-wrap items-center gap-3 text-text-muted" data-testid="search-loading">
          <ProgressBar label="Searching posts" width={16} />
          <span>Searching...</span>
        </div>
      )}
      {state.status === "error" && <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry search" />}
      {state.status === "ready" && (
        <>
          {isBounded(state.data) && <BoundedNotice response={state.data} />}
          {state.data.results.length === 0 ? (
            <div role="status" className="flex flex-col gap-1" data-testid="search-empty">
              <p>
                No matching posts were found for <span className="break-words">&quot;{query.q}&quot;</span> in {filter}{" "}
                within the searched coverage.
              </p>
              {state.data.search.partial && (
                <p>Search coverage was bounded, so some matching posts may not have been checked.</p>
              )}
              {state.data.search.reason === "NO_SEARCHABLE_TERMS" && (
                <p>Reason: {describeSearchReason(state.data.search.reason)}</p>
              )}
            </div>
          ) : (
            <>
              <p className="text-text-muted" data-testid="search-shown">
                {isBounded(state.data)
                  ? `Showing ${state.data.results.length} posts found within the bounded search coverage.`
                  : `Showing ${state.data.results.length} matching posts loaded so far.`}
              </p>
              <ol className="flex flex-col gap-2" aria-label="Search results">
                {state.data.results.map((result) => (
                  <ResultItem key={result.postId} result={result} />
                ))}
              </ol>
            </>
          )}
          {state.data.page.hasMore && state.more.status !== "error" && (
            <div>
              <button
                type="button"
                className={BUTTON_CLASS}
                disabled={state.more.status === "loading"}
                onClick={onLoadMore}
              >
                {state.more.status === "loading" ? "Loading more..." : "Load more results"}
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
    </div>
  );
}
