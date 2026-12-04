import type { ReactNode, Ref } from "react";
import { BUTTON_CLASS } from "../community/SafeErrorNotice";
import "./fx.css";
import { usePrefersReducedMotion } from "./motion";

export type ToastTone = "success" | "error" | "info" | "warning";

export interface TerminalToastProps {
  readonly tone: ToastTone;
  readonly children: ReactNode;
  /** When set, a dismiss control is shown. Toasts never dismiss themselves. */
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly id?: string;
  /** React 19 ref prop, for call sites that move focus to the message on purpose. */
  readonly ref?: Ref<HTMLDivElement>;
  /** Set to -1 together with `ref` to make the message programmatically focusable. */
  readonly tabIndex?: number;
}

interface ToneStyle {
  readonly role: "status" | "alert";
  readonly tag: string;
  readonly srLabel: string;
  readonly className: string;
}

/** Errors are `role="alert"`; success, info, and warning are `role="status"`. */
export const TOAST_TONES: Record<ToastTone, ToneStyle> = {
  success: { role: "status", tag: "[ OK ]", srLabel: "Success: ", className: "border-primary text-primary" },
  info: { role: "status", tag: "[INFO]", srLabel: "Notice: ", className: "border-info text-info" },
  warning: { role: "status", tag: "[WARN]", srLabel: "Warning: ", className: "border-warning text-warning" },
  error: { role: "alert", tag: "[FAIL]", srLabel: "Error: ", className: "border-error text-error" },
};

/**
 * One-line terminal feedback for success and error results. The bracketed tag
 * is decorative; assistive tech hears a short text prefix instead. Entry
 * animation (160 ms) is skipped under reduced motion. It never takes focus on
 * its own; pass a ref and `tabIndex` at the call site to move focus on purpose
 * (as the composer does with its confirmation).
 */
export function TerminalToast({
  tone,
  children,
  onDismiss,
  dismissLabel = "Dismiss message",
  className,
  testId = "terminal-toast",
  id,
  ref,
  tabIndex,
}: TerminalToastProps) {
  const reduced = usePrefersReducedMotion();
  const style = TOAST_TONES[tone];
  const classes = [
    "flex flex-wrap items-center gap-x-3 gap-y-2 border-l-4 border bg-surface px-3 py-2",
    style.className,
    reduced ? null : "nl-toast-enter",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div ref={ref} id={id} tabIndex={tabIndex} role={style.role} className={classes} data-testid={testId} data-tone={tone}>
      <p className="min-w-0 flex-1 break-words">
        <span aria-hidden="true" className="mr-2 font-bold">
          {style.tag}
        </span>
        <span className="sr-only">{style.srLabel}</span>
        <span className="text-text-bright">{children}</span>
      </p>
      {onDismiss !== undefined && (
        <button type="button" className={BUTTON_CLASS} onClick={onDismiss}>
          {dismissLabel}
        </button>
      )}
    </div>
  );
}
