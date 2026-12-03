import { format } from "./format";
import {
  BOARD_IDS,
  COMMAND_NAMES,
  GENERIC_SYNTAX,
  KEYWORD_MAX_LENGTH,
  KEYWORD_MIN_LENGTH,
  QUESTION_MAX_LENGTH,
  QUESTION_MIN_LENGTH,
  asciiUpper,
  codePointLength,
  helpFor,
  isBoardId,
  isCommandName,
  trimOuter,
  type BoardId,
  type Command,
  type CommandError,
  type CommandErrorCode,
  type CommandName,
  type ParseResult,
} from "./model";

/** Command name, then one or more spaces or tabs, then the raw argument. */
const SPLIT = /^([^ \t]+)(?:[ \t]+([\s\S]*))?$/;

/** Tokens longer than this are not compared for suggestions. */
const MAX_SUGGESTION_TOKEN = 32;
const MAX_COMMAND_DISTANCE = 2;
const MAX_BOARD_DISTANCE = 3;

/**
 * Parse terminal input into a command. Empty or whitespace-only input returns
 * an EMPTY_INPUT error and must not be executed.
 */
export function parse(input: string): ParseResult {
  const trimmed = trimOuter(input);
  if (trimmed === "") {
    return fail(input, "EMPTY_INPUT", "Enter a command. Type HELP to list commands.", GENERIC_SYNTAX, "HELP");
  }

  const match = SPLIT.exec(trimmed);
  const rawName = match?.[1] ?? trimmed;
  const rest = trimOuter(match?.[2] ?? "");
  const name = asciiUpper(rawName);

  if (!isCommandName(name)) {
    return fail(
      input,
      "UNKNOWN_COMMAND",
      "Unknown command. Type HELP to list commands.",
      GENERIC_SYNTAX,
      suggestCommand(name, rest),
    );
  }

  return parseArguments(input, name, rest);
}

function parseArguments(input: string, name: CommandName, rest: string): ParseResult {
  const syntax = helpFor(name).syntax;

  switch (name) {
    case "READ": {
      if (rest === "") {
        return fail(input, "MISSING_ARGUMENT", "READ needs a board ID.", syntax, helpFor(name).example);
      }
      const boardId = toBoardId(rest);
      if (boardId === null) {
        const near = suggestBoard(rest);
        return fail(input, "INVALID_ARGUMENT", "Unknown board ID.", syntax, near && `READ ${near}`);
      }
      return ok({ name, boardId });
    }
    case "POST": {
      if (rest === "") return ok({ name, boardId: null });
      const boardId = toBoardId(rest);
      if (boardId === null) {
        const near = suggestBoard(rest);
        return fail(input, "INVALID_ARGUMENT", "Unknown board ID.", syntax, near && `POST ${near}`);
      }
      return ok({ name, boardId });
    }
    case "SEARCH": {
      if (rest === "") {
        return fail(input, "MISSING_ARGUMENT", "SEARCH needs a keyword.", syntax, helpFor(name).example);
      }
      const length = codePointLength(rest);
      if (length < KEYWORD_MIN_LENGTH || length > KEYWORD_MAX_LENGTH) {
        return fail(
          input,
          "INVALID_ARGUMENT",
          `Keyword must be ${KEYWORD_MIN_LENGTH}-${KEYWORD_MAX_LENGTH} characters.`,
          syntax,
          null,
        );
      }
      return ok({ name, keyword: rest });
    }
    case "SYSOP": {
      if (rest === "") {
        return fail(input, "MISSING_ARGUMENT", "SYSOP needs a question.", syntax, helpFor(name).example);
      }
      if (codePointLength(rest) > QUESTION_MAX_LENGTH) {
        return fail(
          input,
          "INVALID_ARGUMENT",
          `Question must be ${QUESTION_MIN_LENGTH}-${QUESTION_MAX_LENGTH} characters.`,
          syntax,
          null,
        );
      }
      return ok({ name, question: rest });
    }
    default: {
      if (rest !== "") {
        return fail(input, "UNEXPECTED_ARGUMENT", `${name} takes no arguments.`, syntax, name);
      }
      return ok({ name });
    }
  }
}

/** Board IDs are a single token and accepted case-insensitively. */
function toBoardId(rest: string): BoardId | null {
  const upper = asciiUpper(rest);
  return isBoardId(upper) ? upper : null;
}

function suggestCommand(name: string, rest: string): string | null {
  const near = closest(name, COMMAND_NAMES, MAX_COMMAND_DISTANCE);
  if (near === null) return null;
  if (rest !== "") {
    const corrected = parse(`${near} ${rest}`);
    if (corrected.ok) return format(corrected.command);
  }
  return helpFor(near).syntax;
}

function suggestBoard(token: string): BoardId | null {
  const upper = asciiUpper(token);
  const prefixed = BOARD_IDS.filter((id) => upper.length >= 2 && id.startsWith(upper));
  if (prefixed.length === 1) return prefixed[0] ?? null;
  return closest(upper, BOARD_IDS, MAX_BOARD_DISTANCE);
}

/** Closest candidate within maxDistance; ties resolve to the earliest candidate. */
function closest<T extends string>(token: string, candidates: readonly T[], maxDistance: number): T | null {
  if (token.length === 0 || token.length > MAX_SUGGESTION_TOKEN) return null;
  let best: T | null = null;
  let bestDistance = maxDistance + 1;
  for (const candidate of candidates) {
    const d = editDistance(token, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/** Levenshtein distance over UTF-16 code units; inputs are short ASCII-ish tokens. */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function ok(command: Command): ParseResult {
  return { ok: true, command };
}

function fail(
  input: string,
  code: CommandErrorCode,
  message: string,
  syntax: string,
  suggestion: string | null,
): ParseResult {
  const error: CommandError = { code, message, syntax, suggestion, input };
  return { ok: false, error };
}
