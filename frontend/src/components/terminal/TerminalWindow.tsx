import type { ReactNode } from "react";
import "./terminal.css";

export interface TerminalWindowProps {
  readonly children: ReactNode;
  /** CRT decoration preference. */
  readonly crtEnabled: boolean;
  /** Reduced motion replaces animated effects with static equivalents. */
  readonly reducedMotion: boolean;
}

/**
 * Semantic main region and optional CRT surface (design 13.4). The skip link
 * targets `#main`; `tabIndex={-1}` lets it receive focus without entering the
 * tab order.
 */
export function TerminalWindow({ children, crtEnabled, reducedMotion }: TerminalWindowProps) {
  return (
    <div
      className="nl-crt flex min-w-0 flex-1 flex-col"
      data-crt={crtEnabled ? "on" : "off"}
      data-motion={reducedMotion ? "reduce" : "full"}
      data-testid="terminal-window"
    >
      <main id="main" tabIndex={-1} className="flex min-w-0 flex-1 flex-col gap-4 p-4 focus:outline-none">
        {children}
      </main>
    </div>
  );
}
