import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BUTTON_CLASS } from "../community/SafeErrorNotice";
import { MAX_SEQUENCE_MS, usePrefersReducedMotion } from "./motion";

export type BootTone = "default" | "ok" | "warn" | "muted";

export interface BootLine {
  readonly text: string;
  readonly tone?: BootTone;
}

export interface BootSequenceProps {
  /** Lines to reveal. Read on mount; change the component `key` to restart. */
  readonly lines: readonly (string | BootLine)[];
  /** Accessible name of the line list. */
  readonly label: string;
  /** Time until the last line shows. Default 1200 ms, never more than 1500 ms. */
  readonly totalMs?: number;
  readonly skipLabel?: string;
  /** Called once when every line is shown (at once under reduced motion or on skip). */
  readonly onComplete?: () => void;
  readonly className?: string;
  readonly testId?: string;
}

const TONE_CLASS: Record<BootTone, string> = {
  default: "text-text",
  ok: "text-primary",
  warn: "text-warning",
  muted: "text-text-muted",
};

/** Delay between lines so the last one appears within the clamped total. */
export function bootLineDelay(lineCount: number, totalMs: number): number {
  const total = Math.min(Math.max(0, totalMs), MAX_SEQUENCE_MS);
  return lineCount <= 1 ? 0 : total / (lineCount - 1);
}

/**
 * Quick boot log: the first line shows at once, the rest follow within
 * `totalMs` (at most 1.5 s). A Skip control shows everything immediately.
 * Decoration only: nothing waits for it, and reduced motion shows every line
 * on the first render. If focus was on Skip when it disappears, focus moves to
 * the log container instead of the page body.
 */
export function BootSequence({
  lines,
  label,
  totalMs = 1200,
  skipLabel = "Skip boot sequence",
  onComplete,
  className,
  testId = "boot-sequence",
}: BootSequenceProps) {
  const reduced = usePrefersReducedMotion();
  const [items] = useState(() => lines.map((line) => (typeof line === "string" ? { text: line } : line)));
  const [shown, setShown] = useState(() => Math.min(1, items.length));
  const done = reduced || shown >= items.length;
  const delay = bootLineDelay(items.length, totalMs);

  const containerRef = useRef<HTMLDivElement>(null);
  const skipRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  useEffect(() => {
    if (done) return;
    const timer = setTimeout(() => {
      if (shown + 1 >= items.length && document.activeElement === skipRef.current) restoreFocus.current = true;
      setShown((count) => count + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [done, shown, delay, items.length]);

  useLayoutEffect(() => {
    if (done && restoreFocus.current) {
      restoreFocus.current = false;
      containerRef.current?.focus();
    }
  }, [done]);

  const onCompleteRef = useRef(onComplete);
  useEffect(() => {
    onCompleteRef.current = onComplete;
  });
  const completed = useRef(false);
  useEffect(() => {
    if (!done || completed.current) return;
    completed.current = true;
    onCompleteRef.current?.();
  }, [done]);

  function skip() {
    // Focus the container first so focus is never left on a removed control.
    containerRef.current?.focus();
    setShown(items.length);
  }

  const visible = done ? items : items.slice(0, shown);

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className={["flex flex-col gap-2 focus:outline-none", className].filter(Boolean).join(" ")}
      aria-busy={!done}
      data-testid={testId}
      data-state={done ? "done" : "running"}
    >
      <ol aria-label={label} className="flex flex-col gap-1">
        {visible.map((line, index) => (
          <li key={index} className={TONE_CLASS[line.tone ?? "default"]}>
            {line.text}
          </li>
        ))}
      </ol>
      {!done && (
        <div>
          <button ref={skipRef} type="button" className={BUTTON_CLASS} onClick={skip}>
            {skipLabel}
          </button>
        </div>
      )}
    </div>
  );
}
