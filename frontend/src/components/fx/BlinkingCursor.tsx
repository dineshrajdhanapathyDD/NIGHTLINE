import "./fx.css";
import { usePrefersReducedMotion } from "./motion";

export interface BlinkingCursorProps {
  /** Cursor glyph. Default `_`. */
  readonly char?: string;
  readonly className?: string;
}

/**
 * Decorative terminal cursor. Hidden from assistive tech; blinks about once
 * per second (well under three flashes per second) and is steady under
 * reduced motion.
 */
export function BlinkingCursor({ char = "_", className }: BlinkingCursorProps) {
  const reduced = usePrefersReducedMotion();
  const classes = ["text-primary", reduced ? null : "nl-blink", className].filter(Boolean).join(" ");
  return (
    <span aria-hidden="true" className={classes} data-testid="blinking-cursor" data-motion={reduced ? "reduce" : "full"}>
      {char}
    </span>
  );
}
