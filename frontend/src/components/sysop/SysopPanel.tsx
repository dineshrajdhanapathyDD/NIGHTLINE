import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { SysopChatInput } from "../../lib/api/client";
import { isApiError, type ApiError } from "../../lib/api/errors";
import type { SysopResponse as SysopResponseData, SystemStatus } from "../../lib/api/schemas";
import { codePointLength, QUESTION_MAX_LENGTH, trimOuter } from "../../lib/commands/model";
import { useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { BUTTON_CLASS, FIELD_CLASS, LINK_CLASS } from "../community/SafeErrorNotice";
import { BlinkingCursor, BootSequence, ProgressBar, TerminalToast, TypingText } from "../fx";
import {
  parseSysopInput,
  QUESTION_ERROR,
  SHORTCUT_CHIPS,
  SHORTCUT_HELP,
  validSysopQuestion,
} from "./sysopCommands";
import { SysopResponse } from "./SysopResponse";

/**
 * Sysop console at `/sysop` (design 13.4; Requirements 7.4, 7.8, 8.1, 8.8,
 * 8.9, 15.5). Requires a session. Asks only through the NIGHTLINE client
 * (backend or Local_Mode adapter), never an AWS service. The link indicator
 * comes from the latest system status response and never claims a working
 * AI without one. The transcript lives in component state only. A question
 * passed in router state by the SYSOP command is submitted once. On failure
 * the question stays in the field and a Retry action repeats it.
 */

export { QUESTION_ERROR, validSysopQuestion };

export const HISTORY_LIMIT = 50;
export const BUSY_TEXT = "The Sysop is still answering. Wait for the current answer.";

export const LINK_LABELS = {
  checking: "CHECKING...",
  live: "LIVE AI READY",
  fallback: "FALLBACK MODE",
  unavailable: "UNAVAILABLE",
  local: "LOCAL MODE",
} as const;

export type LinkLabel = (typeof LINK_LABELS)[keyof typeof LINK_LABELS];

/** Indicator text for a successful status response. Anything not verified is UNAVAILABLE. */
export function sysopLinkLabel(status: SystemStatus): LinkLabel {
  if (status.unavailable.includes("ai")) return LINK_LABELS.unavailable;
  if (status.ai.status === "live") return LINK_LABELS.live;
  if (status.ai.status === "fallback") return LINK_LABELS.fallback;
  return LINK_LABELS.unavailable;
}

/** Plain-language wait guidance for throttled or temporarily unavailable responses. */
export function retryAfterText(error: ApiError): string | null {
  if (error.status !== 429 && error.status !== 503) return null;
  if (error.retryAfter === null) return "Wait a moment, then retry.";
  const seconds = Math.max(0, Math.ceil(error.retryAfter));
  return `Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

/** Appends to the command history, skipping an immediate repeat and keeping the last `HISTORY_LIMIT`. */
export function pushHistory(history: readonly string[], entry: string): readonly string[] {
  if (entry === "" || history[history.length - 1] === entry) return history;
  return [...history, entry].slice(-HISTORY_LIMIT);
}

// Sessions that already saw the boot log in this page load (not persisted).
const bootedSessions = new Set<string>();

/** Test hook: forget which sessions have seen the boot log. */
export function resetSysopBootMemory(): void {
  bootedSessions.clear();
}

function routerQuestion(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const question = (state as { question?: unknown }).question;
  return typeof question === "string" ? question : null;
}

export function SysopPanel() {
  const { status, notice, session } = useSession();

  if (status === "restoring" || status === "unknown") {
    return (
      <section aria-labelledby="sysop-title" aria-busy="true">
        <h1 id="sysop-title" className="text-2xl text-primary">
          Sysop
        </h1>
        <p role="status" className="mt-2 text-text-muted">
          Checking your session...
        </p>
      </section>
    );
  }
  if (status !== "active" || session === null) {
    return (
      <section aria-labelledby="sysop-title" className="flex flex-col gap-3">
        <h1 id="sysop-title" className="text-2xl text-primary">
          Sysop
        </h1>
        <p>{notice ?? "Enter the BBS to ask the Sysop about current discussions."}</p>
        <div>
          <Link to="/enter" className={`${BUTTON_CLASS} border-primary text-primary`}>
            Enter as a guest
          </Link>
        </div>
      </section>
    );
  }
  return <SysopConsole handle={session.handle} sessionKey={`${session.handle}|${session.expiresAt}`} />;
}

/** Status-backed link indicator. Local_Mode says so; otherwise only a successful response yields a label. */
function useSysopLink(): LinkLabel {
  const { client, config } = useFeatures();
  const skip = config.localMode || !config.statusEnabled;
  const [label, setLabel] = useState<LinkLabel>(LINK_LABELS.checking);

  useEffect(() => {
    if (skip) return;
    const controller = new AbortController();
    client.getSystemStatus({ signal: controller.signal }).then(
      (status) => {
        if (!controller.signal.aborted) setLabel(sysopLinkLabel(status));
      },
      () => {
        if (!controller.signal.aborted) setLabel(LINK_LABELS.unavailable);
      },
    );
    return () => controller.abort();
  }, [client, skip]);

  if (config.localMode) return LINK_LABELS.local;
  // The status route is off for this deployment, so nothing can verify the AI.
  if (!config.statusEnabled) return LINK_LABELS.unavailable;
  return label;
}

const LINK_CLASSES: Record<LinkLabel, string> = {
  [LINK_LABELS.checking]: "border-border text-text-muted",
  [LINK_LABELS.live]: "border-primary text-primary",
  [LINK_LABELS.fallback]: "border-warning text-warning",
  [LINK_LABELS.unavailable]: "border-warning text-warning",
  [LINK_LABELS.local]: "border-info text-info",
};

type EntryInput =
  | { readonly kind: "user"; readonly text: string; readonly sent: string | null }
  | { readonly kind: "help" }
  | { readonly kind: "answer"; readonly response: SysopResponseData };

type Entry = EntryInput & { readonly id: number };

type AskState =
  | { readonly status: "idle" }
  | { readonly status: "pending"; readonly input: SysopChatInput }
  | { readonly status: "error"; readonly input: SysopChatInput; readonly error: ApiError };

interface SysopConsoleProps {
  readonly handle: string;
  readonly sessionKey: string;
}

function SysopConsole({ handle, sessionKey }: SysopConsoleProps) {
  const { client, config } = useFeatures();
  const { markExpired } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const ids = useId();
  const link = useSysopLink();

  const [showBoot] = useState(() => !bootedSessions.has(sessionKey));
  const [bootDone, setBootDone] = useState(false);
  useEffect(() => {
    bootedSessions.add(sessionKey);
  }, [sessionKey]);

  const [question, setQuestion] = useState("");
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [entries, setEntries] = useState<readonly Entry[]>([]);
  const [state, setState] = useState<AskState>({ status: "idle" });
  const [history, setHistory] = useState<readonly string[]>([]);
  const recall = useRef<{ index: number; draft: string } | null>(null);
  const nextId = useRef(0);
  const sequence = useRef(0);
  const pendingRef = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const handledKey = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);

  const append = useCallback((entry: EntryInput) => {
    const id = nextId.current++;
    setEntries((current) => [...current, { ...entry, id }]);
  }, []);

  const ask = useCallback(
    async (input: SysopChatInput, raw: string) => {
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      const id = ++sequence.current;
      pendingRef.current = true;
      setState({ status: "pending", input });
      const settled = () => mounted.current && id === sequence.current;
      try {
        const response = await client.askSysop(input, { signal: current.signal });
        if (!settled()) return;
        pendingRef.current = false;
        append({ kind: "answer", response });
        setState({ status: "idle" });
        // Clear the field only if it still holds what was sent.
        setQuestion((value) => (value === raw ? "" : value));
      } catch (caught) {
        if (!settled()) return;
        pendingRef.current = false;
        if (!isApiError(caught)) throw caught;
        if (caught.code === "ABORTED") {
          setState({ status: "idle" });
          return;
        }
        if (caught.status === 401) {
          markExpired();
          return;
        }
        setState({ status: "error", input, error: caught });
        setQuestion((value) => (value === "" ? raw : value));
      }
    },
    [client, markExpired, append],
  );

  const run = useCallback(
    (raw: string) => {
      const typed = trimOuter(raw);
      recall.current = null;
      setHistory((current) => pushHistory(current, typed));
      const command = parseSysopInput(raw);
      if (command.kind === "error") {
        setInlineError(command.message);
        return;
      }
      if (command.kind === "clear") {
        setInlineError(null);
        setEntries([]);
        setQuestion("");
        return;
      }
      if (command.kind === "help") {
        setInlineError(null);
        append({ kind: "user", text: typed, sent: null });
        append({ kind: "help" });
        setQuestion("");
        return;
      }
      if (pendingRef.current) {
        setInlineError(BUSY_TEXT);
        return;
      }
      setInlineError(null);
      append({ kind: "user", text: typed, sent: command.input.question === typed ? null : command.input.question });
      void ask(command.input, raw);
    },
    [append, ask],
  );

  // Question handed over by the SYSOP command: fill and submit it once as
  // typed (no shortcut parsing), then drop it from router state so a reload
  // or back navigation does not resend.
  const submitHanded = useCallback(
    (handed: string) => {
      setQuestion(handed);
      const valid = validSysopQuestion(handed);
      if (valid === null) {
        setInlineError(QUESTION_ERROR);
        return;
      }
      setHistory((current) => pushHistory(current, valid));
      append({ kind: "user", text: valid, sent: null });
      void ask({ question: valid }, handed);
    },
    [append, ask],
  );

  useEffect(() => {
    const handed = routerQuestion(location.state);
    if (handed === null || handledKey.current === location.key) return;
    handledKey.current = location.key;
    submitHanded(handed);
    void navigate(location.pathname, { replace: true, state: null });
  }, [location.state, location.key, location.pathname, navigate, submitHanded]);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    run(question);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const field = event.currentTarget;
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      run(field.value);
      return;
    }
    if (event.key === "ArrowUp" && history.length > 0) {
      // Only from the first line, so multi-line editing still works.
      if (field.value.slice(0, field.selectionStart).includes("\n")) return;
      event.preventDefault();
      const index = recall.current === null ? history.length - 1 : Math.max(0, recall.current.index - 1);
      recall.current = { index, draft: recall.current?.draft ?? field.value };
      setQuestion(history[index] ?? "");
      return;
    }
    if (event.key === "ArrowDown" && recall.current !== null) {
      if (field.value.slice(field.selectionEnd).includes("\n")) return;
      event.preventDefault();
      const index = recall.current.index + 1;
      if (index >= history.length) {
        setQuestion(recall.current.draft);
        recall.current = null;
      } else {
        recall.current = { ...recall.current, index };
        setQuestion(history[index] ?? "");
      }
    }
  };

  const pending = state.status === "pending";
  const count = codePointLength(trimOuter(question));
  const fieldId = `${ids}-question`;
  const countId = `${ids}-count`;
  const errorId = `${ids}-error`;
  const hintId = `${ids}-hint`;
  const waitText = state.status === "error" ? retryAfterText(state.error) : null;
  const welcomeReady = !showBoot || bootDone;

  return (
    <section aria-labelledby="sysop-title" className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 id="sysop-title" className="text-2xl text-primary">
          Sysop
        </h1>
        <p role="status" className="flex flex-wrap items-center gap-2" data-testid="sysop-link">
          <span className="text-text-muted">SYSOP LINK:</span>
          <span className={`border px-2 ${LINK_CLASSES[link]}`} data-testid="sysop-link-label">
            {link}
          </span>
        </p>
      </header>

      {showBoot && (
        <BootSequence
          label="Sysop startup"
          totalMs={1000}
          skipLabel="Skip Sysop startup"
          testId="sysop-boot"
          onComplete={() => setBootDone(true)}
          lines={[
            { text: "SYSOP v1.0", tone: "muted" },
            { text: "LOADING COMMUNITY INDEX...", tone: "muted" },
            { text: config.localMode ? "CONNECTED (LOCAL MODE)" : "CONNECTED", tone: "ok" },
          ]}
        />
      )}
      {welcomeReady && (
        <TypingText
          as="p"
          testId="sysop-welcome"
          className="text-text-bright"
          text={`Welcome, ${handle}. Ask about NIGHTLINE discussions; every answer cites the real posts it used. Type HELP for shortcuts.`}
        />
      )}

      <div
        role="log"
        aria-live="polite"
        aria-label="Sysop transcript"
        className="flex flex-col gap-3 border border-border bg-bg p-3"
        data-testid="sysop-transcript"
      >
        {entries.length === 0 ? (
          <p className="text-text-muted" data-testid="sysop-empty">
            No questions yet. Pick a shortcut below or type a question.
          </p>
        ) : (
          entries.map((entry) => <TranscriptEntry key={entry.id} entry={entry} localMode={config.localMode} />)
        )}
      </div>

      <div aria-busy={pending} className="flex flex-col gap-2">
        {pending && (
          <div role="status" className="flex flex-wrap items-center gap-3 text-text-muted" data-testid="sysop-typing">
            <span>
              SYSOP is retrieving posts
              <BlinkingCursor />
            </span>
            <ProgressBar label="Retrieving posts" width={16} />
          </div>
        )}
        {state.status === "error" && (
          <div className="flex flex-col gap-2">
            <TerminalToast tone="error" testId="sysop-error">
              {state.error.message}
              {state.error.requestId !== null && (
                <span className="block text-text-muted">
                  Request ID: <span className="break-all text-text-bright">{state.error.requestId}</span>
                </span>
              )}
              {waitText !== null && (
                <span className="block text-text-muted" data-testid="sysop-retry-after">
                  {waitText}
                </span>
              )}
            </TerminalToast>
            <div>
              <button type="button" className={BUTTON_CLASS} onClick={() => void ask(state.input, question)}>
                Retry question
              </button>
            </div>
          </div>
        )}
      </div>

      <form noValidate onSubmit={onSubmit} aria-label="Ask the Sysop" className="flex flex-col gap-2">
        <label htmlFor={fieldId} className="text-text-muted">
          Question
        </label>
        <div className="flex items-start gap-2">
          <span aria-hidden="true" className="min-h-11 py-2 text-primary">
            &gt;
          </span>
          <textarea
            id={fieldId}
            name="question"
            rows={2}
            value={question}
            onChange={(event) => {
              recall.current = null;
              setQuestion(event.target.value);
            }}
            onKeyDown={onKeyDown}
            aria-invalid={inlineError !== null}
            aria-describedby={[countId, hintId, inlineError === null ? null : errorId].filter(Boolean).join(" ")}
            autoComplete="off"
            spellCheck={false}
            className={`${FIELD_CLASS} w-full flex-1 py-2`}
          />
        </div>
        <p id={hintId} className="text-sm text-text-muted">
          Enter sends. Shift+Enter adds a line. Up and Down recall your last {HISTORY_LIMIT} commands.
        </p>
        <p id={countId} className="text-sm text-text-muted" data-testid="question-count">
          {count} / {QUESTION_MAX_LENGTH} characters
        </p>
        {inlineError !== null && (
          <p id={errorId} role="alert" className="break-words text-error" data-testid="sysop-input-error">
            <span aria-hidden="true">ERR: </span>
            {inlineError}
          </p>
        )}
        <div>
          <button type="submit" className={`${BUTTON_CLASS} border-primary text-primary`} disabled={pending}>
            Ask the Sysop
          </button>
        </div>
      </form>

      <section aria-labelledby={`${ids}-shortcuts`} className="flex flex-col gap-2">
        <h2 id={`${ids}-shortcuts`} className="text-text-bright">
          Shortcuts
        </h2>
        <ul className="flex flex-wrap gap-2">
          {SHORTCUT_CHIPS.map((chip) => (
            <li key={chip.input} className="min-w-0">
              <button
                type="button"
                className={`${BUTTON_CLASS} flex-col items-start text-left`}
                disabled={chip.sends && pending}
                onClick={() => run(chip.input)}
              >
                <span className="text-primary">{chip.input}</span>
                <span className="break-words text-sm text-text-muted">{chip.hint}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <Link to="/boards" className={LINK_CLASS}>
        Back to boards
      </Link>
    </section>
  );
}

function TranscriptEntry({ entry, localMode }: { readonly entry: Entry; readonly localMode: boolean }) {
  if (entry.kind === "user") {
    return (
      <div className="flex flex-col" data-testid="sysop-user-line">
        <p className="break-words">
          <span className="text-warning">&gt; you@nightline:</span> <span className="text-text-bright">{entry.text}</span>
        </p>
        {entry.sent !== null && (
          <p className="break-words text-sm text-text-muted" data-testid="sysop-sent-question">
            asks: {entry.sent}
          </p>
        )}
      </div>
    );
  }
  if (entry.kind === "help") {
    return (
      <div className="flex flex-col gap-1" data-testid="sysop-help">
        <p className="font-bold text-primary">SYSOP&gt; Shortcuts:</p>
        <dl className="flex flex-col gap-1">
          {SHORTCUT_HELP.map((item) => (
            <div key={item.syntax} className="flex flex-wrap gap-x-3">
              <dt className="text-warning">{item.syntax}</dt>
              <dd className="break-words">{item.summary}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-text-muted">Anything else is sent as a free-text question.</p>
      </div>
    );
  }
  return <SysopResponse response={entry.response} localMode={localMode} animate />;
}
