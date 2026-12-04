import type { CSSProperties } from "react";
import "./fx.css";
import { usePrefersReducedMotion } from "./motion";

export interface ProgressBarProps {
  /** Accessible name, for example "Loading boards". */
  readonly label: string;
  /** Current value. Omit for an indeterminate bar. */
  readonly value?: number;
  /** Default 100. */
  readonly max?: number;
  /** Cells inside the brackets. Default 20. */
  readonly width?: number;
  /** Show the percentage after the bar (determinate only). Default true. */
  readonly showPercent?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

const SWEEP_CELLS = 4;

/** Clamped fraction in [0, 1]; non-finite input counts as 0. */
export function progressFraction(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(1, Math.max(0, value / max));
}

/** ASCII bar body such as `#####.....` for a fraction of `width` cells. */
export function asciiBar(fraction: number, width: number): string {
  const filled = Math.round(fraction * width);
  return "#".repeat(filled) + ".".repeat(width - filled);
}

/**
 * ASCII progress bar `[#####....] 50%` with `role="progressbar"`.
 * Determinate bars expose `aria-valuenow`/`aria-valuetext`; indeterminate bars
 * omit `aria-valuenow` and show a sweeping block, which is static under
 * reduced motion. The glyphs are `aria-hidden`; the role element carries the
 * accessible name and value.
 */
export function ProgressBar({
  label,
  value,
  max = 100,
  width = 20,
  showPercent = true,
  className,
  testId = "progress-bar",
}: ProgressBarProps) {
  const reduced = usePrefersReducedMotion();
  const cells = Math.max(SWEEP_CELLS + 1, Math.floor(width));
  const classes = ["inline-flex items-center gap-2 text-primary", className].filter(Boolean).join(" ");

  if (value === undefined) {
    const sweepStyle = { "--nl-sweep-distance": `${cells - SWEEP_CELLS}ch` } as CSSProperties;
    return (
      <span role="progressbar" aria-label={label} aria-valuetext="In progress" className={classes} data-testid={testId}>
        <span aria-hidden="true" className="whitespace-pre">
          [
          <span className="nl-progress-track text-text-muted">
            {".".repeat(cells)}
            <span
              className={`text-primary ${reduced ? "" : "nl-progress-sweep"}`}
              style={reduced ? { position: "absolute", top: 0, left: `${(cells - SWEEP_CELLS) / 2}ch` } : sweepStyle}
            >
              {"#".repeat(SWEEP_CELLS)}
            </span>
          </span>
          ]
        </span>
      </span>
    );
  }

  const fraction = progressFraction(value, max);
  const percent = Math.round(fraction * 100);
  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(max, Math.max(0, Number.isFinite(value) ? value : 0))}
      aria-valuetext={`${percent}%`}
      className={classes}
      data-testid={testId}
    >
      <span aria-hidden="true" className="whitespace-pre">
        [{asciiBar(fraction, cells)}]{showPercent ? ` ${String(percent).padStart(3, " ")}%` : ""}
      </span>
    </span>
  );
}
