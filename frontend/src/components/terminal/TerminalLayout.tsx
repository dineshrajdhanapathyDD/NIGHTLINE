import { Outlet, useLocation } from "react-router";
import { PageTransition } from "../fx/PageTransition";
import { navigationItems, useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { useTerminal } from "../../lib/state/terminal";
import { CommandHistory } from "./CommandHistory";
import { TerminalHeader } from "./TerminalHeader";
import { TerminalNav } from "./TerminalNav";
import { TerminalPrompt } from "./TerminalPrompt";
import { TerminalWindow } from "./TerminalWindow";
import { useCommandRunner, useLogout } from "./useCommandRunner";
import { useReducedMotion } from "./useReducedMotion";

/**
 * Routes whose page provides its own command input and transcript. The shell
 * transcript and prompt are not rendered there, so the page has one prompt.
 * The terminal state (transcript, history, draft) is kept and reappears on
 * the next route.
 */
const OWN_PROMPT_PATHS: ReadonlySet<string> = new Set(["/sysop"]);

/** Whether the shell transcript and command prompt render on this path. */
function hasShellPrompt(pathname: string): boolean {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return !OWN_PROMPT_PATHS.has(normalized);
}

/**
 * Route layout that wraps every page in the terminal shell: skip link,
 * persistent header and navigation, the routed page, transcript, and prompt
 * (except on routes in `OWN_PROMPT_PATHS`).
 */
export function TerminalLayout() {
  const { config } = useFeatures();
  const { session } = useSession();
  const terminal = useTerminal();
  const reducedMotion = useReducedMotion();
  const run = useCommandRunner();
  const logout = useLogout();
  const { pathname } = useLocation();
  const showShellPrompt = hasShellPrompt(pathname);

  return (
    <div
      className="nl-crt flex min-h-screen min-w-0 flex-col bg-bg font-mono text-text"
      data-crt={terminal.crtEnabled ? "on" : "off"}
      data-motion={reducedMotion ? "reduce" : "full"}
      data-testid="terminal-shell"
    >
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:inline-flex focus:min-h-11 focus:items-center focus:bg-surface focus:px-4"
      >
        Skip to main content
      </a>
      <TerminalHeader
        session={session}
        localMode={config.localMode}
        crtEnabled={terminal.crtEnabled}
        reducedMotion={reducedMotion}
        onToggleCrt={() => terminal.setCrtEnabled(!terminal.crtEnabled)}
        onLogout={() => void logout()}
      />
      <TerminalNav items={navigationItems(config, session?.role ?? null)} />
      <TerminalWindow crtEnabled={terminal.crtEnabled} reducedMotion={reducedMotion}>
        <PageTransition transitionKey={pathname}>
          <Outlet />
        </PageTransition>
        {showShellPrompt && (
          <>
            <CommandHistory entries={terminal.transcript} config={config} />
            <TerminalPrompt
              value={terminal.input}
              history={terminal.history}
              error={terminal.promptError}
              onChange={terminal.setInput}
              onSubmit={run}
            />
          </>
        )}
      </TerminalWindow>
    </div>
  );
}
