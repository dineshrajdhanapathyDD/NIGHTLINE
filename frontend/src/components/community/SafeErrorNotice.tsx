import type { ApiError } from "../../lib/api/errors";

export const BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 items-center justify-center border border-border px-4 disabled:opacity-60";
export const LINK_CLASS = "inline-flex min-h-11 items-center";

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
