import { useCallback } from "react";
import { Link, useParams } from "react-router";
import { BOARD_IDS, type Board, type BoardId, type Page, type Post } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { isNewActivity, newestTimestamp } from "./activity";
import { BoardStats } from "./BoardCard";
import { AsciiRule, BoardTag, NewTag } from "./retro";
import { BUTTON_CLASS, CARD_CLASS, LINK_CLASS, SafeErrorNotice } from "./SafeErrorNotice";
import { Timestamp } from "./Timestamp";
import { useLatestLoad } from "./useLatestLoad";

/**
 * Board detail at `/boards/:boardId` (Requirements 4.6, 4.7, 5.1, 5.17): the
 * board description and verified counts, then recent root discussions with
 * handle and timestamp, cursor-based "Load more", and an accurate empty state
 * with a working compose link.
 */

interface BoardDetailData {
  readonly board: Board;
  readonly posts: readonly Post[];
  readonly page: Page;
}

function isBoardId(value: string | undefined): value is BoardId {
  return (BOARD_IDS as readonly string[]).includes(value ?? "");
}

export interface BoardDetailProps {
  /** Root discussions per page. Omit to use the API default (20). */
  readonly pageSize?: number;
}

export function BoardDetail({ pageSize }: BoardDetailProps) {
  const { boardId } = useParams();
  if (!isBoardId(boardId)) {
    return (
      <section aria-labelledby="board-title" className="flex flex-col gap-4">
        <h1 id="board-title" className="text-2xl text-primary">
          Board not found
        </h1>
        <p role="alert">There is no board with that identifier.</p>
        <Link to="/boards" className={LINK_CLASS}>
          Back to boards
        </Link>
      </section>
    );
  }
  return <BoardDetailView key={boardId} boardId={boardId} pageSize={pageSize} />;
}

/**
 * Bulletin listing of root discussions. NEW is relative to the newest post
 * loaded on this page (`activity.ts`); the board response has no server time.
 */
function PostListing({ posts }: { readonly posts: readonly Post[] }) {
  const reference = newestTimestamp(posts.map((post) => post.createdAt));
  return (
    <ol className="flex flex-col gap-2" aria-label="Recent discussions">
      {posts.map((post, index) => (
        <li key={post.postId} className={`${CARD_CLASS} flex min-w-0 gap-3 p-3`} data-testid="board-post">
          <span aria-hidden="true" className="shrink-0 pt-3 text-text-muted">
            {String(index + 1).padStart(3, "0")}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-3">
              <Link
                to={`/threads/${encodeURIComponent(post.postId)}`}
                className={`${LINK_CLASS} min-w-0 break-words text-primary`}
              >
                {post.title}
              </Link>
              {isNewActivity(post.createdAt, reference) && <NewTag />}
            </div>
            <p className="break-words text-text-muted">
              by <span className="text-warning">{post.handle}</span> at <Timestamp value={post.createdAt} />
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

function BoardDetailView({ boardId, pageSize }: { readonly boardId: BoardId; readonly pageSize?: number }) {
  const { client } = useFeatures();
  const load = useCallback(
    async (signal: AbortSignal): Promise<BoardDetailData> => {
      const [{ board }, { posts, page }] = await Promise.all([
        client.getBoard(boardId, { signal }),
        client.listBoardPosts(boardId, { limit: pageSize }, { signal }),
      ]);
      return { board, posts, page };
    },
    [client, boardId, pageSize],
  );
  const { state, retry, loadMore } = useLatestLoad(load);
  const composeTo = `/compose/${encodeURIComponent(boardId)}`;

  const onLoadMore = () =>
    loadMore(async (current, signal) => {
      if (current.page.nextCursor === null) return current;
      const next = await client.listBoardPosts(boardId, { cursor: current.page.nextCursor, limit: pageSize }, { signal });
      const seen = new Set(current.posts.map((post) => post.postId));
      return { ...current, posts: [...current.posts, ...next.posts.filter((p) => !seen.has(p.postId))], page: next.page };
    });

  return (
    <section aria-labelledby="board-title" aria-busy={state.status === "loading"} className="flex flex-col gap-4">
      <div>
        <BoardTag boardId={boardId} />
        <h1 id="board-title" className="text-2xl text-primary">
          {state.status === "ready" ? state.data.board.name : boardId}
        </h1>
        <AsciiRule char="=" className="mt-2" />
      </div>
      {state.status === "loading" && (
        <p role="status" className="text-text-muted">
          Loading board...
        </p>
      )}
      {state.status === "error" && <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading board" />}
      {state.status === "ready" && (
        <>
          <p className="break-words">{state.data.board.description}</p>
          <BoardStats board={state.data.board} />
          <div>
            <Link to={composeTo} className={`${BUTTON_CLASS} border-primary text-primary`}>
              Start a new discussion
            </Link>
          </div>
          <h2 className="text-lg text-text-bright">Recent discussions</h2>
          {state.data.posts.length === 0 ? (
            <div role="status" data-testid="board-empty">
              <p>No discussions have been posted on this board yet.</p>
              <Link to={composeTo} className={LINK_CLASS}>
                Be the first to post
              </Link>
            </div>
          ) : (
            <PostListing posts={state.data.posts} />
          )}
          {state.data.page.hasMore && state.more.status !== "error" && (
            <div>
              <button
                type="button"
                className={BUTTON_CLASS}
                disabled={state.more.status === "loading"}
                onClick={onLoadMore}
              >
                {state.more.status === "loading" ? "Loading more..." : "Load more discussions"}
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
