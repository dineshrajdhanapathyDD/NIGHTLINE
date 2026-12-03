import { useCallback } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import type { ApiError } from "../../lib/api/errors";
import type { Post, ThreadResponse } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { ReportPostControl } from "../moderation/ReportPostControl";
import { BUTTON_CLASS, LINK_CLASS, SafeErrorNotice } from "./SafeErrorNotice";
import { Timestamp } from "./Timestamp";
import { useLatestLoad } from "./useLatestLoad";

/**
 * Thread view at `/threads/:threadId` (Requirements 5.2, 5.7, 5.16, 5.17): the
 * root post, then replies oldest first, "Load more" for replies via cursor,
 * and a reply link. A reply ID in the URL yields `ROOT_POST_REQUIRED`; the
 * view redirects to the root `threadId` named in the Safe_Error guidance.
 */

const PUBLIC_ID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

/** The root `threadId` named in a `ROOT_POST_REQUIRED` Safe_Error, if any. */
export function rootThreadIdFrom(error: ApiError, requestedId: string): string | null {
  if (error.code !== "ROOT_POST_REQUIRED") return null;
  for (const text of [...Object.values(error.fields ?? {}), error.message]) {
    const match = PUBLIC_ID.exec(text);
    if (match !== null && match[0].toLowerCase() !== requestedId.toLowerCase()) return match[0].toLowerCase();
  }
  return null;
}

interface RedirectState {
  readonly fromReplyId?: string;
}

function PostBody({ post, reportable }: { readonly post: Post; readonly reportable: boolean }) {
  return (
    <>
      <p className="text-text-muted">
        <span className="text-secondary">{post.handle}</span> at <Timestamp value={post.createdAt} />
      </p>
      <p className="whitespace-pre-wrap break-words">{post.content}</p>
      {/* P1: rendered only when Moderation_Enabled is on; absent otherwise. */}
      {reportable && <ReportPostControl post={post} />}
    </>
  );
}

export interface MessageThreadProps {
  /** Replies per page. Omit to use the API default (50). */
  readonly pageSize?: number;
}

export function MessageThread({ pageSize }: MessageThreadProps) {
  const { threadId = "" } = useParams();
  return <MessageThreadView key={threadId} threadId={threadId} pageSize={pageSize} />;
}

function MessageThreadView({ threadId, pageSize }: { readonly threadId: string; readonly pageSize?: number }) {
  const { client, config } = useFeatures();
  const reportable = config.moderationEnabled;
  const location = useLocation();
  const redirect = (location.state ?? {}) as RedirectState;
  const load = useCallback(
    (signal: AbortSignal) => client.getThread(threadId, { limit: pageSize }, { signal }),
    [client, threadId, pageSize],
  );
  const { state, retry, loadMore } = useLatestLoad<ThreadResponse>(load);

  if (state.status === "error") {
    const rootId = rootThreadIdFrom(state.error, threadId);
    if (rootId !== null) {
      return <Navigate to={`/threads/${encodeURIComponent(rootId)}`} replace state={{ fromReplyId: threadId }} />;
    }
  }

  const onLoadMore = () =>
    loadMore(async (current, signal) => {
      if (current.page.nextCursor === null) return current;
      const next = await client.getThread(threadId, { cursor: current.page.nextCursor, limit: pageSize }, { signal });
      const seen = new Set(current.replies.map((reply) => reply.postId));
      return { ...current, replies: [...current.replies, ...next.replies.filter((r) => !seen.has(r.postId))], page: next.page };
    });

  const replyTo = `/threads/${encodeURIComponent(threadId)}/reply`;

  return (
    <section aria-labelledby="thread-title" aria-busy={state.status === "loading"} className="flex flex-col gap-4">
      <h1 id="thread-title" className="text-2xl break-words text-primary">
        {state.status === "ready" ? state.data.post.title : "Thread"}
      </h1>
      {redirect.fromReplyId !== undefined && (
        <p role="status" className="text-info" data-testid="root-redirect-notice">
          That link pointed to a reply. Showing its root discussion instead.
        </p>
      )}
      {state.status === "loading" && (
        <p role="status" className="text-text-muted">
          Loading thread...
        </p>
      )}
      {state.status === "error" && <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading thread" />}
      {state.status === "ready" && (
        <>
          <article aria-label="Root post" className="border border-primary p-3" data-testid="thread-root">
            <PostBody post={state.data.post} reportable={reportable} />
          </article>
          <div>
            <Link to={replyTo} className={`${BUTTON_CLASS} border-primary text-primary`}>
              Reply to this thread
            </Link>
          </div>
          <h2 className="text-lg text-text-bright">Replies</h2>
          {state.data.replies.length === 0 ? (
            <p role="status" data-testid="thread-empty">
              No replies yet.
            </p>
          ) : (
            <ol className="flex flex-col gap-2" aria-label="Replies">
              {state.data.replies.map((reply) => (
                <li key={reply.postId} className="border border-border p-3" data-testid="thread-reply">
                  <PostBody post={reply} reportable={reportable} />
                </li>
              ))}
            </ol>
          )}
          {state.data.page.hasMore && state.more.status !== "error" && (
            <div>
              <button
                type="button"
                className={BUTTON_CLASS}
                disabled={state.more.status === "loading"}
                onClick={onLoadMore}
              >
                {state.more.status === "loading" ? "Loading more..." : "Load more replies"}
              </button>
            </div>
          )}
          {state.more.status === "error" && (
            <SafeErrorNotice error={state.more.error} onRetry={onLoadMore} retryLabel="Retry loading more" />
          )}
          <Link to={`/boards/${encodeURIComponent(state.data.post.boardId)}`} className={LINK_CLASS}>
            Back to board
          </Link>
        </>
      )}
      {state.status !== "ready" && (
        <Link to="/boards" className={LINK_CLASS}>
          Back to boards
        </Link>
      )}
    </section>
  );
}
