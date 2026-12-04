import { Link } from "react-router";
import type { Board } from "../../lib/api/schemas";
import { AsciiRule, BoardTag, NewTag } from "./retro";
import { CARD_CLASS, LINK_CLASS } from "./SafeErrorNotice";
import { Timestamp } from "./Timestamp";

/**
 * Verified board metadata (Requirements 4.2, 4.6, 4.7). A null metric is the
 * API saying it could not be verified, so it is shown as `UNAVAILABLE` and
 * never as 0.
 */

export const UNAVAILABLE = "UNAVAILABLE";

export function formatCount(value: number | null): string {
  return value === null ? UNAVAILABLE : String(value);
}

export function LatestActivity({ board }: { readonly board: Board }) {
  if (board.latestActivityAt !== null) return <Timestamp value={board.latestActivityAt} />;
  // A verified zero-topic board has no activity; any other null is unverified.
  if (board.threadCount === 0) return <span>No activity yet</span>;
  return <span className="text-warning">{UNAVAILABLE}</span>;
}

export function BoardStats({ board }: { readonly board: Board }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1" data-testid={`board-stats-${board.boardId}`}>
      <dt className="text-text-muted">Topics</dt>
      <dd className={board.threadCount === null ? "text-warning" : "text-text-bright"}>
        {formatCount(board.threadCount)}
      </dd>
      <dt className="text-text-muted">Messages</dt>
      <dd className={board.messageCount === null ? "text-warning" : "text-text-bright"}>
        {formatCount(board.messageCount)}
      </dd>
      <dt className="text-text-muted">Latest activity</dt>
      <dd>
        <LatestActivity board={board} />
      </dd>
    </dl>
  );
}

export interface BoardCardProps {
  readonly board: Board;
  /** Real recent activity per the rule in `activity.ts`; shows the NEW tag. */
  readonly isNew?: boolean;
}

export function BoardCard({ board, isNew = false }: BoardCardProps) {
  const headingId = `board-card-${board.boardId}`;
  return (
    <article aria-labelledby={headingId} className={`${CARD_CLASS} flex h-full min-w-0 flex-col gap-2 p-3`}>
      {/* Fixed line height so cards with and without the NEW tag line up. */}
      <p className="flex min-h-7 flex-wrap items-center gap-2">
        <BoardTag boardId={board.boardId} />
        {isNew && <NewTag />}
      </p>
      <h2 id={headingId} className="text-lg">
        <Link to={`/boards/${encodeURIComponent(board.boardId)}`} className={`${LINK_CLASS} text-primary`}>
          {board.name}
        </Link>
      </h2>
      <AsciiRule />
      <p className="break-words">{board.description}</p>
      <BoardStats board={board} />
    </article>
  );
}
