import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useFeatures } from "../../lib/state/feature";
import { BUTTON_CLASS } from "../community/SafeErrorNotice";
import { BootSequence, type BootLine } from "../fx/BootSequence";
import { ProgressBar } from "../fx/ProgressBar";

/**
 * Connection screen at `/` (design 13.1, 13.4; Requirements 1.1-1.5, 1.8).
 *
 * The modem log is decoration (`BootSequence`: skippable, done within 1.5 s,
 * all lines at once under reduced motion). Its lines describe dialing steps
 * only and never claim the node is reachable. Enter BBS works from the first
 * render and never waits for the log or the status check. Status starts as
 * `CHECKING STATUS` with an ASCII progress indicator and only shows
 * `BBS ONLINE` after a successful status request.
 */

export const LOGO = String.raw`
 _   _ ___ ____ _   _ _____ _     ___ _   _ _____
| \ | |_ _/ ___| | | |_   _| |   |_ _| \ | | ____|
|  \| || | |  _| |_| | | | | |    | ||  \| |  _|
| |\  || | |_| |  _  | | | | |___ | || |\  | |___
|_| \_|___\____|_| |_| |_| |_____|___|_| \_|_____|
`.slice(1);

/** Narrow-screen logo (23 columns), shown below the `sm` breakpoint. */
export const LOGO_COMPACT = String.raw`
+=====================+
|  N I G H T L I N E  |
+=====================+
`.slice(1);

/** Modem-handshake flavour. Dialing steps only; reachability comes from the status check. */
export const CONNECTION_LINES: readonly BootLine[] = [
  { text: "NIGHTLINE BBS v1.0", tone: "ok" },
  { text: "ATZ", tone: "muted" },
  { text: "OK", tone: "ok" },
  { text: "ATDT NIGHTLINE", tone: "muted" },
  { text: "DIALING... NEGOTIATING HANDSHAKE..." },
  { text: "REQUESTING NODE STATUS...", tone: "warn" },
];

/** Time until the last modem line shows when motion is allowed (BootSequence caps it at 1.5 s). */
export const BOOT_TOTAL_MS = 1200;
/** A status request that takes longer than this counts as unavailable. */
export const STATUS_TIMEOUT_MS = 8000;

export type ConnectionStatus = "checking" | "online" | "unavailable";

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  checking: "CHECKING STATUS",
  online: "BBS ONLINE",
  unavailable: "BBS UNAVAILABLE",
};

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
  const time = useLocalClock(now);
  const { status, retry } = useBackendStatus(statusTimeoutMs);

  return (
    <section aria-labelledby="connection-title" className="flex min-w-0 flex-col gap-4">
      <div aria-hidden="true" className="text-primary" data-testid="ascii-logo">
        <pre className="text-sm leading-tight sm:hidden">{LOGO_COMPACT}</pre>
        <pre className="hidden overflow-x-auto text-sm leading-tight sm:block">{LOGO}</pre>
      </div>
      <h1 id="connection-title" className="text-2xl font-bold text-primary">
        NIGHTLINE BBS
      </h1>

      <BootSequence
        lines={CONNECTION_LINES}
        label="Connection log"
        totalMs={BOOT_TOTAL_MS}
        skipLabel="Skip connection log"
        testId="connection-lines"
        className="break-words"
      />

      <p className="text-text-muted">
        Local time:{" "}
        <time dateTime={time.toISOString()} className="text-text-bright" data-testid="local-clock">
          {formatLocalTime(time)}
        </time>
      </p>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p role="status" aria-live="polite" data-testid="connection-status" data-status={status}>
          <span className={status === "online" ? "text-primary" : status === "unavailable" ? "text-error" : "text-warning"}>
            {STATUS_TEXT[status]}
          </span>
          <span className="nl-cursor" aria-hidden="true">
            _
          </span>
        </p>
        {status === "checking" && <ProgressBar label="Checking BBS status" width={16} testId="connection-progress" />}
      </div>

      <div className="flex flex-wrap gap-3">
        <button type="button" className={`${BUTTON_CLASS} border-primary text-primary`} onClick={() => void navigate("/enter")}>
          Enter BBS
        </button>
        {status === "unavailable" && (
          <button type="button" className={BUTTON_CLASS} onClick={retry}>
            Retry
          </button>
        )}
        {status === "unavailable" && config.localMode && (
          <button type="button" className={`${BUTTON_CLASS} border-info text-info`} onClick={() => void navigate("/enter")}>
            Continue in Local Mode
          </button>
        )}
      </div>
    </section>
  );
}
