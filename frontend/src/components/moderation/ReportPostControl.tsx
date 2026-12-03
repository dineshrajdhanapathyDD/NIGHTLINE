import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { MutationIntent } from "../../lib/api/client";
import type { ApiError } from "../../lib/api/errors";
import type { CreatedReport, Post } from "../../lib/api/schemas";
import { REASON_MAX, REASON_MIN, codePointLength } from "../../lib/local/validation";
import { useSession } from "../../lib/state/session";
import { useFeatures } from "../../lib/state/feature";
import { BUTTON_CLASS, SafeErrorNotice } from "../community/SafeErrorNotice";
import { toApiError } from "../community/useLatestLoad";
import { ReportStatusBadge, UserReportBadge } from "./ReportBadges";

/**
 * P1 "Report post" control for one post (Requirements 10.3, 10.4, 10.9).
 * Rendered by MessageThread only when Moderation_Enabled is on.
 *
 * - The inline form counts the trimmed reason in code points (10-500), as the
 *   backend does, and ties field errors to the textarea.
 * - One `MutationIntent` per intent: a retry of the same reason reuses it, so
 *   the server replays the first result; a changed reason starts a new intent.
 * - The confirmation shows the report ID and state from the response. A repeat
 *   report within 24 hours returns the existing open report.
 * - Reporting never changes the post.
 */

type SubmitState =
  | { readonly status: "idle" }
  | { readonly status: "pending" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "success"; readonly report: CreatedReport };

const IDLE: SubmitState = { status: "idle" };

export function reasonError(reason: string): string | undefined {
  const length = codePointLength(reason.trim());
  if (length === 0) return "A reason is required.";
  if (length < REASON_MIN) return `The reason must be at least ${REASON_MIN} characters.`;
  if (length > REASON_MAX) return `The reason must be at most ${REASON_MAX} characters.`;
  return undefined;
}

export interface ReportPostControlProps {
  readonly post: Post;
}

export function ReportPostControl({ post }: ReportPostControlProps) {
  const ids = useId();
  const [open, setOpen] = useState(false);
  const formId = `${ids}-report`;
  return (
    <div className="mt-2 flex flex-col gap-2">
      <div>
        <button
          type="button"
          className={BUTTON_CLASS}
          aria-expanded={open}
          aria-controls={open ? formId : undefined}
          aria-label={`Report post by ${post.handle}`}
          onClick={() => setOpen((value) => !value)}
        >
          Report post
        </button>
      </div>
      {open && <ReportPanel id={formId} post={post} onClose={() => setOpen(false)} />}
    </div>
  );
}

function ReportPanel({ id, post, onClose }: { readonly id: string; readonly post: Post; readonly onClose: () => void }) {
  const { status, notice } = useSession();
  if (status === "restoring" || status === "unknown") {
    return (
      <div id={id} aria-busy="true">
        <p role="status" className="text-text-muted">Checking session...</p>
      </div>
    );
  }
  if (status !== "active") {
    return (
      <div id={id} className="flex flex-col gap-2 border border-border p-3" data-testid="report-signin">
        <p>{notice ?? "Enter the BBS to report a post."}</p>
        <div className="flex flex-wrap gap-4">
          <Link to="/enter" className={`${BUTTON_CLASS} border-primary text-primary`}>
            Enter as a guest
          </Link>
          <button type="button" className={BUTTON_CLASS} onClick={onClose}>
            Cancel report
          </button>
        </div>
      </div>
    );
  }
  return <ReportForm id={id} post={post} onClose={onClose} />;
}

function ReportForm({ id, post, onClose }: { readonly id: string; readonly post: Post; readonly onClose: () => void }) {
  const { client } = useFeatures();
  const { markExpired } = useSession();
  const ids = useId();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const confirmationRef = useRef<HTMLDivElement>(null);
  const intentRef = useRef<{ readonly reason: string; readonly intent: MutationIntent } | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);
  const [submitState, setSubmitState] = useState<SubmitState>(IDLE);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (submitState.status === "success") confirmationRef.current?.focus();
  }, [submitState.status]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const error = reasonError(reason);
    setFieldError(error);
    if (error !== undefined) {
      setSubmitState(IDLE);
      reasonRef.current?.focus();
      return;
    }
    const trimmed = reason.trim();
    if (intentRef.current?.reason !== trimmed) intentRef.current = { reason: trimmed, intent: new MutationIntent() };
    const { intent } = intentRef.current;

    inFlight.current = true;
    setSubmitState({ status: "pending" });
    try {
      const { report } = await client.reportPost(post.postId, { reason: trimmed }, { intent });
      intentRef.current = null;
      if (mounted.current) setSubmitState({ status: "success", report });
    } catch (raw) {
      const failure = toApiError(raw);
      if (failure.code === "IDEMPOTENCY_CONFLICT") intentRef.current = null;
      if (!mounted.current) return;
      if (failure.status === 401) {
        markExpired();
        return;
      }
      setFieldError(failure.fields?.reason);
      setSubmitState({ status: "error", error: failure });
    } finally {
      inFlight.current = false;
    }
  }

  if (submitState.status === "success") {
    const { report } = submitState;
    return (
      <div
        id={id}
        ref={confirmationRef}
        tabIndex={-1}
        role="status"
        className="flex flex-col gap-2 border border-info p-3"
        data-testid="report-success"
      >
        <div className="flex flex-wrap gap-2">
          <UserReportBadge />
          <ReportStatusBadge status={report.status} />
        </div>
        <p className="text-text-bright">Report received. A moderator will review it; the post is unchanged.</p>
        <p className="text-text-muted">
          Report ID: <span className="break-all text-text-bright" data-testid="report-id">{report.reportId}</span>
        </p>
        <div>
          <button type="button" className={BUTTON_CLASS} onClick={onClose}>
            Close report
          </button>
        </div>
      </div>
    );
  }

  const pending = submitState.status === "pending";
  const length = codePointLength(reason.trim());
  const help = `${ids}-help`;
  const countId = `${ids}-count`;
  const errorId = `${ids}-error`;
  const describedBy = [help, countId, fieldError !== undefined ? errorId : ""].filter(Boolean).join(" ");

  return (
    <form
      id={id}
      noValidate
      aria-label={`Report post by ${post.handle}`}
      aria-busy={pending}
      onSubmit={(event) => void onSubmit(event)}
      className="flex flex-col gap-2 border border-info p-3"
      data-testid="report-form"
    >
      <div>
        <UserReportBadge />
      </div>
      <label htmlFor={`${ids}-reason`} className="text-text-bright">
        Reason for report
      </label>
      <textarea
        id={`${ids}-reason`}
        ref={reasonRef}
        name="reason"
        rows={3}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        aria-invalid={fieldError !== undefined}
        aria-describedby={describedBy}
        className="min-h-11 border border-border bg-transparent px-2 py-1"
      />
      <p id={help} className="text-text-muted">
        {REASON_MIN}-{REASON_MAX} characters after trimming. Moderators see the reason, not who sent it.
      </p>
      <p id={countId} className="text-text-muted" data-testid="reason-count">
        {length} / {REASON_MAX} characters
      </p>
      {fieldError !== undefined && (
        <p id={errorId} className="text-error">{fieldError}</p>
      )}
      {submitState.status === "error" && <SafeErrorNotice error={submitState.error} />}
      {pending && (
        <p role="status" className="text-text-muted">Sending report...</p>
      )}
      <div className="flex flex-wrap gap-4">
        <button type="submit" className={`${BUTTON_CLASS} border-primary text-primary`} disabled={pending}>
          Submit report
        </button>
        <button type="button" className={BUTTON_CLASS} onClick={onClose} disabled={pending}>
          Cancel report
        </button>
      </div>
    </form>
  );
}
