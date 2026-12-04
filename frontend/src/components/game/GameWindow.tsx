import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { AsciiRule } from "../community/retro";
import { BUTTON_CLASS, FIELD_CLASS, LINK_CLASS } from "../community/SafeErrorNotice";
import { ProgressBar } from "../fx/ProgressBar";
import { usePrefersReducedMotion } from "../fx/motion";
import "./game.css";
import { CODE_LENGTH, RULES_TEXT, createGame, type Game, type GameOptions, type GameState, type Hint } from "./engine";

/**
 * NIGHTLINE CODEBREAKER window (`/game`, P1 behind `VITE_GAME_ENABLED`),
 * Requirements 11.5, 11.6, 11.7.
 *
 * - The engine keeps the secret in its closure. This component only renders
 *   `GameState`, whose `revealedSecret` stays null until the game ends; the
 *   secret is never written to storage or logs.
 * - Keyboard: a labeled text input, Enter submits. Touch: an on-screen keypad
 *   with 44px targets. Invalid input shows a linked validation message and
 *   uses no attempt.
 * - The latest hint is announced through a polite live region. Focus moves
 *   only once, to the final result on win or loss.
 */

const KEYPAD_DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"] as const;
const RULES_LINES = RULES_TEXT.split("\n").slice(1);

export function describeHint({ exact, misplaced }: Hint): string {
  return `${exact} in the right place, ${misplaced} elsewhere`;
}

function attemptsWord(count: number): string {
  return count === 1 ? "attempt" : "attempts";
}

export interface GameWindowProps {
  /** Test seam for the engine's random source and ID factory. */
  readonly options?: GameOptions;
}

export function GameWindow({ options }: GameWindowProps) {
  const ids = useId();
  // The Game object (and its closed-over secret) lives only in React memory.
  const [game, setGame] = useState<Game>(() => createGame(options));
  const [state, setState] = useState<GameState>(() => game.getState());
  const [guess, setGuess] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const resultRef = useRef<HTMLDivElement>(null);
  const reduced = usePrefersReducedMotion();

  const over = state.phase !== "playing";

  useEffect(() => {
    if (state.phase !== "playing") resultRef.current?.focus();
  }, [state.phase]);

  function submit() {
    const result = game.submitGuess(guess);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    const next = result.state;
    setState(next);
    setError(null);
    setGuess("");
    const remaining = `${next.attemptsRemaining} ${attemptsWord(next.attemptsRemaining)} remaining.`;
    setAnnouncement(`Guess ${next.attemptsUsed}: ${guess}. ${describeHint(result.hint)}. ${remaining}`);
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit();
  }

  function edit(value: string) {
    setGuess(value);
    setError(null);
  }

  function restart() {
    const fresh = createGame(options);
    setGame(fresh);
    setState(fresh.getState());
    setGuess("");
    setError(null);
    setAnnouncement("New game started. History cleared.");
  }

  const inputId = `${ids}-guess`;
  const helpId = `${ids}-guess-help`;
  const errorId = `${ids}-guess-error`;

  const resultMotion = reduced ? "" : state.phase === "won" ? "nl-result-won" : "nl-result-lost";

  return (
    <section aria-labelledby="game-title" className="flex min-w-0 flex-col gap-4">
      <div className="nl-door-frame flex min-w-0 flex-col gap-4 border-border bg-surface/60 p-3 sm:p-4" data-testid="game-frame">
        <div>
          <p aria-hidden="true" className="text-text-muted">
            DOOR #1 :: LOADING CODEBREAKER.EXE ... OK
          </p>
          <h1 id="game-title" className="text-2xl text-primary">NIGHTLINE CODEBREAKER</h1>
          <AsciiRule char="=" className="mt-2" />
        </div>
        <div className="whitespace-pre-wrap break-words text-text" data-testid="game-rules">
          {RULES_LINES.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <p className="text-text-bright" data-testid="attempts-remaining">
            Attempts remaining: {state.attemptsRemaining} of {state.maxAttempts}
          </p>
          <ProgressBar
            label="Attempts used"
            value={state.attemptsUsed}
            max={state.maxAttempts}
            width={state.maxAttempts}
            showPercent={false}
            testId="attempts-bar"
          />
        </div>

        {over && (
          <div
            ref={resultRef}
            tabIndex={-1}
            role="status"
            className={`flex flex-col gap-1 border p-3 ${state.phase === "won" ? "border-primary" : "border-error"} ${resultMotion}`}
            data-testid="game-result"
            data-phase={state.phase}
          >
            {state.phase === "won" ? (
              <p className="text-primary">
                ACCESS GRANTED. You broke the code in {state.attemptsUsed} {attemptsWord(state.attemptsUsed)}.
              </p>
            ) : (
              <>
                <p className="text-error">NO CARRIER. All {state.maxAttempts} guesses used.</p>
                <p>
                  The code was <span className="text-text-bright">{state.revealedSecret}</span>.
                </p>
              </>
            )}
          </div>
        )}

        <form noValidate onSubmit={onSubmit} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor={inputId} className="text-text-bright">Guess</label>
            <input
              id={inputId}
              name="guess"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={CODE_LENGTH}
              value={guess}
              disabled={over}
              onChange={(event) => edit(event.target.value)}
              aria-invalid={error !== null}
              aria-describedby={error !== null ? `${helpId} ${errorId}` : helpId}
              className={`${FIELD_CLASS} w-32 text-lg tracking-widest`}
            />
            <p id={helpId} className="text-text-muted">
              Enter exactly {CODE_LENGTH} digits 0-9 and press Enter or Submit guess.
            </p>
            {error !== null && (
              <p id={errorId} className="text-error" data-testid="guess-error">{error}</p>
            )}
          </div>

          <div role="group" aria-label="Digit keypad" className="grid w-fit grid-cols-3 gap-2">
            {KEYPAD_DIGITS.map((digit) => (
              <button
                key={digit}
                type="button"
                className={`${BUTTON_CLASS} nl-key text-lg`}
                disabled={over}
                onClick={() => {
                  if (guess.length < CODE_LENGTH) edit(guess + digit);
                }}
              >
                {digit}
              </button>
            ))}
            <button type="button" className={`${BUTTON_CLASS} nl-key`} disabled={over} onClick={() => edit(guess.slice(0, -1))}>
              Backspace
            </button>
            <button type="submit" className={`${BUTTON_CLASS} nl-key border-primary`} disabled={over}>
              Submit guess
            </button>
          </div>
        </form>

        <p role="status" aria-live="polite" className="text-info" data-testid="game-announcement">
          {announcement}
        </p>

        <div className="flex flex-col gap-1">
          <h2 id={`${ids}-history`} className="text-primary">Guess history</h2>
          {state.history.length === 0 ? (
            <p className="text-text-muted">No guesses yet.</p>
          ) : (
            <ol aria-labelledby={`${ids}-history`} className="flex flex-col gap-1" data-testid="guess-history">
              {state.history.map((record) => (
                <li key={record.attempt}>
                  Guess {record.attempt}: <span className="text-text-bright">{record.guess}</span> -{" "}
                  {describeHint(record)}
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="flex flex-wrap gap-4">
          <button type="button" className={`${BUTTON_CLASS} border-primary text-primary`} onClick={restart}>
            Restart game
          </button>
          <Link to="/terminal" className={LINK_CLASS}>
            Back to terminal
          </Link>
        </div>
      </div>
    </section>
  );
}
