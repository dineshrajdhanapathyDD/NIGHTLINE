import { useCallback } from "react";
import { Link } from "react-router";
import type { BoardsResponse } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { BoardCard } from "./BoardCard";
import { LINK_CLASS, SafeErrorNotice } from "./SafeErrorNotice";
import { useLatestLoad } from "./useLatestLoad";

/** Board collection at `/boards` (design 13.4; Requirements 4.2, 4.7, 5.17). */
export function BoardList() {
  const { client } = useFeatures();
  const load = useCallback((signal: AbortSignal) => client.listBoards({ signal }), [client]);
  const { state, retry } = useLatestLoad<BoardsResponse>(load);

  return (
    <section aria-labelledby="boards-title" aria-busy={state.status === "loading"} className="flex flex-col gap-4">
      <h1 id="boards-title" className="text-2xl text-primary">
        Boards
      </h1>
      {state.status === "loading" && (
        <p role="status" className="text-text-muted">
          Loading boards...
        </p>
      )}
      {state.status === "error" && <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading boards" />}
      {state.status === "ready" && (
        <>
          {state.data.unavailable.length > 0 && (
            <p role="status" className="border border-secondary px-3 py-2 text-secondary" data-testid="boards-unavailable">
              Some board metrics could not be verified and are shown as UNAVAILABLE.
            </p>
          )}
          {state.data.boards.length === 0 ? (
            <p role="status">No boards are available right now.</p>
          ) : (
            <ul className="grid gap-3 md:grid-cols-2" aria-label="Board list">
              {state.data.boards.map((board) => (
                <li key={board.boardId}>
                  <BoardCard board={board} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <Link to="/terminal" className={LINK_CLASS}>
        Back to terminal
      </Link>
    </section>
  );
}
