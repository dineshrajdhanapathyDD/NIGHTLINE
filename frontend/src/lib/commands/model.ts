/**
 * Command grammar model shared by the parser and formatter (design 13.3).
 * Pure TypeScript: no React, DOM, or network imports.
 */

export const BOARD_IDS = [
  "TECH_TALK",
  "CLOUD_LAB",
  "AI_FRONTIER",
  "RETRO_CORNER",
  "COMMUNITY",
] as const;

export type BoardId = (typeof BOARD_IDS)[number];

export const COMMAND_NAMES = [
  "HELP",
  "BOARDS",
  "READ",
  "POST",
  "SEARCH",
  "SYSOP",
  "PROFILE",
  "STATUS",
  "GAME",
  "LOGOUT",
  "CLEAR",
] as const;

export type CommandName = (typeof COMMAND_NAMES)[number];

/** Argument limits, counted in Unicode code points after trimming. */
export const KEYWORD_MIN_LENGTH = 2;
export const KEYWORD_MAX_LENGTH = 100;
export const QUESTION_MIN_LENGTH = 1;
export const QUESTION_MAX_LENGTH = 1000;

export type Command =
  | { readonly name: "HELP" }
  | { readonly name: "BOARDS" }
  | { readonly name: "READ"; readonly boardId: BoardId }
  | { readonly name: "POST"; readonly boardId: BoardId | null }
  | { readonly name: "SEARCH"; readonly keyword: string }
  | { readonly name: "SYSOP"; readonly question: string }
  | { readonly name: "PROFILE" }
  | { readonly name: "STATUS" }
  | { readonly name: "GAME" }
  | { readonly name: "LOGOUT" }
  | { readonly name: "CLEAR" };

export type CommandErrorCode =
  | "EMPTY_INPUT"
  | "UNKNOWN_COMMAND"
  | "MISSING_ARGUMENT"
  | "INVALID_ARGUMENT"
  | "UNEXPECTED_ARGUMENT";

export interface CommandError {
  readonly code: CommandErrorCode;
  /** Safe, fixed explanation. Never echoes the raw input. */
  readonly message: string;
  /** Expected syntax for the command, or the generic form when the command is unknown. */
  readonly syntax: string;
  /** Closest supported canonical input or command syntax, when one exists. */
  readonly suggestion: string | null;
  /** The original input, unchanged, so the terminal can preserve it. */
  readonly input: string;
}

export type ParseResult =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly error: CommandError };

export type Priority = "P0" | "P1";

export interface CommandHelp {
  readonly name: CommandName;
  readonly syntax: string;
  readonly summary: string;
  readonly example: string;
  readonly priority: Priority;
  /** Priority-dependent availability note for HELP, or null when always available. */
  readonly availability: string | null;
}

export const GENERIC_SYNTAX = "COMMAND [ARGUMENT]";

const BOARD_LIST = BOARD_IDS.join(" | ");

/** HELP metadata in display order; one entry per supported command. */
export const COMMAND_HELP: readonly CommandHelp[] = [
  {
    name: "HELP",
    syntax: "HELP",
    summary: "List every command with syntax and an example.",
    example: "HELP",
    priority: "P0",
    availability: null,
  },
  {
    name: "BOARDS",
    syntax: "BOARDS",
    summary: "List the five message boards.",
    example: "BOARDS",
    priority: "P0",
    availability: null,
  },
  {
    name: "READ",
    syntax: `READ <${BOARD_LIST}>`,
    summary: "Open a board and its recent discussions.",
    example: "READ TECH_TALK",
    priority: "P0",
    availability: null,
  },
  {
    name: "POST",
    syntax: `POST [${BOARD_LIST}]`,
    summary: "Compose a new post, optionally on a chosen board.",
    example: "POST CLOUD_LAB",
    priority: "P0",
    availability: null,
  },
  {
    name: "SEARCH",
    syntax: `SEARCH <keyword, ${KEYWORD_MIN_LENGTH}-${KEYWORD_MAX_LENGTH} characters>`,
    summary: "Search posts and replies across all boards.",
    example: "SEARCH serverless",
    priority: "P0",
    availability: null,
  },
  {
    name: "SYSOP",
    syntax: `SYSOP <question, ${QUESTION_MIN_LENGTH}-${QUESTION_MAX_LENGTH} characters>`,
    summary: "Ask the AI Sysop about current discussions.",
    example: "SYSOP What is trending on AI_FRONTIER?",
    priority: "P0",
    availability: null,
  },
  {
    name: "PROFILE",
    syntax: "PROFILE",
    summary: "Show your handle, role, and session.",
    example: "PROFILE",
    priority: "P0",
    availability: null,
  },
  {
    name: "STATUS",
    syntax: "STATUS",
    summary: "Show verified system status.",
    example: "STATUS",
    priority: "P1",
    availability: "P1 feature: available when system status is enabled.",
  },
  {
    name: "GAME",
    syntax: "GAME",
    summary: "Play the NIGHTLINE CODEBREAKER door game.",
    example: "GAME",
    priority: "P1",
    availability: "P1 feature: available when the door game is enabled.",
  },
  {
    name: "LOGOUT",
    syntax: "LOGOUT",
    summary: "End your session and return to the connection screen.",
    example: "LOGOUT",
    priority: "P0",
    availability: null,
  },
  {
    name: "CLEAR",
    syntax: "CLEAR",
    summary: "Clear the visible transcript; history and data are kept.",
    example: "CLEAR",
    priority: "P0",
    availability: null,
  },
];

export function helpFor(name: CommandName): CommandHelp {
  const entry = COMMAND_HELP.find((h) => h.name === name);
  if (!entry) throw new Error(`Missing HELP metadata for ${name}`);
  return entry;
}

/** Outer whitespace the parser trims: spaces, tabs, and line breaks. */
const OUTER_WHITESPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

export function trimOuter(value: string): string {
  return value.replace(OUTER_WHITESPACE, "");
}

/** Length in Unicode code points, matching backend character counting. */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** ASCII-only uppercase so non-ASCII letters cannot fold into command names. */
export function asciiUpper(value: string): string {
  return value.replace(/[a-z]/g, (c) => c.toUpperCase());
}

export function isBoardId(value: string): value is BoardId {
  return (BOARD_IDS as readonly string[]).includes(value);
}

export function isCommandName(value: string): value is CommandName {
  return (COMMAND_NAMES as readonly string[]).includes(value);
}
