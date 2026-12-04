import type { BoardId } from "../../lib/api/schemas";
import { NEW_LABEL } from "./activity";

/**
 * Small bulletin-listing pieces shared by the board, thread, and search views.
 * All decoration is text in palette colours; nothing here carries data that is
 * not already in the response.
 */

/** Board ID tag such as `[TECH_TALK]`. The ID is readable text, not decoration. */
export function BoardTag({ boardId, className }: { readonly boardId: BoardId; readonly className?: string }) {
  return (
    <span className={["break-all text-info", className].filter(Boolean).join(" ")} data-testid="board-tag">
      [{boardId}]
    </span>
  );
}

/**
 * NEW indicator for real recent activity (rule in `activity.ts`). The glyphs
 * are hidden from assistive tech, which hears the rule instead.
 */
export function NewTag() {
  return (
    <span
      className="pulse-new inline-flex items-center border border-primary px-1 text-xs font-bold text-primary"
      data-testid="new-tag"
    >
      <span aria-hidden="true">NEW</span>
      <span className="sr-only">{NEW_LABEL}</span>
    </span>
  );
}

/** Decorative ASCII separator. Clipped to its container, so it never causes horizontal scroll. */
export function AsciiRule({ char = "-", className }: { readonly char?: string; readonly className?: string }) {
  return (
    <p
      aria-hidden="true"
      className={["max-w-full overflow-hidden whitespace-nowrap leading-none text-text-muted select-none", className]
        .filter(Boolean)
        .join(" ")}
    >
      {char.repeat(160)}
    </p>
  );
}
