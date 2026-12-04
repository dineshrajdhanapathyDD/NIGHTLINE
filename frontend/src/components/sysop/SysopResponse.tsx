import { useId } from "react";
import { Link } from "react-router";
import type { Citation, SysopResponse as SysopResponseData } from "../../lib/api/schemas";
import { LOCAL_MODE_LABEL } from "../../lib/local/fallback";
import { LINK_CLASS } from "../community/SafeErrorNotice";
import { Timestamp } from "../community/Timestamp";
import { TypingText, usePrefersReducedMotion } from "../fx";

/**
 * Sysop answer display (design 8.6, 13.4; Requirements 7.4, 7.8, 8.8, 15.5).
 * The answer is rendered as plain text (React text nodes, never HTML). Mode,
 * availability, observation time, and citations come only from the response;
 * citations are links to the real threads and posts they reference.
 */

export const MODE_LABELS = {
  live: "LIVE AI",
  fallback: "FALLBACK (real posts, no generative AI)",
} as const;

export const ADVISORY_LABEL = "AI recommendation - human review required";

const REASON_TEXT: Readonly<Record<string, string>> = {
  LOCAL_MODE: "Local mode: answers come from the deterministic fallback over sample data and posts saved in this browser.",
  LIVE_AI_DISABLED: "Live AI is turned off for this deployment.",
  LIVE_AI_NOT_VERIFIED: "The configured AI model has not been verified as available.",
  LIVE_AI_NOT_CONFIGURED: "No AI model is configured for this deployment.",
  LIVE_AI_SDK_UNAVAILABLE: "The live AI component is not available.",
  LIVE_AI_TIMEOUT: "The live AI did not respond in time.",
  LIVE_AI_PROVIDER_ERROR: "The AI provider returned an error.",
  LIVE_AI_OUTPUT_LIMIT: "The live AI answer was cut off at its length limit.",
  LIVE_AI_INVALID_OUTPUT: "The live AI answer could not be validated.",
  LIVE_AI_INVALID_CITATIONS: "The live AI answer cited posts that could not be verified.",
  LIVE_AI_UNGROUNDED: "The live AI answered without retrieving any NIGHTLINE posts.",
  LIVE_AI_BUDGET_EXHAUSTED: "The live AI reached its per-request limit.",
  LIVE_AI_UNAVAILABLE: "Live AI is currently unavailable.",
};

const STATUS_TEXT: Readonly<Record<SysopResponseData["availability"]["status"], string>> = {
  available: "Live AI is available.",
  degraded: "Live AI is unavailable; the fallback answered from real posts.",
  unavailable: "The AI service is unavailable.",
};

/** Plain-language availability explanation; unknown reason codes are shown as-is. */
export function describeAvailability(availability: SysopResponseData["availability"]): string {
  if (availability.reason === null) return STATUS_TEXT[availability.status];
  return REASON_TEXT[availability.reason] ?? `${STATUS_TEXT[availability.status]} Reason: ${availability.reason}`;
}

/** Link target: the root thread, anchored to a reply post; board citations open the board. */
export function citationHref(citation: Citation): string {
  if (citation.threadId === undefined) return `/boards/${encodeURIComponent(citation.boardId)}`;
  const base = `/threads/${encodeURIComponent(citation.threadId)}`;
  return citation.postId === undefined || citation.postId === citation.threadId
    ? base
    : `${base}#post-${encodeURIComponent(citation.postId)}`;
}

export function citationLabel(citation: Citation): string {
  return `${citation.boardId}: ${citation.label}`;
}

/** Splits a leading/embedded advisory label from the answer so it can be styled distinctly. */
export function splitAdvisory(answer: string): { advisory: boolean; text: string } {
  const index = answer.indexOf(ADVISORY_LABEL);
  if (index === -1) return { advisory: false, text: answer };
  const before = answer.slice(0, index);
  const after = answer.slice(index + ADVISORY_LABEL.length).replace(/^\s*[:.-]?\s*/, "");
  return { advisory: true, text: `${before}${after}`.trim() };
}

export interface SysopResponseProps {
  readonly response: SysopResponseData;
  readonly localMode: boolean;
  /** Reveal the answer text with `TypingText` (visual only). Default false. */
  readonly animate?: boolean;
}

/**
 * Answer text. Assistive tech reads one stable, visually hidden copy of the
 * full answer from the first render, so the polite log announces it once; the
 * typed reveal beside it is `aria-hidden`. Reduced motion renders plain text.
 */
function AnswerText({ text, animate }: { readonly text: string; readonly animate: boolean }) {
  const reduced = usePrefersReducedMotion();
  const className = "whitespace-pre-wrap break-words text-text-bright";
  if (!animate || reduced) {
    return (
      <p className={className} data-testid="sysop-answer">
        {text}
      </p>
    );
  }
  return (
    <p className={className}>
      <span className="sr-only" data-testid="sysop-answer">
        {text}
      </span>
      <span aria-hidden="true">
        <TypingText text={text} charDelayMs={12} maxDurationMs={1200} testId="sysop-answer-typing" />
      </span>
    </p>
  );
}

export function SysopResponse({ response, localMode, animate = false }: SysopResponseProps) {
  const ids = useId();
  const titleId = `${ids}-title`;
  const sourcesId = `${ids}-sources`;
  const { advisory, text } = splitAdvisory(response.answer);
  const modeClass = response.mode === "live" ? "border-primary text-primary" : "border-warning text-warning";
  return (
    <article
      aria-labelledby={titleId}
      className="flex flex-col gap-2 border-l-2 border-primary bg-surface/60 py-2 pl-3 pr-2"
      data-testid="sysop-response"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={titleId} className="font-bold text-primary [text-shadow:0_0_6px_var(--color-glow)]">
          <span aria-hidden="true">SYSOP&gt;</span>
          <span className="sr-only">Sysop answer</span>
        </h3>
        <span className={`border px-2 text-sm ${modeClass}`} data-testid="sysop-mode">
          {MODE_LABELS[response.mode]}
        </span>
        {localMode && (
          <span className="border border-info px-2 text-sm text-info" data-testid="sysop-local">
            {LOCAL_MODE_LABEL}
          </span>
        )}
        <span className="text-sm text-text-muted">
          Observed at <Timestamp value={response.observedAt} />
        </span>
      </div>
      <p className="text-sm text-text-muted" data-testid="sysop-availability">
        {describeAvailability(response.availability)}
      </p>
      {advisory && (
        <p className="border-2 border-warning px-3 py-2 font-bold text-warning" data-testid="sysop-advisory">
          {ADVISORY_LABEL}
        </p>
      )}
      {text !== "" && <AnswerText text={text} animate={animate} />}
      <section aria-labelledby={sourcesId} className="flex flex-col">
        <h4 id={sourcesId} className="text-sm tracking-widest text-warning">
          SOURCES
        </h4>
        {response.citations.length === 0 ? (
          <p className="text-text-muted" data-testid="sysop-no-citations">
            No posts were cited.
          </p>
        ) : (
          <ol className="flex flex-col" aria-label="Cited discussions">
            {response.citations.map((citation, index) => (
              <li key={`${citation.postId ?? citation.threadId ?? citation.boardId}-${index}`} className="flex gap-2">
                <span aria-hidden="true" className="min-h-11 py-3 text-text-muted">
                  [{index + 1}]
                </span>
                <Link to={citationHref(citation)} className={`${LINK_CLASS} min-w-0 break-words`}>
                  {citationLabel(citation)}
                </Link>
              </li>
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}
