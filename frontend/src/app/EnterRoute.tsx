import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Navigate, useNavigate } from "react-router";
import { BUTTON_CLASS, CARD_CLASS, FIELD_CLASS } from "../components/community/SafeErrorNotice";
import { AsciiRule } from "../components/community/retro";
import { TerminalToast } from "../components/fx/TerminalToast";
import type { CreateSessionInput } from "../lib/api/client";
import { isApiError } from "../lib/api/errors";
import { HANDLE_PATTERN } from "../lib/local/validation";
import { useFeatures } from "../lib/state/feature";
import { useSession } from "../lib/state/session";

/**
 * Guest and optional demo entry at `/enter` (design 9, 13.1; Requirements 2.1,
 * 2.10, 2.12). The server assigns every role; the client only sends a handle,
 * the account type, and, for privileged demo access, the demo credential.
 *
 * The demo credential lives in component state only. It is never written to
 * storage, the URL, router state, or the session context, and it is cleared
 * after every submission.
 */

export const HANDLE_GUIDANCE =
  "3-20 characters: letters, digits, underscores, or hyphens. Start with a letter or digit.";

const PREFIXES = ["Night", "Byte", "Modem", "Phreak", "Pixel", "Static", "Neon", "Ghost", "Echo", "Vector"] as const;
const SUFFIXES = ["Owl", "Rider", "Hacker", "Sysop", "Runner", "Wolf", "Diver", "Ghost", "Coder", "Pilot"] as const;

function randomIndex(size: number): number {
  const buffer = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buffer);
  return (buffer[0] ?? 0) % size;
}

/** A random handle that always satisfies the glossary Handle format. */
export function generateHandle(): string {
  const prefix = PREFIXES[randomIndex(PREFIXES.length)] ?? "Night";
  const suffix = SUFFIXES[randomIndex(SUFFIXES.length)] ?? "Owl";
  const digits = String(randomIndex(1000)).padStart(3, "0");
  return `${prefix}${suffix}_${digits}`;
}

interface FormErrors {
  readonly field: string | null;
  readonly form: string | null;
}

const NO_ERRORS: FormErrors = { field: null, form: null };

function errorsFrom(error: unknown): FormErrors {
  if (!isApiError(error)) return { field: null, form: "The session could not be created. Try again." };
  if (error.code === "HANDLE_UNAVAILABLE" || error.code === "VALIDATION_ERROR") {
    return { field: error.fields?.handle ?? error.message, form: null };
  }
  return { field: null, form: error.message };
}

const INPUT = `${FIELD_CLASS} w-full max-w-md`;

/** Terminal prompt in front of a field: `LOGIN:` look, decoration only (the field keeps its own label). */
function PromptField({ prompt, children }: { readonly prompt: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span aria-hidden="true" className="shrink-0 font-bold text-primary">
        {prompt}
      </span>
      {children}
    </div>
  );
}

export const LOCAL_DEMO_NOTICE =
  "Demo accounts are not available in LOCAL MODE. Local_Mode supports guest entry only; demo access needs the deployed NIGHTLINE server.";

export interface EnterRouteProps {
  /**
   * Shows the demo entry section (public `VITE_DEMO_ENABLED`). Display only:
   * the server decides whether demo access exists and enforces every check.
   * In Local_Mode, which always refuses demo access, a notice replaces the form.
   */
  readonly demoEnabled?: boolean;
}

export function EnterRoute({ demoEnabled = false }: EnterRouteProps) {
  const { client, config } = useFeatures();
  const { status, notice, signIn } = useSession();
  const navigate = useNavigate();
  const ids = useId();

  const [handle, setHandle] = useState("");
  const [errors, setErrors] = useState<FormErrors>(NO_ERRORS);
  const [busy, setBusy] = useState(false);

  const [demoHandle, setDemoHandle] = useState("");
  const [demoCredential, setDemoCredential] = useState("");
  const [demoError, setDemoError] = useState<string | null>(null);

  if (status === "active") return <Navigate to="/boards" replace />;

  async function enter(input: CreateSessionInput): Promise<unknown> {
    setBusy(true);
    try {
      const { session } = await client.createSession(input);
      signIn(session);
      void navigate("/boards");
      return null;
    } catch (error) {
      return error;
    } finally {
      setBusy(false);
    }
  }

  async function onGuestSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = handle.trim();
    if (!HANDLE_PATTERN.test(value)) {
      setErrors({ field: `Handle format: ${HANDLE_GUIDANCE}`, form: null });
      return;
    }
    setErrors(NO_ERRORS);
    const error = await enter({ handle: value, accountType: "guest" });
    if (error !== null) setErrors(errorsFrom(error));
  }

  async function onDemoSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credential = demoCredential;
    setDemoCredential("");
    setDemoError(null);
    const input: CreateSessionInput =
      credential === ""
        ? { handle: demoHandle.trim(), accountType: "demo" }
        : { handle: demoHandle.trim(), accountType: "demo", demoCredential: credential };
    const error = await enter(input);
    if (error !== null) {
      setDemoError(isApiError(error) ? error.message : "Demo access was not granted.");
    }
  }

  const handleId = `${ids}-handle`;
  const guidanceId = `${ids}-handle-guidance`;
  const handleErrorId = `${ids}-handle-error`;
  const demoHandleId = `${ids}-demo-handle`;
  const demoCredentialId = `${ids}-demo-credential`;
  const demoErrorId = `${ids}-demo-error`;

  return (
    <section aria-labelledby="enter-title" className="flex flex-col gap-4">
      <h1 id="enter-title" className="text-2xl text-primary">
        Enter NIGHTLINE
      </h1>

      {status === "restoring" && (
        <p role="status" className="text-text-muted">
          Checking for an existing session...
        </p>
      )}
      {notice !== null && (
        <TerminalToast tone="warning" testId="session-notice">
          {notice}
        </TerminalToast>
      )}

      <form
        className={`${CARD_CLASS} flex w-full max-w-xl flex-col gap-3 p-4`}
        onSubmit={(e) => void onGuestSubmit(e)}
        noValidate
        aria-labelledby="guest-title"
      >
        <div>
          <p aria-hidden="true" className="text-text-muted">
            NIGHTLINE NODE 1 :: CALLER LOGON
          </p>
          <AsciiRule char="=" />
        </div>
        <h2 id="guest-title" className="text-lg text-text-bright">
          Guest entry
        </h2>
        <div className="flex flex-col gap-1">
          <label htmlFor={handleId}>Handle</label>
          <PromptField prompt="LOGIN:">
            <input
              id={handleId}
              name="handle"
              className={INPUT}
              value={handle}
              maxLength={20}
              autoComplete="nickname"
              spellCheck={false}
              aria-invalid={errors.field !== null}
              aria-describedby={errors.field !== null ? `${guidanceId} ${handleErrorId}` : guidanceId}
              onChange={(e) => {
                setHandle(e.target.value);
                if (errors.field !== null) setErrors(NO_ERRORS);
              }}
            />
          </PromptField>
          <p id={guidanceId} className="text-text-muted">
            {HANDLE_GUIDANCE}
          </p>
        </div>
        {errors.field !== null && (
          <TerminalToast tone="error" id={handleErrorId} testId="handle-error">
            {errors.field}
          </TerminalToast>
        )}
        {errors.form !== null && (
          <TerminalToast tone="error" testId="entry-error">
            {errors.form}
          </TerminalToast>
        )}
        {busy && (
          <TerminalToast tone="info" testId="entry-busy">
            Requesting a session from the node...
          </TerminalToast>
        )}
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            className={BUTTON_CLASS}
            onClick={() => {
              setHandle(generateHandle());
              setErrors(NO_ERRORS);
            }}
          >
            Generate handle
          </button>
          <button type="submit" className={`${BUTTON_CLASS} border-primary text-primary`} disabled={busy}>
            {busy ? "Connecting..." : "Enter as guest"}
          </button>
        </div>
      </form>

      {demoEnabled && config.localMode && (
        <section aria-labelledby="demo-title" className="flex w-full max-w-xl flex-col gap-2">
          <h2 id="demo-title" className="text-lg text-text-bright">
            Demo account
          </h2>
          <p className="border border-info px-3 py-2 text-info" data-testid="demo-local-notice">
            {LOCAL_DEMO_NOTICE}
          </p>
        </section>
      )}

      {demoEnabled && !config.localMode && (
        <form
          className={`${CARD_CLASS} flex w-full max-w-xl flex-col gap-3 p-4`}
          onSubmit={(e) => void onDemoSubmit(e)}
          noValidate
          autoComplete="off"
          aria-labelledby="demo-title"
        >
          <h2 id="demo-title" className="text-lg text-text-bright">
            Demo account
          </h2>
          <div className="flex flex-col gap-1">
            <label htmlFor={demoHandleId}>Demo handle</label>
            <PromptField prompt="LOGIN:">
              <input
                id={demoHandleId}
                name="demo-handle"
                className={INPUT}
                value={demoHandle}
                maxLength={20}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setDemoHandle(e.target.value)}
              />
            </PromptField>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={demoCredentialId}>Demo access credential (privileged demo only)</label>
            <PromptField prompt="PASS:">
              <input
                id={demoCredentialId}
                type="password"
                className={INPUT}
                value={demoCredential}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={demoError !== null}
                aria-describedby={demoError !== null ? demoErrorId : undefined}
                onChange={(e) => setDemoCredential(e.target.value)}
              />
            </PromptField>
          </div>
          {demoError !== null && (
            <TerminalToast tone="error" id={demoErrorId} testId="demo-error">
              {demoError}
            </TerminalToast>
          )}
          <div>
            <button type="submit" className={`${BUTTON_CLASS} border-warning text-warning`} disabled={busy}>
              Enter demo account
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
