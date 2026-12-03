import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useFeatures } from "../../lib/state/feature";
import { useReducedMotion } from "./useReducedMotion";

/**
 * Connection screen at `/` (design 13.1, 13.4; Requirements 1.1-1.5, 1.8).
 *
 * The connection lines are decoration: Enter BBS works from the first render
 * and never waits for them. Under reduced motion every line appears at once.
 * Status starts unverified and only shows `BBS ONLINE` after a successful
 * status request.
 */

export const LOGO = String.raw`
 _   _ ___ ____ _   _ _____ _     ___ _   _ _____
| \ | |_ _/ ___| | | |_   _| |   |_ _| \ | | ____|
|  \| || | |  _| |_| | | | | |    | ||  \| |  _|
| |\  || | |_| |  _  | | | | |___ | || |\  | |___
|_| \_|___\____|_| |_| |_| |_____|___|_| \_|_____|
`.slice(1);

export const CONNECTION_LINES = [
  "NIGHTLINE BBS v1.0",
  "INITIALIZING CONNECTION...",
  "...",
  "CONNECTION ESTABLISHED",
  "WELCOME TO NIGHTLINE",
] as const;

/** Delay between connection lines when motion is allowed. Short by design. */
export const LINE_DELAY_MS = 180;
/** A status request that takes longer than this counts as unavailable. */
export const STATUS_TIMEOUT_MS = 8000;

export type ConnectionStatus = "checking" | "online" | "unavailable";

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  checking: "CHECKING STATUS",
  online: "BBS ONLINE",
  unavailable: "BBS UNAVAILABLE",
};

const CONTROL = "inline-flex min-h-11 min-w-11 items-center justify-center border px-4";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `HH:MM:SS` from the browser clock in the visitor's time zone. */
export function formatLocalTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function useLocalClock(now: () => Date): Date {
  const [time, setTime] = useState(now);
  useEffect(() => {
    const id = setInterval(() => setTime(now()), 1000);
    return () => clearInterval(id);
  }, [now]);
  return time;
}

function useConnectionLines(reducedMotion: boolean): number {
  const [shown, setShown] = useState(1);
  const done = reducedMotion || shown >= CONNECTION_LINES.length;
  useEffect(() => {
    if (done) return;
    const id = setTimeout(() => setShown((count) => count + 1), LINE_DELAY_MS);
    return () => clearTimeout(id);
  }, [done, shown]);
  return reducedMotion ? CONNECTION_LINES.length : shown;
}

function useBackendStatus(timeoutMs: number): { status: ConnectionStatus; retry: () => void } {
  const { client } = useFeatures();
  const [status, setStatus] = useState<ConnectionStatus>("checking");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    // A request that outlives the timeout is reported as unavailable.
    const timer = setTimeout(() => {
      controller.abort();
      if (!cancelled) setStatus("unavailable");
    }, timeoutMs);
    client
      .getSystemStatus({ signal: controller.signal })
      .then(
        () => {
          if (!cancelled && !controller.signal.aborted) setStatus("online");
        },
        () => {
          if (!cancelled) setStatus("unavailable");
        },
      )
      .finally(() => clearTimeout(timer));
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, timeoutMs, attempt]);

  const retry = useCallback(() => {
    setStatus("checking");
    setAttempt((n) => n + 1);
  }, []);
  return { status, retry };
}

export interface ConnectionScreenProps {
  /** Clock source; injectable for tests. */
  readonly now?: () => Date;
  readonly statusTimeoutMs?: number;
}

const defaultNow = () => new Date();

export function ConnectionScreen({ now = defaultNow, statusTimeoutMs = STATUS_TIMEOUT_MS }: ConnectionScreenProps) {
  const { config } = useFeatures();
  const navigate = useNavigate();
  const reducedMotion = useReducedMotion();
  const time = useLocalClock(now);
  const shownLines = useConnectionLines(reducedMotion);
  const { status, retry } = useBackendStatus(statusTimeoutMs);

  return (
    <section aria-labelledby="connection-title" className="flex flex-col gap-4">
      <pre aria-hidden="true" className="overflow-x-auto text-xs leading-tight text-primary sm:text-sm" data-testid="ascii-logo">
        {LOGO}
      </pre>
      <h1 id="connection-title" className="text-2xl font-bold text-primary">
        NIGHTLINE BBS
      </h1>

      <ol className="flex flex-col gap-1 text-text" aria-label="Connection log" data-testid="connection-lines">
        {CONNECTION_LINES.slice(0, shownLines).map((line, index) => (
          <li key={index} className={index === CONNECTION_LINES.length - 1 ? "text-secondary" : undefined}>
            {line}
          </li>
        ))}
      </ol>

      <p className="text-text-muted">
        Local time:{" "}
        <time dateTime={time.toISOString()} className="text-text-bright" data-testid="local-clock">
          {formatLocalTime(time)}
        </time>
      </p>

      <p role="status" aria-live="polite" data-testid="connection-status" data-status={status}>
        <span className={status === "online" ? "text-primary" : status === "unavailable" ? "text-error" : "text-secondary"}>
          {STATUS_TEXT[status]}
        </span>
        <span className="nl-cursor" aria-hidden="true">
          _
        </span>
      </p>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          className={`${CONTROL} border-primary text-primary`}
          onClick={() => void navigate("/enter")}
        >
          Enter BBS
        </button>
        {status === "unavailable" && (
          <button type="button" className={`${CONTROL} border-border`} onClick={retry}>
            Retry
          </button>
        )}
        {status === "unavailable" && config.localMode && (
          <button type="button" className={`${CONTROL} border-info text-info`} onClick={() => void navigate("/enter")}>
            Continue in Local Mode
          </button>
        )}
      </div>
    </section>
  );
}
