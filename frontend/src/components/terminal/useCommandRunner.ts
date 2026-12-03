import { useCallback } from "react";
import { useNavigate } from "react-router";
import { routeCommand } from "../../app/commandRouter";
import { helpFor } from "../../lib/commands/model";
import { format } from "../../lib/commands/format";
import { parse } from "../../lib/commands/parse";
import { useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { useTerminal } from "../../lib/state/terminal";

/** Clears session and private terminal state, then returns to the connection screen (design 13.2). */
export function useLogout(): () => Promise<void> {
  const { logout } = useSession();
  const { reset } = useTerminal();
  const navigate = useNavigate();
  return useCallback(async () => {
    reset();
    await logout();
    void navigate("/");
  }, [reset, logout, navigate]);
}

/**
 * Parses and executes one submitted line. Invalid input stays in the prompt
 * with the CommandError syntax and suggestion; valid commands clear it.
 * Navigating commands route to their screen; feature screens do the work.
 */
export function useCommandRunner(): (raw: string) => void {
  const { config } = useFeatures();
  const terminal = useTerminal();
  const logout = useLogout();
  const navigate = useNavigate();
  const { append, recordCommand, setInput, setPromptError, clearTranscript } = terminal;

  const go = useCallback(
    (to: string, note: string, state?: unknown) => {
      append({ kind: "output", lines: [note] });
      void navigate(to, state === undefined ? undefined : { state });
    },
    [append, navigate],
  );

  return useCallback(
    (raw: string) => {
      const result = parse(raw);
      if (!result.ok) {
        // Empty input is not executed or recorded. Other input is kept for editing.
        if (result.error.code !== "EMPTY_INPUT") recordCommand(raw);
        append(
          { kind: "input", text: raw },
          {
            kind: "error",
            message: result.error.message,
            syntax: result.error.syntax,
            suggestion: result.error.suggestion,
          },
        );
        setPromptError(result.error);
        return;
      }

      const { command } = result;
      recordCommand(raw);
      setInput("");

      // The shared router decides; this hook only executes the result.
      const action = routeCommand(command, config);
      switch (action.kind) {
        case "unavailable": {
          const help = helpFor(command.name);
          append(
            { kind: "input", text: format(command) },
            {
              kind: "error",
              message: `${command.name} is not enabled on this node.`,
              syntax: help.syntax,
              suggestion: "HELP",
            },
          );
          return;
        }
        case "clear":
          clearTranscript();
          return;
        case "help":
          append({ kind: "input", text: format(command) }, { kind: "help" });
          return;
        case "logout":
          append({ kind: "input", text: format(command) });
          void logout();
          return;
        case "navigate":
          append({ kind: "input", text: format(command) });
          go(action.to, action.note, action.state);
          return;
      }
    },
    [config, append, recordCommand, setInput, setPromptError, clearTranscript, logout, go],
  );
}
