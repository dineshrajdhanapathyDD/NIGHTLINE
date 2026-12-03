import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useParams } from "react-router";
import { MutationIntent, canonicalJson } from "../../lib/api/client";
import type { ApiError } from "../../lib/api/errors";
import type { BoardId, Post } from "../../lib/api/schemas";
import {
  CONTENT_MAX,
  CONTENT_MIN,
  TITLE_MAX,
  TITLE_MIN,
  codePointLength,
  isBoardId,
} from "../../lib/local/validation";
import { useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { rootThreadIdFrom } from "./MessageThread";
import { BUTTON_CLASS, LINK_CLASS, SafeErrorNotice } from "./SafeErrorNotice";
import { toApiError, useLatestLoad } from "./useLatestLoad";

/**
 * One composer for root posts (`/compose/:boardId`) and replies
 * (`/threads/:threadId/reply`), Requirements 5.3, 5.5, 5.8, 5.17, 14.7.
 *
 * - Lengths are counted in code points after trimming, as the backend does.
 * - Each user intent gets one `MutationIntent`. A retry of an unchanged draft
 *   reuses it (same Idempotency-Key and body); a changed draft gets a new one.
 * - Server `fields` guidance is attached to the matching field.
 * - The draft is kept on every error. A reply target that is itself a reply
 *   follows `ROOT_POST_REQUIRED` to the root's reply route.
 */

export type ComposerMode = "root" | "reply";

type FieldName = "title" | "content";
type FieldErrors = Partial<Record<FieldName, string>>;

interface Draft {
  readonly title: string;
  readonly content: string;
}

interface PendingIntent {
  readonly body: string;
  readonly intent: MutationIntent;
}

type SubmitState =
  | { readonly status: "idle" }
  | { readonly status: "pending" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "success"; readonly post: Post };

const IDLE: SubmitState = { status: "idle" };

function lengthError(value: string, min: number, max: number, label: string): string | undefined {
  const length = codePointLength(value.trim());
  if (length < min) return length === 0 ? `${label} is required.` : `${label} must be at least ${min} characters.`;
  if (length > max) return `${label} must be at most ${max.toLocaleString("en-US")} characters.`;
  return undefined;
}

export function validateDraft(mode: ComposerMode, draft: Draft): FieldErrors {
  const errors: FieldErrors = {};
  if (mode === "root") {
    const title = lengthError(draft.title, TITLE_MIN, TITLE_MAX, "Title");
    if (title !== undefined) errors.title = title;
  }
  const content = lengthError(draft.content, CONTENT_MIN, CONTENT_MAX, "Message");
  if (content !== undefined) errors.content = content;
  return errors;
}

function serverFieldErrors(error: ApiError, mode: ComposerMode): FieldErrors {
  const result: FieldErrors = {};
  const fields = error.fields ?? {};
  if (mode === "root" && typeof fields.title === "string") result.title = fields.title;
  if (typeof fields.content === "string") result.content = fields.content;
  return result;
}

export interface MessageComposerProps {
  readonly mode: ComposerMode;
}

export function MessageComposer({ mode }: MessageComposerProps) {
  const { boardId = "", threadId = "" } = useParams();
  const target = mode === "root" ? boardId : threadId;
  return <ComposerGate key={`${mode}:${target}`} mode={mode} target={target} />;
}

function ComposerGate({ mode, target }: { readonly mode: ComposerMode; readonly target: string }) {
  const { status, notice } = useSession();
  const heading = mode === "root" ? "Compose" : "Reply";

  if (status === "restoring" || status === "unknown") {
    return (
      <section aria-labelledby="composer-title" aria-busy="true">
        <h1 id="composer-title" className="text-2xl text-primary">{heading}</h1>
        <p role="status" className="mt-2 text-text-muted">Checking session...</p>
      </section>
    );
  }
  if (status !== "active") {
    return (
      <section aria-labelledby="composer-title" className="flex flex-col gap-2">
        <h1 id="composer-title" className="text-2xl text-primary">{heading}</h1>
        <p data-testid="composer-signin">
          {notice ?? `Enter the BBS to ${mode === "root" ? "post a message" : "reply"}.`}
        </p>
        <div>
          <Link to="/enter" className={`${BUTTON_CLASS} border-primary text-primary`}>
            Enter as a guest
          </Link>
        </div>
      </section>
    );
  }
  if (mode === "root" && !isBoardId(target)) return <ComposerNotFound what="board" />;
  return mode === "root" ? <RootComposer boardId={target as BoardId} /> : <ReplyComposer threadId={target} />;
}

function ComposerNotFound({ what }: { readonly what: "board" | "thread" }) {
  return (
    <section aria-labelledby="composer-title" className="flex flex-col gap-2" data-testid="composer-not-found">
      <h1 id="composer-title" className="text-2xl text-primary">404 - NO CARRIER</h1>
      <p>That {what} was not found.</p>
      <Link to="/boards" className={LINK_CLASS}>
        Browse boards
      </Link>
    </section>
  );
}

function RootComposer({ boardId }: { readonly boardId: BoardId }) {
  const { client } = useFeatures();
  const load = useCallback((signal: AbortSignal) => client.getBoard(boardId, { signal }), [client, boardId]);
  const { state, retry } = useLatestLoad(load);

  if (state.status === "error" && state.error.code === "NOT_FOUND") return <ComposerNotFound what="board" />;
  return (
    <ComposerForm
      mode="root"
      heading={state.status === "ready" ? `Compose on ${state.data.board.name}` : "Compose"}
      context={state.status === "error" ? <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading board" /> : null}
      backTo={`/boards/${encodeURIComponent(boardId)}`}
      backLabel="Back to board"
      submit={(draft, intent) =>
        client.createRootPost({ boardId, title: draft.title, content: draft.content }, { intent })
      }
      bodyOf={(draft) => canonicalJson({ boardId, title: draft.title, content: draft.content })}
    />
  );
}

function ReplyComposer({ threadId }: { readonly threadId: string }) {
  const { client } = useFeatures();
  const load = useCallback(
    (signal: AbortSignal) => client.getThread(threadId, { limit: 1 }, { signal }),
    [client, threadId],
  );
  const { state, retry } = useLatestLoad(load);
  const [rootRedirect, setRootRedirect] = useState<string | null>(null);

  const loadRoot = state.status === "error" ? rootThreadIdFrom(state.error, threadId) : null;
  const rootId = rootRedirect ?? loadRoot;
  if (rootId !== null) return <Navigate to={`/threads/${encodeURIComponent(rootId)}/reply`} replace />;
  if (state.status === "error" && state.error.code === "NOT_FOUND") return <ComposerNotFound what="thread" />;

  const rootTitle = state.status === "ready" ? state.data.post.title : null;
  const context =
    state.status === "error" ? (
      <SafeErrorNotice error={state.error} onRetry={retry} retryLabel="Retry loading thread" />
    ) : state.status === "loading" ? (
      <p role="status" className="text-text-muted">Loading thread...</p>
    ) : (
      <p data-testid="reply-context">
        Replying to: <span className="break-words text-text-bright">{rootTitle}</span>
      </p>
    );

  return (
    <ComposerForm
      mode="reply"
      heading="Reply"
      context={context}
      backTo={`/threads/${encodeURIComponent(threadId)}`}
      backLabel="Back to thread"
      submit={(draft, intent) => client.createReply(threadId, { content: draft.content }, { intent })}
      bodyOf={(draft) => canonicalJson({ threadId, content: draft.content })}
      onError={(error) => setRootRedirect(rootThreadIdFrom(error, threadId))}
    />
  );
}

interface ComposerFormProps {
  readonly mode: ComposerMode;
  readonly heading: string;
  readonly context: ReactNode;
  readonly backTo: string;
  readonly backLabel: string;
  readonly submit: (draft: Draft, intent: MutationIntent) => Promise<{ readonly post: Post }>;
  /** Canonical identity of a draft: an unchanged value means the same user intent. */
  readonly bodyOf: (draft: Draft) => string;
  readonly onError?: (error: ApiError) => void;
}

function ComposerForm({ mode, heading, context, backTo, backLabel, submit, bodyOf, onError }: ComposerFormProps) {
  const { markExpired } = useSession();
  const ids = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const confirmationRef = useRef<HTMLDivElement>(null);
  const intentRef = useRef<PendingIntent | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  const [draft, setDraft] = useState<Draft>({ title: "", content: "" });
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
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

  const pending = submitState.status === "pending";

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const errors = validateDraft(mode, draft);
    setFieldErrors(errors);
    if (errors.title !== undefined || errors.content !== undefined) {
      setSubmitState(IDLE);
      (errors.title !== undefined && mode === "root" ? titleRef : contentRef).current?.focus();
      return;
    }

    const trimmed: Draft = { title: draft.title.trim(), content: draft.content.trim() };
    const body = bodyOf(trimmed);
    if (intentRef.current?.body !== body) intentRef.current = { body, intent: new MutationIntent() };
    const { intent } = intentRef.current;

    inFlight.current = true;
    setSubmitState({ status: "pending" });
    try {
      const { post } = await submit(trimmed, intent);
      intentRef.current = null;
      if (mounted.current) setSubmitState({ status: "success", post });
    } catch (raw) {
      const error = toApiError(raw);
      if (error.code === "IDEMPOTENCY_CONFLICT") intentRef.current = null;
      if (!mounted.current) return;
      if (error.status === 401) {
        markExpired();
        return;
      }
      const fromServer = serverFieldErrors(error, mode);
      setFieldErrors(fromServer);
      setSubmitState({ status: "error", error });
      onError?.(error);
    } finally {
      inFlight.current = false;
    }
  }

  if (submitState.status === "success") {
    const { post } = submitState;
    const threadLink = `/threads/${encodeURIComponent(post.threadId)}`;
    return (
      <section aria-labelledby="composer-title" className="flex flex-col gap-3">
        <h1 id="composer-title" className="text-2xl text-primary">{heading}</h1>
        <div
          ref={confirmationRef}
          tabIndex={-1}
          role="status"
          className="flex flex-col gap-2 border border-primary p-3"
          data-testid="composer-success"
        >
          <p className="text-primary">{mode === "root" ? "Message posted." : "Reply posted."}</p>
          <Link to={threadLink} className={LINK_CLASS}>
            {mode === "root" ? "Open your new thread" : "View your reply in the thread"}
          </Link>
        </div>
        <Link to={backTo} className={LINK_CLASS}>
          {backLabel}
        </Link>
      </section>
    );
  }

  const titleLength = codePointLength(draft.title.trim());
  const contentLength = codePointLength(draft.content.trim());
  const titleHelp = `${ids}-title-help`;
  const titleCount = `${ids}-title-count`;
  const titleError = `${ids}-title-error`;
  const contentHelp = `${ids}-content-help`;
  const contentCount = `${ids}-content-count`;
  const contentError = `${ids}-content-error`;
  const describe = (...parts: (string | false)[]) => parts.filter(Boolean).join(" ");

  return (
    <section aria-labelledby="composer-title" className="flex flex-col gap-4">
      <h1 id="composer-title" className="text-2xl break-words text-primary">{heading}</h1>
      {context}
      <form noValidate onSubmit={(event) => void onSubmit(event)} className="flex flex-col gap-4" aria-busy={pending}>
        {mode === "root" && (
          <div className="flex flex-col gap-1">
            <label htmlFor={`${ids}-title`} className="text-text-bright">Title</label>
            <input
              id={`${ids}-title`}
              ref={titleRef}
              name="title"
              type="text"
              value={draft.title}
              onChange={(event) => setDraft((d) => ({ ...d, title: event.target.value }))}
              aria-invalid={fieldErrors.title !== undefined}
              aria-describedby={describe(titleHelp, titleCount, fieldErrors.title !== undefined && titleError)}
              className="min-h-11 border border-border bg-transparent px-2"
            />
            <p id={titleHelp} className="text-text-muted">
              {TITLE_MIN}-{TITLE_MAX} characters after trimming.
            </p>
            <p id={titleCount} className="text-text-muted" data-testid="title-count">
              {titleLength} / {TITLE_MAX} characters
            </p>
            {fieldErrors.title !== undefined && (
              <p id={titleError} className="text-error">{fieldErrors.title}</p>
            )}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label htmlFor={`${ids}-content`} className="text-text-bright">
            {mode === "root" ? "Message" : "Reply"}
          </label>
          <textarea
            id={`${ids}-content`}
            ref={contentRef}
            name="content"
            rows={8}
            value={draft.content}
            onChange={(event) => setDraft((d) => ({ ...d, content: event.target.value }))}
            aria-invalid={fieldErrors.content !== undefined}
            aria-describedby={describe(contentHelp, contentCount, fieldErrors.content !== undefined && contentError)}
            className="border border-border bg-transparent px-2 py-1"
          />
          <p id={contentHelp} className="text-text-muted">
            {CONTENT_MIN}-{CONTENT_MAX.toLocaleString("en-US")} characters after trimming. Text is shown exactly as written.
          </p>
          <p id={contentCount} className="text-text-muted" data-testid="content-count">
            {contentLength.toLocaleString("en-US")} / {CONTENT_MAX.toLocaleString("en-US")} characters
          </p>
          {fieldErrors.content !== undefined && (
            <p id={contentError} className="text-error">{fieldErrors.content}</p>
          )}
        </div>
        {submitState.status === "error" && <SafeErrorNotice error={submitState.error} />}
        {pending && (
          <p role="status" className="text-text-muted">
            Sending...
          </p>
        )}
        <div className="flex flex-wrap gap-4">
          <button type="submit" className={`${BUTTON_CLASS} border-primary text-primary`} disabled={pending}>
            {mode === "root" ? "Post message" : "Post reply"}
          </button>
          <Link to={backTo} className={LINK_CLASS}>
            {backLabel}
          </Link>
        </div>
      </form>
    </section>
  );
}
