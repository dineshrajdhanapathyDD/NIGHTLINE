import { useState, type FormEvent, type KeyboardEvent } from "react";
import type { CommandError } from "../../lib/commands/model";

export interface TerminalPromptProps {
  readonly value: string;
  readonly history: readonly string[];
  readonly error: CommandError | null;
  readonly onChange: (value: string) => void;
  readonly onSubmit: (value: string) => void;
}

const INPUT_ID = "command-input";
const HINT_ID = "command-hint";
const ERROR_ID = "command-error";

/**
 * Labeled command input (design 13.4; Requirements 3.3, 3.4, 3.10).
 * Up/Down recall history into the field without executing; only Enter or the
 * Run button submits. Invalid input stays in the field and the error is
 * associated through `aria-describedby`.
 */
export function TerminalPrompt({ value, history, error, onChange, onSubmit }: TerminalPromptProps) {
  // null means the user is editing a fresh line, not a recalled entry.
  const [cursor, setCursor] = useState<number | null>(null);
  const [draft, setDraft] = useState("");

  function recall(next: number | null) {
    setCursor(next);
    onChange(next === null ? draft : (history[next] ?? ""));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowUp") {
      if (history.length === 0) return;
      event.preventDefault();
      if (cursor === null) {
        setDraft(value);
        recall(history.length - 1);
      } else {
        recall(Math.max(0, cursor - 1));
      }
    } else if (event.key === "ArrowDown") {
      if (cursor === null) return;
      event.preventDefault();
      recall(cursor + 1 < history.length ? cursor + 1 : null);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCursor(null);
    setDraft("");
    onSubmit(value);
  }

  const describedBy = error ? `${HINT_ID} ${ERROR_ID}` : HINT_ID;

  return (
    <form onSubmit={handleSubmit} className="grid gap-2" aria-label="Command line">
      <label htmlFor={INPUT_ID} className="text-primary">
        Command
      </label>
      <div className="flex gap-2">
        <span aria-hidden="true" className="inline-flex min-h-11 items-center text-primary">
          &gt;
        </span>
        <input
          id={INPUT_ID}
          type="text"
          value={value}
          onChange={(event) => {
            setCursor(null);
            onChange(event.target.value);
          }}
          onKeyDown={handleKeyDown}
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="min-h-11 min-w-0 flex-1 border border-border bg-surface px-2 text-text-bright"
        />
        <button type="submit" className="inline-flex min-h-11 min-w-11 items-center border border-border px-3">
          Run
        </button>
      </div>
      <p id={HINT_ID} className="text-text-muted">
        Type a command and press Enter. Up and Down recall earlier commands. Type HELP for the list.
      </p>
      {error && (
        <p id={ERROR_ID} className="text-error [overflow-wrap:anywhere]">
          {error.message} Syntax: {error.syntax}
          {error.suggestion ? ` Did you mean: ${error.suggestion}` : ""}
        </p>
      )}
    </form>
  );
}
