/**
 * "NEW" activity rule for board and thread listings.
 *
 * Board, board-post, and thread responses carry no server time or
 * `observedAt`, and the browser clock is not part of the response, so the
 * reference time is the newest timestamp in the same response (the newest
 * board activity, or the newest post on the page). An item is NEW when its own
 * timestamp is at most 24 hours older than that reference. Items without a
 * valid timestamp are never NEW. Consequence: when a listing has any
 * timestamp, its newest item is always NEW, so the label means "among the
 * latest activity on this page", not "posted in the last 24 hours".
 */

export const NEW_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Screen-reader text for the NEW tag; states the rule instead of implying wall-clock recency. */
export const NEW_LABEL = "New: within 24 hours of the latest activity on this page.";

function parse(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** Newest valid timestamp (ms since epoch) among the values, or null when none parse. */
export function newestTimestamp(values: Iterable<string | null | undefined>): number | null {
  let newest: number | null = null;
  for (const value of values) {
    const time = parse(value);
    if (time !== null && (newest === null || time > newest)) newest = time;
  }
  return newest;
}

/** True when `value` is valid and no more than `windowMs` older than `reference`. */
export function isNewActivity(
  value: string | null | undefined,
  reference: number | null,
  windowMs: number = NEW_WINDOW_MS,
): boolean {
  const time = parse(value);
  if (time === null || reference === null) return false;
  return time <= reference && reference - time <= windowMs;
}
