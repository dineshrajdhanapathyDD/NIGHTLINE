import { useEffect, useRef, useState } from "react";
import { BlinkingCursor } from "./BlinkingCursor";
import "./fx.css";
import { usePrefersReducedMotion } from "./motion";

export interface TypingTextProps {
  /** Full message. Assistive tech always gets all of it at once. */
  readonly text: string;
  /** Element to render. Default `span`. */
  readonly as?: "span" | "p" | "div" | "h1" | "h2" | "h3";
  /** Delay between visual steps. Default 22 ms. */
  readonly charDelayMs?: number;
  /** Upper bound for the whole reveal; long text reveals several characters per step. Default 1200 ms. */
  readonly maxDurationMs?: number;
  /** Wait before the first character. Default 0. */
  readonly startDelayMs?: number;
  /** Show a blinking cursor while typing. Default true. */
  readonly cursor?: boolean;
  readonly className?: string;
  readonly id?: string;
  readonly testId?: string;
  /** Called once when the text is fully shown (immediately under reduced motion). */
  readonly onDone?: () => void;
}

/** Characters revealed per step so the reveal never exceeds `maxDurationMs`. */
export function typingStep(length: number, charDelayMs: number, maxDurationMs: number): number {
  const steps = Math.max(1, Math.floor(maxDurationMs / Math.max(1, charDelayMs)));
  return Math.max(1, Math.ceil(length / steps));
}

/**
 * Character-by-character reveal for selected system messages.
 *
 * While typing, the full text is in a visually hidden span for assistive tech
 * and the visual layer is `aria-hidden`. An invisible copy of the full text
 * reserves the final size, so nothing around it moves. When done, or at once
 * under reduced motion, it renders the plain text.
 */
export function TypingText({
  text,
  as: Tag = "span",
  charDelayMs = 22,
  maxDurationMs = 1200,
  startDelayMs = 0,
  cursor = true,
  className,
  id,
  testId,
  onDone,
}: TypingTextProps) {
  const reduced = usePrefersReducedMotion();
  const [shown, setShown] = useState(0);
  const [shownFor, setShownFor] = useState(text);
  // Restart when the text changes (derived during render, no extra effect pass).
  if (shownFor !== text) {
    setShownFor(text);
    setShown(0);
  }

  const done = reduced || shown >= text.length;
  const step = typingStep(text.length, charDelayMs, maxDurationMs);

  useEffect(() => {
    if (done) return;
    const delay = shown === 0 ? startDelayMs + charDelayMs : charDelayMs;
    const timer = setTimeout(() => setShown((count) => Math.min(text.length, count + step)), delay);
    return () => clearTimeout(timer);
  }, [done, shown, step, charDelayMs, startDelayMs, text.length]);

  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (!done || reported.current === text) return;
    reported.current = text;
    onDoneRef.current?.();
  }, [done, text]);

  return (
    <Tag id={id} className={className} data-testid={testId} data-typing={done ? "done" : "typing"}>
      {done ? (
        text
      ) : (
        <>
          <span className="sr-only">{text}</span>
          <span aria-hidden="true" className="nl-typing">
            <span className="nl-typing-layer nl-typing-ghost">{text}</span>
            <span className="nl-typing-layer">
              {text.slice(0, shown)}
              {/* Zero-width so the cursor never widens the reserved box. */}
              {cursor && <BlinkingCursor className="inline-block w-0" />}
            </span>
          </span>
        </>
      )}
    </Tag>
  );
}
