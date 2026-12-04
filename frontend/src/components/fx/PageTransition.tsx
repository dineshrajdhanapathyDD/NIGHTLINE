import { useState, type ReactNode } from "react";
import "./fx.css";
import { usePrefersReducedMotion } from "./motion";

export interface PageTransitionProps {
  /** Changing this replays the entry transition, for example the route pathname. */
  readonly transitionKey: string;
  readonly children: ReactNode;
  readonly className?: string;
}

/**
 * Short entry transition (180 ms fade, 6 px rise, slight clip) for routed
 * pages. Children render immediately and are never remounted: a key change
 * flips `data-phase` between two identical keyframes, which restarts the CSS
 * animation. Nothing waits for it. Under reduced motion there is no phase and
 * no animation.
 */
export function PageTransition({ transitionKey, children, className }: PageTransitionProps) {
  const reduced = usePrefersReducedMotion();
  const [phase, setPhase] = useState<{ key: string; value: "a" | "b" }>({ key: transitionKey, value: "a" });
  if (phase.key !== transitionKey) {
    setPhase({ key: transitionKey, value: phase.value === "a" ? "b" : "a" });
  }
  return (
    <div
      className={["nl-page flex min-w-0 flex-col gap-4", className].filter(Boolean).join(" ")}
      data-phase={reduced ? undefined : phase.value}
      data-transition={reduced ? "none" : "enter"}
      data-testid="page-transition"
    >
      {children}
    </div>
  );
}
