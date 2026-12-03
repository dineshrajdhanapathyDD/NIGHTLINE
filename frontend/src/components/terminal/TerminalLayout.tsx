import { Outlet } from "react-router";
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
 * Route layout that wraps every page in the terminal shell: skip link,
 * persistent header and navigation, the routed page, transcript, and prompt.
 */
export function TerminalLayout() {
  const { config } = useFeatures();
  const { session } = useSession();
  const terminal = useTerminal();
  const reducedMotion = useReducedMotion();
  const run = useCommandRunner();
  const logout = useLogout();

  return (
    <div className="flex min-h-screen flex-col bg-bg font-mono text-text">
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
        <Outlet />
        <CommandHistory entries={terminal.transcript} config={config} />
        <TerminalPrompt
          value={terminal.input}
          history={terminal.history}
          error={terminal.promptError}
          onChange={terminal.setInput}
          onSubmit={run}
        />
      </TerminalWindow>
    </div>
  );
}
