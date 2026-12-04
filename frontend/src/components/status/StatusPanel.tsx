import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { createLatestRequest } from "../../lib/api/client";
import { isApiError, type ApiError } from "../../lib/api/errors";
import type { SystemStatus } from "../../lib/api/schemas";
import { useFeatures } from "../../lib/state/feature";
import { BUTTON_CLASS, LINK_CLASS, SafeErrorNotice } from "../community/SafeErrorNotice";
import { Timestamp } from "../community/Timestamp";
import { toApiError } from "../community/useLatestLoad";

/**
 * Verified status screen at `/status` (design 13.4; Requirements 13.1, 13.3,
 * 13.4, 13.5, 18.7). Every value comes from the latest successful status
 * response. A null or listed-unavailable metric shows `UNAVAILABLE`, never 0
 * or a healthy label. `BACKEND ONLINE` appears only while the latest request
 * succeeded and the server reported `online`. A failed refresh keeps the last
 * good data on screen, labeled with its observation time and the failure.
 */

export const UNAVAILABLE = "UNAVAILABLE";
export const LOCAL_LABEL = "LOCAL MODE - SAMPLE DATA";

export type AiLabel = "LIVE" | "FALLBACK" | typeof UNAVAILABLE;

export function aiLabel(status: SystemStatus): AiLabel {
  if (status.unavailable.includes("ai")) return UNAVAILABLE;
  if (status.ai.status === "live") return "LIVE";
  if (status.ai.status === "fallback") return "FALLBACK";
  return UNAVAILABLE;
}

/** Backend connectivity for the latest response. `lastRequestOk` is false after a failed refresh. */
export function backendLabel(status: SystemStatus, lastRequestOk: boolean, localMode: boolean): string {
  if (localMode) return LOCAL_LABEL;
  return lastRequestOk && status.backend.status === "online" ? "BACKEND ONLINE" : UNAVAILABLE;
}

export function countText(status: SystemStatus, key: keyof SystemStatus["counts"]): string {
  const value = status.counts[key];
  return value === null || status.unavailable.includes(`counts.${key}`) ? UNAVAILABLE : String(value);
}

interface ViewState {
  /** The request attempt that produced this state; pending while it lags `attempt`. */
  readonly attempt: number;
  /** Last good response; kept when a later refresh fails. */
  readonly data: SystemStatus | null;
  /** Error from the most recent request, cleared by the next success. */
  readonly error: ApiError | null;
}

export function StatusPanel() {
  const { client, config } = useFeatures();
  const [request] = useState(createLatestRequest);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ViewState>({ attempt: -1, data: null, error: null });

  useEffect(() => {
    request.run((signal) => client.getSystemStatus({ signal })).then(
      (result) => {
        if (result.status === "current") setState({ attempt, data: result.value, error: null });
      },
      (caught: unknown) => {
        if (isApiError(caught) && caught.code === "ABORTED") return;
        setState((prev) => ({ attempt, data: prev.data, error: toApiError(caught) }));
      },
    );
    return () => request.cancel();
  }, [client, request, attempt]);

  const load = useCallback(() => setAttempt((value) => value + 1), []);
  const { data, error } = state;
  const pending = state.attempt !== attempt;
  const localMode = config.localMode;

  return (
    <section aria-labelledby="status-title" aria-busy={pending} className="flex flex-col gap-4">
      <h1 id="status-title" className="text-2xl text-primary">
        System Status
      </h1>
      {localMode && (
        <p className="border border-info px-3 py-2 text-info" data-testid="status-local">
          {LOCAL_LABEL}
        </p>
      )}
      {pending && (
        <p role="status" className="text-text-muted">
          {data === null ? "Loading status..." : "Refreshing status..."}
        </p>
      )}
      {data === null && error !== null && !pending && (
        <SafeErrorNotice error={error} onRetry={load} retryLabel="Retry loading status" />
      )}
      {data !== null && error !== null && !pending && (
        <div className="flex flex-col gap-2" data-testid="status-stale">
          <p role="alert" className="border border-warning px-3 py-2 text-warning">
            Refresh failed. Showing data observed at <Timestamp value={data.observedAt} />.
          </p>
          <SafeErrorNotice error={error} />
        </div>
      )}
      {data !== null && <StatusDetails status={data} lastRequestOk={error === null} localMode={localMode} />}
      <div className="flex flex-wrap gap-3">
        {(data !== null || error === null) && (
          <button type="button" className={`${BUTTON_CLASS} border-primary text-primary`} onClick={load} disabled={pending}>
            Refresh status
          </button>
        )}
        <Link to="/terminal" className={LINK_CLASS}>
          Back to terminal
        </Link>
      </div>
    </section>
  );
}

interface StatusDetailsProps {
  readonly status: SystemStatus;
  readonly lastRequestOk: boolean;
  readonly localMode: boolean;
}

/**
 * Per-row health indicator, derived only from the shown value:
 * - `ok`: a verified value from the latest successful response.
 * - `info`: neutral facts that are neither healthy nor faulty (guest session, Local_Mode sample data).
 * - `warn`: unverified (`UNAVAILABLE`) metrics, AI in fallback, or a degraded backend.
 * - `fail`: the backend is not online, or the latest request failed.
 */
export type Indicator = "ok" | "info" | "warn" | "fail";

export const INDICATORS: Record<Indicator, { readonly tag: string; readonly word: string; readonly className: string }> = {
  ok: { tag: "[ OK ]", word: "OK", className: "text-primary" },
  info: { tag: "[INFO]", word: "Info", className: "text-info" },
  warn: { tag: "[WARN]", word: "Warning", className: "text-warning" },
  fail: { tag: "[FAIL]", word: "Failed", className: "text-error" },
};

/** `ok` for a verified value, `warn` for `UNAVAILABLE`. */
export function valueIndicator(text: string): Indicator {
  return text === UNAVAILABLE ? "warn" : "ok";
}

export function aiIndicator(label: AiLabel): Indicator {
  return label === "LIVE" ? "ok" : "warn";
}

/**
 * Adjusts a value's indicator for context: after a failed refresh the shown
 * values are stale (`ok` becomes `warn`); in Local_Mode they are sample data
 * from the browser, not a live node (`ok` becomes `info`).
 */
export function rowIndicator(indicator: Indicator, lastRequestOk: boolean, localMode: boolean): Indicator {
  if (indicator !== "ok") return indicator;
  if (!lastRequestOk) return "warn";
  return localMode ? "info" : "ok";
}

export function backendIndicator(status: SystemStatus, lastRequestOk: boolean, localMode: boolean): Indicator {
  if (!lastRequestOk) return "fail";
  if (localMode) return "info";
  if (status.backend.status === "online") return "ok";
  return status.backend.status === "degraded" ? "warn" : "fail";
}

function Row({
  label,
  indicator,
  children,
  testId,
}: {
  label: string;
  indicator: Indicator;
  children: ReactNode;
  testId: string;
}) {
  const style = INDICATORS[indicator];
  return (
    <div className="flex flex-wrap items-baseline gap-x-3" data-indicator={indicator} data-testid={`${testId}-row`}>
      <dt className="flex gap-x-3">
        <span aria-hidden="true" className={`whitespace-pre font-bold ${style.className}`}>
          {style.tag}
        </span>
        <span className="sr-only">{style.word}: </span>
        <span className="text-text-muted">{label}</span>
      </dt>
      <dd className="min-w-0 break-words text-text-bright" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

function StatusDetails({ status, lastRequestOk, localMode }: StatusDetailsProps) {
  const boards = countText(status, "boards");
  const threads = countText(status, "threads");
  const messages = countText(status, "messages");
  const ai = aiLabel(status);
  const version = status.version ?? UNAVAILABLE;
  const fresh = (indicator: Indicator) => rowIndicator(indicator, lastRequestOk, localMode);
  return (
    <>
      <dl className="flex flex-col gap-1 border border-border bg-surface px-3 py-2" aria-label="System status values">
        <Row label="BBS" indicator={fresh("ok")} testId="status-bbs">
          {status.bbsName}
        </Row>
        <Row label="Session" indicator={status.sessionHandle === null ? "info" : fresh("ok")} testId="status-session">
          {status.sessionHandle ?? "Guest"}
        </Row>
        <Row label="Boards" indicator={fresh(valueIndicator(boards))} testId="status-boards">
          {boards}
        </Row>
        <Row label="Threads" indicator={fresh(valueIndicator(threads))} testId="status-threads">
          {threads}
        </Row>
        <Row label="Messages" indicator={fresh(valueIndicator(messages))} testId="status-messages">
          {messages}
        </Row>
        <Row label="AI" indicator={fresh(aiIndicator(ai))} testId="status-ai">
          {ai}
        </Row>
        <Row label="Backend" indicator={backendIndicator(status, lastRequestOk, localMode)} testId="status-backend">
          {backendLabel(status, lastRequestOk, localMode)}
        </Row>
        <Row label="Server time" indicator={fresh("ok")} testId="status-server-time">
          <Timestamp value={status.serverTime} />
        </Row>
        <Row label="Observed at" indicator={fresh("ok")} testId="status-observed">
          <Timestamp value={status.observedAt} />
        </Row>
        <Row label="Version" indicator={fresh(valueIndicator(version))} testId="status-version">
          {version}
        </Row>
      </dl>
      <div className="flex flex-col gap-1">
        <h2 className="text-text-bright">Unverified metrics</h2>
        {status.unavailable.length === 0 ? (
          <p data-testid="status-unavailable-none">None reported.</p>
        ) : (
          <ul aria-label="Unverified metrics" className="flex flex-col" data-testid="status-unavailable">
            {status.unavailable.map((name) => (
              <li key={name} className="break-all">
                {name}: {UNAVAILABLE}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
