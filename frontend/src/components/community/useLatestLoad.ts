/**
 * Load-state hook for community reads. The initial load and every "Load more"
 * run through `createLatestRequest`, so a response that arrives after the
 * route changed, a retry started, or the component unmounted is ignored.
 *
 * State is tagged with the `load` function and attempt that produced it.
 * When either changes, the stale data is not shown: the hook reports
 * `loading` until the new response arrives.
 */

import { useCallback, useEffect, useState } from "react";
import { createLatestRequest } from "../../lib/api/client";
import { ApiError, isApiError } from "../../lib/api/errors";

export type MoreState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError };

export type LoadState<T> =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "ready"; readonly data: T; readonly more: MoreState };

export type Loader<T> = (signal: AbortSignal) => Promise<T>;

export interface LatestLoad<T> {
  readonly state: LoadState<T>;
  /** Re-runs the initial load. */
  retry(): void;
  /** Runs `task` against the current data and replaces it with the result. */
  loadMore(task: (current: T, signal: AbortSignal) => Promise<T>): void;
}

interface Internal<T> {
  readonly load: Loader<T> | null;
  readonly attempt: number;
  readonly state: LoadState<T>;
}

const IDLE: MoreState = { status: "idle" };

export function toApiError(error: unknown): ApiError {
  if (isApiError(error)) return error;
  return new ApiError({
    kind: "invalid_response",
    status: 0,
    code: "UNKNOWN_ERROR",
    message: "Something went wrong while loading. Try again.",
  });
}

function isAbort(error: unknown): boolean {
  return isApiError(error) && error.code === "ABORTED";
}

export function useLatestLoad<T>(load: Loader<T>): LatestLoad<T> {
  const [attempt, setAttempt] = useState(0);
  const [initial] = useState(createLatestRequest);
  const [more] = useState(createLatestRequest);
  const [internal, setInternal] = useState<Internal<T>>({ load: null, attempt: -1, state: { status: "loading" } });

  useEffect(() => {
    const settle = (state: LoadState<T>) => setInternal({ load, attempt, state });
    initial.run(load).then(
      (result) => {
        if (result.status === "current") settle({ status: "ready", data: result.value, more: IDLE });
      },
      (error: unknown) => {
        if (!isAbort(error)) settle({ status: "error", error: toApiError(error) });
      },
    );
    return () => {
      initial.cancel();
      more.cancel();
    };
  }, [load, attempt, initial, more]);

  const isCurrent = internal.load === load && internal.attempt === attempt;
  const state: LoadState<T> = isCurrent ? internal.state : { status: "loading" };

  const retry = useCallback(() => {
    more.cancel();
    setAttempt((value) => value + 1);
  }, [more]);

  const loadMore = useCallback(
    (task: (current: T, signal: AbortSignal) => Promise<T>) => {
      if (!isCurrent || internal.state.status !== "ready") return;
      const current = internal.state.data;
      const update = (next: (state: LoadState<T> & { status: "ready" }) => LoadState<T>) =>
        setInternal((prev) =>
          prev.load === load && prev.attempt === attempt && prev.state.status === "ready"
            ? { ...prev, state: next(prev.state) }
            : prev,
        );
      update((s) => ({ ...s, more: { status: "loading" } }));
      more.run((signal) => task(current, signal)).then(
        (result) => {
          if (result.status === "current") update(() => ({ status: "ready", data: result.value, more: IDLE }));
        },
        (error: unknown) => {
          if (!isAbort(error)) update((s) => ({ ...s, more: { status: "error", error: toApiError(error) } }));
        },
      );
    },
    [isCurrent, internal.state, load, attempt, more],
  );

  return { state, retry, loadMore };
}
