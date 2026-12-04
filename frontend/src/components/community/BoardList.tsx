import { useCallback } from "react";
import { Link } from "react-router";
import type { Board, BoardsResponse } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { isNewActivity, newestTimestamp } from "./activity";
import { BoardCard } from "./BoardCard";
import { AsciiRule } from "./retro";
import { LINK_CLASS, SafeErrorNotice } from "./SafeErrorNotice";
import { useLatestLoad } from "./useLatestLoad";

/** Cards for one verified response; NEW is relative to the newest board activity in it (`activity.ts`). */
function BoardGrid({ boards }: { readonly boards: readonly Board[] }) {
  const reference = newestTimestamp(boards.map((board) => board.latestActivityAt));
  return (
    <ul className="grid gap-3 md:grid-cols-2" aria-label="Board list">
      {boards.map((board) => (
        <li key={board.boardId} className="min-w-0">
          <BoardCard board={board} isNew={isNewActivity(board.latestActivityAt, reference)} />
        </li>
      ))}
    </ul>
  );
}

/** Board collection at `/boards` (design 13.4; Requirements 4.2, 4.7, 5.17). */
export function BoardList() {
  const { client } = useFeatures();
  const load = useCallback((signal: AbortSignal) => client.listBoards({ signal }), [client]);
  const { state, retry } = useLatestLoad<BoardsResponse>(load);

  return (
    <section aria-labelledby="boards-title" aria-busy={state.status === "loading"} className="flex flex-col gap-4">
      <div>
        <h1 id="boards-title" className="text-2xl text-primary">
          Boards
        </h1>
        <p className="text-text-muted">Fixed message areas chosen by people. Threads read in posting order.</p>
        <AsciiRule char="=" className="mt-2" />
      </div>
      {state.status === "loading" && (
        <p role="status" className="text-text-muted">
          Loading boards...
        </p>
      )}
      {state.status === "error" && <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading boards" />}
      {state.status === "ready" && (
        <>
          {state.data.unavailable.length > 0 && (
            <p role="status" className="border border-warning px-3 py-2 text-warning" data-testid="boards-unavailable">
              Some board metrics could not be verified and are shown as UNAVAILABLE.
            </p>
          )}
          {state.data.boards.length === 0 ? (
            <p role="status">No boards are available right now.</p>
          ) : (
            <BoardGrid boards={state.data.boards} />
          )}
        </>
      )}
      <Link to="/terminal" className={LINK_CLASS}>
        Back to terminal
      </Link>
    </section>
  );
}
