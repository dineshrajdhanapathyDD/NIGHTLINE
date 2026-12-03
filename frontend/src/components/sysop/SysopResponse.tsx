import { Link } from "react-router";
import type { Citation, SysopResponse as SysopResponseData } from "../../lib/api/schemas";
import { LOCAL_MODE_LABEL } from "../../lib/local/fallback";
import { LINK_CLASS } from "../community/SafeErrorNotice";
import { Timestamp } from "../community/Timestamp";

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
}

export function SysopResponse({ response, localMode }: SysopResponseProps) {
  const { advisory, text } = splitAdvisory(response.answer);
  const modeClass = response.mode === "live" ? "border-primary text-primary" : "border-secondary text-secondary";
  return (
    <article aria-labelledby="sysop-answer-title" className="flex flex-col gap-3 border border-border p-3" data-testid="sysop-response">
      <h2 id="sysop-answer-title" className="text-lg text-text-bright">
        Sysop answer
      </h2>
      <div className="flex flex-wrap gap-2">
        <span className={`border px-2 py-1 ${modeClass}`} data-testid="sysop-mode">
          {MODE_LABELS[response.mode]}
        </span>
        {localMode && (
          <span className="border border-info px-2 py-1 text-info" data-testid="sysop-local">
            {LOCAL_MODE_LABEL}
          </span>
        )}
      </div>
      <p className="text-text-muted" data-testid="sysop-availability">
        {describeAvailability(response.availability)}
      </p>
      <p className="text-text-muted">
        Observed at <Timestamp value={response.observedAt} />
      </p>
      {advisory && (
        <p className="border-2 border-secondary px-3 py-2 font-bold text-secondary" data-testid="sysop-advisory">
          {ADVISORY_LABEL}
        </p>
      )}
      {text !== "" && (
        <p className="whitespace-pre-wrap break-words text-text-bright" data-testid="sysop-answer">
          {text}
        </p>
      )}
      <section aria-labelledby="sysop-citations-title" className="flex flex-col gap-1">
        <h3 id="sysop-citations-title" className="text-text-bright">
          Citations
        </h3>
        {response.citations.length === 0 ? (
          <p className="text-text-muted" data-testid="sysop-no-citations">
            No posts were cited.
          </p>
        ) : (
          <ul className="flex flex-col" aria-label="Cited discussions">
            {response.citations.map((citation, index) => (
              <li key={`${citation.postId ?? citation.threadId ?? citation.boardId}-${index}`}>
                <Link to={citationHref(citation)} className={`${LINK_CLASS} break-words`}>
                  {citationLabel(citation)}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </article>
  );
}
