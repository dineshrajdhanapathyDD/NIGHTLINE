/**
 * Property 1: Command grammar round trips.
 * **Validates: Requirements 3.1, 3.9**
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { format } from "./format";
import {
  BOARD_IDS,
  KEYWORD_MAX_LENGTH,
  KEYWORD_MIN_LENGTH,
  QUESTION_MAX_LENGTH,
  QUESTION_MIN_LENGTH,
  codePointLength,
  trimOuter,
  type Command,
} from "./model";
import { parse } from "./parse";

/** Canonical argument text: no outer whitespace, length within limits. */
function argument(min: number, max: number): fc.Arbitrary<string> {
  return fc
    .string({ unit: "binary", minLength: min, maxLength: max })
    .map(trimOuter)
    .filter((s) => {
      const n = codePointLength(s);
      return n >= min && n <= max;
    });
}

const boardId = fc.constantFrom(...BOARD_IDS);

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constantFrom<Command>(
    { name: "HELP" },
    { name: "BOARDS" },
    { name: "PROFILE" },
    { name: "STATUS" },
    { name: "GAME" },
    { name: "LOGOUT" },
    { name: "CLEAR" },
  ),
  boardId.map((id): Command => ({ name: "READ", boardId: id })),
  fc.option(boardId, { nil: null }).map((id): Command => ({ name: "POST", boardId: id })),
  argument(KEYWORD_MIN_LENGTH, KEYWORD_MAX_LENGTH).map((keyword): Command => ({ name: "SEARCH", keyword })),
  argument(QUESTION_MIN_LENGTH, QUESTION_MAX_LENGTH).map((question): Command => ({ name: "SYSOP", question })),
);

const separator = fc.stringMatching(/^[ \t]{1,3}$/);
const outer = fc.stringMatching(/^[ \t\r\n]{0,3}$/);

function randomCase(text: string): fc.Arbitrary<string> {
  return fc
    .array(fc.boolean(), { minLength: text.length, maxLength: text.length })
    .map((flags) => [...text].map((c, i) => (flags[i] ? c.toLowerCase() : c)).join(""));
}

/** Accepted token sequences: random name/board casing, separators, and outer whitespace. */
const acceptedInput: fc.Arbitrary<string> = fc
  .tuple(command, separator, outer, outer)
  .chain(([cmd, sep, lead, tail]) => {
    const canonical = format(cmd);
    const space = canonical.indexOf(" ");
    const name = space === -1 ? canonical : canonical.slice(0, space);
    const arg = space === -1 ? null : canonical.slice(space + 1);
    const isBoardArg = cmd.name === "READ" || cmd.name === "POST";
    return fc
      .tuple(randomCase(name), arg !== null && isBoardArg ? randomCase(arg) : fc.constant(arg))
      .map(([n, a]) => (a === null ? `${lead}${n}${tail}` : `${lead}${n}${sep}${a}${tail}`));
  });

describe("Property 1: command grammar round trips", () => {
  it("format then parse yields an equivalent command", () => {
    fc.assert(
      fc.property(command, (cmd) => {
        expect(parse(format(cmd))).toEqual({ ok: true, command: cmd });
      }),
      { numRuns: 500 },
    );
  });

  it("parse, format, parse is stable for accepted inputs", () => {
    fc.assert(
      fc.property(acceptedInput, (input) => {
        const first = parse(input);
        expect(first.ok).toBe(true);
        if (!first.ok) return;
        expect(parse(format(first.command))).toEqual(first);
      }),
      { numRuns: 500 },
    );
  });

  it("parse, format, parse is stable for arbitrary inputs that parse", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 120 }), (input) => {
        const first = parse(input);
        if (!first.ok) return;
        expect(parse(format(first.command))).toEqual(first);
      }),
      { numRuns: 500 },
    );
  });
});
