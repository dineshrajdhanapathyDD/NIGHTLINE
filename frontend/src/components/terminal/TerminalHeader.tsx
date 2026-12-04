import { Link } from "react-router";
import type { Session } from "../../lib/api/schemas";

export interface TerminalHeaderProps {
  readonly session: Session | null;
  readonly localMode: boolean;
  readonly crtEnabled: boolean;
  readonly reducedMotion: boolean;
  readonly onToggleCrt: () => void;
  readonly onLogout: () => void;
}

const CONTROL = "nl-btn inline-flex min-h-11 min-w-11 items-center justify-center border border-border px-3";

/** BBS identity, session handle/role, mode badge, CRT and logout controls (design 13.4; Requirement 2.14). */
export function TerminalHeader({
  session,
  localMode,
  crtEnabled,
  reducedMotion,
  onToggleCrt,
  onLogout,
}: TerminalHeaderProps) {
  return (
    <header className="nl-header flex flex-wrap items-center gap-3 border-b border-border px-4 py-2">
      <div className="mr-auto flex min-w-0 flex-col">
        <p className="text-lg font-bold text-primary">
          <span aria-hidden="true" className="text-text-muted">
            {"[:: "}
          </span>
          NIGHTLINE BBS
          <span aria-hidden="true" className="text-text-muted">
            {" ::]"}
          </span>
          <span className="nl-cursor" aria-hidden="true">
            _
          </span>
        </p>
        <p className="hidden text-xs tracking-widest text-text-muted sm:block">THE BBS FOR THE AI ERA</p>
      </div>
      {localMode && (
        <span className="border border-info px-2 py-1 text-info" data-testid="local-mode-badge">
          LOCAL MODE
        </span>
      )}
      {session ? (
        <p className="text-text-bright" data-testid="session-identity">
          <span className="sr-only">Signed in as </span>
          {session.handle} <span className="text-warning">[{session.role}]</span>
        </p>
      ) : (
        <Link to="/enter" className={CONTROL}>
          Enter BBS
        </Link>
      )}
      <button
        type="button"
        className={CONTROL}
        aria-pressed={crtEnabled}
        aria-describedby={reducedMotion ? "crt-motion-note" : undefined}
        onClick={onToggleCrt}
      >
        CRT effects: {crtEnabled ? "on" : "off"}
      </button>
      {reducedMotion && (
        <span id="crt-motion-note" className="text-text-muted">
          Motion reduced
        </span>
      )}
      {session && (
        <button type="button" className={CONTROL} onClick={onLogout}>
          Log out
        </button>
      )}
    </header>
  );
}
