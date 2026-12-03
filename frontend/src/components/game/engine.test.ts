import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_ATTEMPTS,
  RULES_TEXT,
  createGame,
  generateSecret,
  isValidGuess,
  scoreGuess,
  type GameState,
  type RandomFill,
} from "./engine";

const ACCEPT_LIMIT = 2 ** 32 - (2 ** 32 % 10_000);

/** Random source that returns the given 32-bit values in order. */
function sequence(...values: number[]): RandomFill {
  let i = 0;
  return (array) => {
    array[0] = values[i] ?? 0;
    i += 1;
    return array;
  };
}

function gameWithSecret(secret: string) {
  return createGame({ random: sequence(Number(secret)), createId: () => "game-test" });
}

const code = fc.stringMatching(/^[0-9]{4}$/);

/** Independent reference model: remove exact matches, then pair remaining digits greedily. */
function referenceScore(secret: string, guess: string) {
  const s = [...secret];
  const g = [...guess];
  let exact = 0;
  const restS: string[] = [];
  const restG: string[] = [];
  s.forEach((d, i) => {
    if (d === g[i]) exact += 1;
    else {
      restS.push(d);
      restG.push(g[i] as string);
    }
  });
  let misplaced = 0;
  for (const d of restG) {
    const at = restS.indexOf(d);
    if (at >= 0) {
      misplaced += 1;
      restS.splice(at, 1);
    }
  }
  return { exact, misplaced };
}

function assertNoSecret(state: GameState, secret: string) {
  expect(state.revealedSecret).toBeNull();
  expect(Object.keys(state)).not.toContain("secret");
  expect(state.history.every((r) => r.guess !== secret)).toBe(true);
  expect(JSON.stringify(state)).not.toContain(secret);
}

afterEach(() => vi.restoreAllMocks());

describe("generateSecret", () => {
  it("keeps leading zeroes", () => {
    expect(generateSecret(sequence(7))).toBe("0007");
    expect(generateSecret(sequence(0))).toBe("0000");
  });

  it("rejects values at or above the unbiased limit and redraws", () => {
    expect(generateSecret(sequence(ACCEPT_LIMIT, 2 ** 32 - 1, ACCEPT_LIMIT - 1))).toBe("9999");
  });

  it("throws if the random source never yields an acceptable value", () => {
    expect(() => generateSecret((a) => a.fill(2 ** 32 - 1))).toThrow();
  });

  it("uses Web Crypto by default", () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    expect(generateSecret()).toMatch(/^[0-9]{4}$/);
    expect(spy).toHaveBeenCalled();
  });
});

describe("isValidGuess", () => {
  it.each(["0000", "1234", "0707"])("accepts %s", (g) => expect(isValidGuess(g)).toBe(true));
  it.each(["", "123", "12345", "12a4", " 1234", "1234\n", "١٢٣٤", "12.4", "-123"])(
    "rejects %j",
    (g) => expect(isValidGuess(g)).toBe(false),
  );
});

describe("scoreGuess", () => {
  it.each([
    ["1234", "1234", 4, 0],
    ["1234", "4321", 0, 4],
    ["1122", "1212", 2, 2],
    ["1123", "1111", 2, 0],
    ["0007", "7000", 2, 2],
    ["1234", "5678", 0, 0],
    ["1213", "3111", 1, 2],
  ])("secret %s guess %s -> %i exact, %i misplaced", (secret, guess, exact, misplaced) => {
    expect(scoreGuess(secret, guess)).toEqual({ exact, misplaced });
  });

  it("matches the reference model and hint invariants", () => {
    fc.assert(
      fc.property(code, code, (secret, guess) => {
        const hint = scoreGuess(secret, guess);
        const swapped = scoreGuess(guess, secret);
        expect(hint).toEqual(referenceScore(secret, guess));
        expect(hint.exact + hint.misplaced).toBeLessThanOrEqual(4);
        expect(swapped.exact + swapped.misplaced).toBe(hint.exact + hint.misplaced);
        expect(scoreGuess(secret, secret)).toEqual({ exact: 4, misplaced: 0 });
      }),
      { numRuns: 500 },
    );
  });
});

describe("createGame", () => {
  it("starts with 10 attempts, no history, and no secret", () => {
    const state = gameWithSecret("0420").getState();
    expect(state).toEqual({
      gameId: "game-test",
      phase: "playing",
      attemptsUsed: 0,
      attemptsRemaining: MAX_ATTEMPTS,
      maxAttempts: 10,
      history: [],
      revealedSecret: null,
    });
  });

  it("discloses repeated digits and leading zeroes in the rules", () => {
    expect(RULES_TEXT).toMatch(/Repeated digits are allowed/);
    expect(RULES_TEXT).toMatch(/Leading zeroes are allowed/);
    expect(RULES_TEXT).toMatch(/MISPLACED/);
  });

  it("does not consume an attempt for invalid guesses", () => {
    const game = gameWithSecret("1234");
    const result = game.submitGuess("12a4");
    expect(result).toMatchObject({ ok: false, error: "invalid_guess" });
    expect(game.getState().attemptsRemaining).toBe(10);
    expect(game.getState().history).toEqual([]);
  });

  it("wins on four exact matches and reports attempts used", () => {
    const game = gameWithSecret("0707");
    game.submitGuess("7070");
    const result = game.submitGuess("0707");
    expect(result).toMatchObject({ ok: true, hint: { exact: 4, misplaced: 0 } });
    expect(game.getState()).toMatchObject({ phase: "won", attemptsUsed: 2, revealedSecret: "0707" });
    expect(game.submitGuess("0000")).toMatchObject({ ok: false, error: "game_over" });
    expect(game.getState().attemptsUsed).toBe(2);
  });

  it("loses after the tenth wrong valid guess and only then reveals the secret", () => {
    const game = gameWithSecret("9876");
    for (let i = 0; i < 9; i += 1) {
      game.submitGuess("bad");
      game.submitGuess(`000${i}`);
      assertNoSecret(game.getState(), "9876");
    }
    expect(game.getState()).toMatchObject({ phase: "playing", attemptsRemaining: 1 });
    game.submitGuess("1111");
    expect(game.getState()).toMatchObject({ phase: "lost", attemptsUsed: 10, revealedSecret: "9876" });
    expect(game.submitGuess("9876")).toMatchObject({ ok: false, error: "game_over" });
  });

  it("restart creates a fresh game with cleared history", () => {
    const first = gameWithSecret("1234");
    first.submitGuess("5678");
    const next = createGame({ random: sequence(4321), createId: () => "game-2" });
    expect(next.getState()).toMatchObject({ gameId: "game-2", attemptsUsed: 0, history: [] });
    expect(next.submitGuess("4321")).toMatchObject({ ok: true, hint: { exact: 4 } });
    expect(first.getState().attemptsUsed).toBe(1);
  });

  it("exposes no secret on the game handle", () => {
    const game = gameWithSecret("2468");
    expect(Object.keys(game).sort()).toEqual(["getState", "submitGuess"]);
    expect(JSON.stringify(game)).not.toContain("2468");
  });

  it("never exposes the secret in public state before the end and never logs", () => {
    const logSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9999 }),
        fc.array(fc.oneof(code, fc.string({ maxLength: 6 })), { maxLength: 15 }),
        (n, inputs) => {
          const secret = String(n).padStart(4, "0");
          const game = createGame({ random: sequence(n), createId: () => "game-p" });
          for (const input of inputs) {
            if (input === secret) continue;
            const before = game.getState().attemptsRemaining;
            const result = game.submitGuess(input);
            const state = game.getState();
            if (!isValidGuess(input)) {
              expect(state.attemptsRemaining).toBe(before);
            }
            if (state.phase === "playing") assertNoSecret(state, secret);
            else expect(result.state.revealedSecret).toBe(secret);
          }
        },
      ),
      { numRuns: 200 },
    );
    for (const spy of logSpies) expect(spy).not.toHaveBeenCalled();
  });
});
