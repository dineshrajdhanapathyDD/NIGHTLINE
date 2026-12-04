import type { ApiError } from "../../lib/api/errors";

/**
 * Shared control classes. `nl-btn`, `nl-link`, `nl-field`, and `nl-card`
 * (styles/interactions.css) add hover/focus illumination; every transition is
 * at most 200 ms and transforms are off under reduced motion.
 */
export const BUTTON_CLASS =
  "nl-btn inline-flex min-h-11 min-w-11 items-center justify-center border border-border px-4 disabled:opacity-60";
export const LINK_CLASS = "nl-link inline-flex min-h-11 items-center";
/** Text inputs and textareas: phosphor glow on focus on top of the 3px amber ring. */
export const FIELD_CLASS = "nl-field min-h-11 min-w-0 border border-border bg-surface px-2 text-text-bright";
/** Panels that lift slightly on hover or when they contain focus. */
export const CARD_CLASS = "nl-card border border-border bg-surface/60";

export interface SafeErrorNoticeProps {
  readonly error: ApiError;
  readonly onRetry?: () => void;
  readonly retryLabel?: string;
}

/** Safe_Error message, request ID when present, and an optional retry control. */
export function SafeErrorNotice({ error, onRetry, retryLabel = "Retry" }: SafeErrorNoticeProps) {
  return (
    <div role="alert" className="flex flex-col gap-2 border border-error px-3 py-2" data-testid="safe-error">
      <p className="text-error">{error.message}</p>
      {error.requestId !== null && (
        <p className="text-text-muted">
          Request ID: <span className="break-all text-text-bright">{error.requestId}</span>
        </p>
      )}
      {onRetry !== undefined && (
        <div>
          <button type="button" className={BUTTON_CLASS} onClick={onRetry}>
            {retryLabel}
          </button>
        </div>
      )}
    </div>
  );
}
