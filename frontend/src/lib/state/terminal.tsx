/**
 * TerminalContext (design 13.2): visible transcript, command input, the
 * current-session command history (50 entries), the last command error, and
 * the CRT preference. Transcript entries hold plain strings only; components
 * render them as React text, never as markup.
 */

import { createContext, useCallback, useContext, useMemo, useReducer, type ReactNode } from "react";
import type { CommandError } from "../commands/model";

export const HISTORY_LIMIT = 50;
export const CRT_PREFERENCE_KEY = "nightline:ui:crt";

export type TranscriptEntry =
  | { readonly id: number; readonly kind: "input"; readonly text: string }
  | { readonly id: number; readonly kind: "output"; readonly lines: readonly string[] }
  | {
      readonly id: number;
      readonly kind: "error";
      readonly message: string;
      readonly syntax: string;
      readonly suggestion: string | null;
    }
  | { readonly id: number; readonly kind: "help" };

/** Distributes Omit over the union so each entry keeps its own fields. */
export type NewTranscriptEntry = TranscriptEntry extends infer E ? (E extends TranscriptEntry ? Omit<E, "id"> : never) : never;

export interface TerminalState {
  readonly transcript: readonly TranscriptEntry[];
  /** Oldest first, at most HISTORY_LIMIT entries. */
  readonly history: readonly string[];
  readonly input: string;
  readonly promptError: CommandError | null;
  readonly crtEnabled: boolean;
  readonly nextId: number;
}

type TerminalAction =
  | { type: "setInput"; input: string }
  | { type: "record"; input: string }
  | { type: "append"; entries: readonly NewTranscriptEntry[] }
  | { type: "promptError"; error: CommandError | null }
  | { type: "clearTranscript" }
  | { type: "reset" }
  | { type: "crt"; enabled: boolean };

function reducer(state: TerminalState, action: TerminalAction): TerminalState {
  switch (action.type) {
    case "setInput":
      return { ...state, input: action.input, promptError: null };
    case "record":
      return { ...state, history: [...state.history, action.input].slice(-HISTORY_LIMIT) };
    case "append": {
      let nextId = state.nextId;
      const added = action.entries.map((entry) => ({ ...entry, id: nextId++ }) as TranscriptEntry);
      return { ...state, transcript: [...state.transcript, ...added], nextId };
    }
    case "promptError":
      return { ...state, promptError: action.error };
    case "clearTranscript":
      // CLEAR removes only the visible transcript (Requirement 3.5).
      return { ...state, transcript: [] };
    case "reset":
      // Logout: drop private transcript, history, and pending input. Keep the UI preference.
      return { ...state, transcript: [], history: [], input: "", promptError: null };
    case "crt":
      return { ...state, crtEnabled: action.enabled };
  }
}

export type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

function defaultPreferenceStorage(): PreferenceStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readCrtPreference(storage: PreferenceStorage | null): boolean {
  try {
    return storage?.getItem(CRT_PREFERENCE_KEY) !== "off";
  } catch {
    return true;
  }
}

export interface TerminalContextValue extends TerminalState {
  setInput(input: string): void;
  /** Adds a submitted command to history. */
  recordCommand(input: string): void;
  append(...entries: NewTranscriptEntry[]): void;
  setPromptError(error: CommandError | null): void;
  clearTranscript(): void;
  reset(): void;
  setCrtEnabled(enabled: boolean): void;
}

const TerminalContext = createContext<TerminalContextValue | null>(null);

export interface TerminalProviderProps {
  readonly children: ReactNode;
  /** Non-sensitive UI preference storage; defaults to `localStorage`. */
  readonly storage?: PreferenceStorage | null;
}

export function TerminalProvider({ children, storage }: TerminalProviderProps) {
  const prefs = storage === undefined ? defaultPreferenceStorage() : storage;
  const [state, dispatch] = useReducer(reducer, prefs, (s) => ({
    transcript: [],
    history: [],
    input: "",
    promptError: null,
    crtEnabled: readCrtPreference(s),
    nextId: 1,
  }));

  const setInput = useCallback((input: string) => dispatch({ type: "setInput", input }), []);
  const recordCommand = useCallback((input: string) => dispatch({ type: "record", input }), []);
  const append = useCallback((...entries: NewTranscriptEntry[]) => dispatch({ type: "append", entries }), []);
  const setPromptError = useCallback((error: CommandError | null) => dispatch({ type: "promptError", error }), []);
  const clearTranscript = useCallback(() => dispatch({ type: "clearTranscript" }), []);
  const reset = useCallback(() => dispatch({ type: "reset" }), []);
  const setCrtEnabled = useCallback(
    (enabled: boolean) => {
      dispatch({ type: "crt", enabled });
      try {
        prefs?.setItem(CRT_PREFERENCE_KEY, enabled ? "on" : "off");
      } catch {
        // Preference is cosmetic; ignore storage failures.
      }
    },
    [prefs],
  );

  const value = useMemo<TerminalContextValue>(
    () => ({ ...state, setInput, recordCommand, append, setPromptError, clearTranscript, reset, setCrtEnabled }),
    [state, setInput, recordCommand, append, setPromptError, clearTranscript, reset, setCrtEnabled],
  );
  return <TerminalContext.Provider value={value}>{children}</TerminalContext.Provider>;
}

export function useTerminal(): TerminalContextValue {
  const value = useContext(TerminalContext);
  if (value === null) throw new Error("useTerminal must be used inside TerminalProvider");
  return value;
}
