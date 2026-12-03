import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { isApiError, type ApiError } from "../../lib/api/errors";
import type { SysopResponse as SysopResponseData } from "../../lib/api/schemas";
import { codePointLength, QUESTION_MAX_LENGTH, QUESTION_MIN_LENGTH, trimOuter } from "../../lib/commands/model";
import { useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { BUTTON_CLASS, LINK_CLASS, SafeErrorNotice } from "../community/SafeErrorNotice";
import { SysopResponse } from "./SysopResponse";

/**
 * Sysop panel at `/sysop` (design 13.4; Requirements 7.4, 7.8, 8.1, 8.8, 8.9,
 * 15.5). Requires a session. Asks only through the NIGHTLINE client (backend
 * or Local_Mode adapter), never an AWS service. A question passed in router
 * state by the SYSOP command is submitted once. On failure the question stays
 * in the field and a Retry action repeats it.
 */

export const EXAMPLE_QUESTIONS = [
  "What is everyone discussing today?",
  "Summarize the latest Cloud Lab discussions",
  "Find discussions about serverless",
  "Which board should I visit to discuss AI agents?",
] as const;

export const QUESTION_ERROR = `Enter a question of ${QUESTION_MIN_LENGTH}-${QUESTION_MAX_LENGTH} characters.`;

/** Returns the trimmed question, or null when it is outside 1-1,000 characters. */
export function validSysopQuestion(raw: string): string | null {
  const question = trimOuter(raw);
  const length = codePointLength(question);
  return length < QUESTION_MIN_LENGTH || length > QUESTION_MAX_LENGTH ? null : question;
}

/** Plain-language wait guidance for throttled or temporarily unavailable responses. */
export function retryAfterText(error: ApiError): string | null {
  if (error.status !== 429 && error.status !== 503) return null;
  if (error.retryAfter === null) return "Wait a moment, then retry.";
  const seconds = Math.max(0, Math.ceil(error.retryAfter));
  return `Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

function routerQuestion(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const question = (state as { question?: unknown }).question;
  return typeof question === "string" ? question : null;
}

export function SysopPanel() {
  const { status, notice } = useSession();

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
  if (status !== "active") {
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
  return <SysopForm />;
}

type AskState =
  | { readonly status: "idle" }
  | { readonly status: "pending"; readonly question: string }
  | { readonly status: "ready"; readonly question: string; readonly response: SysopResponseData }
  | { readonly status: "error"; readonly question: string; readonly error: ApiError };

function SysopForm() {
  const { client, config } = useFeatures();
  const { markExpired } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const ids = useId();
  const [question, setQuestion] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [state, setState] = useState<AskState>({ status: "idle" });
  const sequence = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const handledKey = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ask = useCallback(
    async (text: string) => {
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      const id = ++sequence.current;
      setState({ status: "pending", question: text });
      try {
        const response = await client.askSysop({ question: text }, { signal: current.signal });
        if (mounted.current && id === sequence.current) setState({ status: "ready", question: text, response });
      } catch (caught) {
        if (!mounted.current || id !== sequence.current) return;
        if (!isApiError(caught)) throw caught;
        if (caught.code === "ABORTED") return;
        if (caught.status === 401) {
          markExpired();
          return;
        }
        setState({ status: "error", question: text, error: caught });
      }
    },
    [client, markExpired],
  );

  const submit = useCallback(
    (raw: string) => {
      const text = validSysopQuestion(raw);
      setInvalid(text === null);
      if (text !== null) void ask(text);
    },
    [ask],
  );

  // Question handed over by the SYSOP command: fill and submit it once, then
  // drop it from router state so a reload or back navigation does not resend.
  useEffect(() => {
    const handed = routerQuestion(location.state);
    if (handed === null || handledKey.current === location.key) return;
    handledKey.current = location.key;
    setQuestion(handed);
    submit(handed);
    void navigate(location.pathname, { replace: true, state: null });
  }, [location.state, location.key, location.pathname, navigate, submit]);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit(question);
  };

  const onExample = (example: string) => {
    setQuestion(example);
    submit(example);
  };

  const pending = state.status === "pending";
  const count = codePointLength(trimOuter(question));
  const fieldId = `${ids}-question`;
  const countId = `${ids}-count`;
  const errorId = `${ids}-error`;
  const waitText = state.status === "error" ? retryAfterText(state.error) : null;

  return (
    <section aria-labelledby="sysop-title" className="flex flex-col gap-4">
      <h1 id="sysop-title" className="text-2xl text-primary">
        Sysop
      </h1>
      <p className="text-text-muted">
        Ask about current NIGHTLINE discussions. Answers cite the real posts they are based on.
      </p>
      <form noValidate onSubmit={onSubmit} aria-label="Ask the Sysop" className="flex flex-col gap-2">
        <label htmlFor={fieldId}>Question</label>
        <textarea
          id={fieldId}
          name="question"
          rows={3}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          aria-invalid={invalid}
          aria-describedby={invalid ? `${countId} ${errorId}` : countId}
          className="min-h-11 border border-border bg-surface px-2 py-1 text-text-bright"
        />
        <p id={countId} className="text-text-muted" data-testid="question-count">
          {count} / {QUESTION_MAX_LENGTH} characters
        </p>
        {invalid && (
          <p id={errorId} className="text-error">
            {QUESTION_ERROR}
          </p>
        )}
        <div>
          <button type="submit" className={`${BUTTON_CLASS} border-primary text-primary`} disabled={pending}>
            Ask the Sysop
          </button>
        </div>
      </form>
      <section aria-labelledby="sysop-examples-title" className="flex flex-col gap-2">
        <h2 id="sysop-examples-title" className="text-text-bright">
          Example questions
        </h2>
        <ul className="flex flex-col gap-2">
          {EXAMPLE_QUESTIONS.map((example) => (
            <li key={example}>
              <button
                type="button"
                className={`${BUTTON_CLASS} text-left`}
                disabled={pending}
                onClick={() => onExample(example)}
              >
                {example}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <div aria-busy={pending} className="flex flex-col gap-3">
        {pending && (
          <p role="status" className="text-text-muted">
            Asking the Sysop...
          </p>
        )}
        {state.status === "error" && (
          <>
            <SafeErrorNotice error={state.error} onRetry={() => void ask(state.question)} retryLabel="Retry question" />
            {waitText !== null && (
              <p className="text-text-muted" data-testid="sysop-retry-after">
                {waitText}
              </p>
            )}
          </>
        )}
        {state.status === "ready" && <SysopResponse response={state.response} localMode={config.localMode} />}
      </div>
      <Link to="/boards" className={LINK_CLASS}>
        Back to boards
      </Link>
    </section>
  );
}
