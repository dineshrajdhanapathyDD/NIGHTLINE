/**
 * NIGHTLINE CODEBREAKER game engine (P1, client-side only).
 *
 * Pure TypeScript with no React or DOM dependency. The active secret lives only
 * in the closure created by `createGame`; it is never placed on the public
 * state until the game ends, never written to storage, and never logged.
 *
 * Hint rule (repeated digits):
 *   1. Count exact-position matches ("exact") and set those positions aside in
 *      both the secret and the guess.
 *   2. For each digit 0-9, take min(count in remaining secret, count in
 *      remaining guess).
 *   3. The sum of those minima is "misplaced" (right digit, wrong position).
 */

export const CODE_LENGTH = 4;
export const MAX_ATTEMPTS = 10;
const SECRET_SPACE = 10_000; // 0000-9999

export const RULES_TEXT = [
  "NIGHTLINE CODEBREAKER",
  `Break the ${CODE_LENGTH}-digit code (0000-9999) in ${MAX_ATTEMPTS} guesses.`,
  "Leading zeroes are allowed. Repeated digits are allowed (e.g. 0707).",
  "Each guess must be exactly four digits 0-9; invalid input does not use a guess.",
  "EXACT = digits in the correct position.",
  "MISPLACED = after removing exact matches, for each digit the smaller of its",
  "  remaining count in the code and in your guess, summed.",
].join("\n");

/** Fills the array with random 32-bit values, like `crypto.getRandomValues`. */
export type RandomFill = (array: Uint32Array) => Uint32Array;

export type GamePhase = "playing" | "won" | "lost";

export interface Hint {
  readonly exact: number;
  readonly misplaced: number;
}

export interface GuessRecord extends Hint {
  readonly attempt: number;
  readonly guess: string;
}

/** Presentation state safe to render. `revealedSecret` is null while playing. */
export interface GameState {
  readonly gameId: string;
  readonly phase: GamePhase;
  readonly attemptsUsed: number;
  readonly attemptsRemaining: number;
  readonly maxAttempts: number;
  readonly history: readonly GuessRecord[];
  readonly revealedSecret: string | null;
}

export type GuessError = "invalid_guess" | "game_over";

export type GuessResult =
  | { readonly ok: true; readonly hint: Hint; readonly state: GameState }
  | {
      readonly ok: false;
      readonly error: GuessError;
      readonly message: string;
      readonly state: GameState;
    };

export interface Game {
  getState(): GameState;
  submitGuess(input: string): GuessResult;
}

export interface GameOptions {
  readonly random?: RandomFill;
  readonly createId?: () => string;
}

const GUESS_PATTERN = /^[0-9]{4}$/;
const UINT32_RANGE = 2 ** 32;
// Largest multiple of SECRET_SPACE below 2^32; values at or above it are
// rejected so `value % SECRET_SPACE` is uniform (no modulo bias).
const ACCEPT_LIMIT = UINT32_RANGE - (UINT32_RANGE % SECRET_SPACE);
const MAX_DRAWS = 64;

const defaultRandom: RandomFill = (array) => globalThis.crypto.getRandomValues(array);
const defaultCreateId = (): string => globalThis.crypto.randomUUID();

export function isValidGuess(input: string): boolean {
  return GUESS_PATTERN.test(input);
}

/** Uniform secret in 0000-9999 via rejection sampling over 32-bit values. */
export function generateSecret(random: RandomFill = defaultRandom): string {
  const buffer = new Uint32Array(1);
  for (let draw = 0; draw < MAX_DRAWS; draw += 1) {
    random(buffer);
    const value = buffer[0] ?? ACCEPT_LIMIT;
    if (value < ACCEPT_LIMIT) {
      return String(value % SECRET_SPACE).padStart(CODE_LENGTH, "0");
    }
  }
  throw new Error("Random source failed to produce an acceptable value");
}

/** Scores a guess against a secret using the documented repeated-digit rule. */
export function scoreGuess(secret: string, guess: string): Hint {
  if (!isValidGuess(secret) || !isValidGuess(guess)) {
    throw new Error("scoreGuess requires two four-digit codes");
  }
  let exact = 0;
  const secretCounts = new Array<number>(10).fill(0);
  const guessCounts = new Array<number>(10).fill(0);
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    const s = secret.charCodeAt(i) - 48;
    const g = guess.charCodeAt(i) - 48;
    if (s === g) {
      exact += 1;
    } else {
      secretCounts[s] = (secretCounts[s] ?? 0) + 1;
      guessCounts[g] = (guessCounts[g] ?? 0) + 1;
    }
  }
  let misplaced = 0;
  for (let d = 0; d < 10; d += 1) {
    misplaced += Math.min(secretCounts[d] ?? 0, guessCounts[d] ?? 0);
  }
  return { exact, misplaced };
}

/** Starts a fresh game. Restart is simply another call to `createGame`. */
export function createGame(options: GameOptions = {}): Game {
  const secret = generateSecret(options.random ?? defaultRandom);
  const gameId = (options.createId ?? defaultCreateId)();
  let phase: GamePhase = "playing";
  let history: readonly GuessRecord[] = [];
  let state = snapshot();

  function snapshot(): GameState {
    return Object.freeze({
      gameId,
      phase,
      attemptsUsed: history.length,
      attemptsRemaining: MAX_ATTEMPTS - history.length,
      maxAttempts: MAX_ATTEMPTS,
      history,
      revealedSecret: phase === "playing" ? null : secret,
    });
  }

  function submitGuess(input: string): GuessResult {
    if (phase !== "playing") {
      return { ok: false, error: "game_over", message: "The game is over. Restart to play again.", state };
    }
    if (!isValidGuess(input)) {
      return {
        ok: false,
        error: "invalid_guess",
        message: "Enter exactly four digits 0-9. No guess was used.",
        state,
      };
    }
    const hint = scoreGuess(secret, input);
    const record: GuessRecord = Object.freeze({ attempt: history.length + 1, guess: input, ...hint });
    history = Object.freeze([...history, record]);
    if (hint.exact === CODE_LENGTH) phase = "won";
    else if (history.length >= MAX_ATTEMPTS) phase = "lost";
    state = snapshot();
    return { ok: true, hint, state };
  }

  return Object.freeze({ getState: () => state, submitGuess });
}
