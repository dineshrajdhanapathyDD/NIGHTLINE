import type { SysopChatInput } from "../../lib/api/client";
import { BOARD_IDS, type BoardId } from "../../lib/api/schemas";
import { codePointLength, QUESTION_MAX_LENGTH, QUESTION_MIN_LENGTH, trimOuter } from "../../lib/commands/model";

/**
 * Client-side Sysop shortcuts. Each one is a preset for a question the
 * backend already answers through `POST /sysop/chat` (any 1-1,000 character
 * question); none adds an endpoint. HELP and CLEAR never send a request.
 */

/** Display names of the five fixed boards (same values as `sample-data/boards.json`). */
export const BOARD_NAMES: Readonly<Record<BoardId, string>> = {
  TECH_TALK: "Tech Talk",
  CLOUD_LAB: "Cloud Lab",
  AI_FRONTIER: "AI Frontier",
  RETRO_CORNER: "Retro Corner",
  COMMUNITY: "Community",
};

export const TRENDING_QUESTION = "What is everyone discussing today?";
export const QUESTION_ERROR = `Enter a question of ${QUESTION_MIN_LENGTH}-${QUESTION_MAX_LENGTH} characters.`;

export function summarizeQuestion(boardId: BoardId): string {
  return `Summarize the latest ${BOARD_NAMES[boardId]} discussions`;
}

export function findQuestion(topic: string): string {
  return `Find discussions about ${topic}`;
}

export interface ShortcutHelp {
  readonly syntax: string;
  readonly summary: string;
}

export const SHORTCUT_HELP: readonly ShortcutHelp[] = [
  { syntax: "HELP", summary: "List these shortcuts. Sends nothing." },
  { syntax: "TRENDING", summary: `Ask "${TRENDING_QUESTION}"` },
  { syntax: "SUMMARIZE <BOARD_ID>", summary: `Ask for the latest discussions on one board (${BOARD_IDS.join(", ")}).` },
  { syntax: "FIND <topic>", summary: 'Ask "Find discussions about <topic>".' },
  { syntax: "CLEAR", summary: "Clear this transcript. Sends nothing." },
];

export interface ShortcutChip {
  /** Raw input the chip runs, exactly as if typed. */
  readonly input: string;
  /** What it does: the question it sends, or the local action. */
  readonly hint: string;
  /** True when the chip sends a Sysop request. */
  readonly sends: boolean;
}

export const SHORTCUT_CHIPS: readonly ShortcutChip[] = [
  { input: "HELP", hint: "list shortcuts", sends: false },
  { input: "TRENDING", hint: TRENDING_QUESTION, sends: true },
  { input: "SUMMARIZE CLOUD_LAB", hint: summarizeQuestion("CLOUD_LAB"), sends: true },
  { input: "FIND serverless", hint: findQuestion("serverless"), sends: true },
  { input: "CLEAR", hint: "clear transcript", sends: false },
];

export type SysopCommand =
  | { readonly kind: "help" }
  | { readonly kind: "clear" }
  | { readonly kind: "ask"; readonly input: SysopChatInput }
  | { readonly kind: "error"; readonly message: string };

/** Returns the trimmed question, or null when it is outside 1-1,000 characters. */
export function validSysopQuestion(raw: string): string | null {
  const question = trimOuter(raw);
  const length = codePointLength(question);
  return length < QUESTION_MIN_LENGTH || length > QUESTION_MAX_LENGTH ? null : question;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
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

function normalizeBoardToken(value: string): string {
  return value.trim().toUpperCase().replace(/[\s-]+/g, "_");
}

/** Exact board ID or display name (any case; spaces and hyphens count as `_`). */
export function matchBoard(value: string): BoardId | null {
  const token = normalizeBoardToken(value);
  return BOARD_IDS.find((id) => id === token || normalizeBoardToken(BOARD_NAMES[id]) === token) ?? null;
}

/** Closest board ID for a typo, or null when nothing is reasonably close. */
export function closestBoard(value: string): BoardId | null {
  const token = normalizeBoardToken(value);
  if (token === "") return null;
  let best: { id: BoardId; distance: number } | null = null;
  for (const id of BOARD_IDS) {
    const distance = Math.min(editDistance(token, id), editDistance(token, normalizeBoardToken(BOARD_NAMES[id])));
    if (best === null || distance < best.distance) best = { id, distance };
  }
  if (best === null) return null;
  return best.distance <= Math.max(2, Math.floor(token.length / 3)) ? best.id : null;
}

function isUpper(word: string): boolean {
  return word === word.toUpperCase();
}

function preview(value: string): string {
  return Array.from(value).length > 40 ? `${Array.from(value).slice(0, 40).join("")}...` : value;
}

function ask(question: string, boardId?: BoardId): SysopCommand {
  const valid = validSysopQuestion(question);
  if (valid === null) return { kind: "error", message: QUESTION_ERROR };
  return { kind: "ask", input: boardId === undefined ? { question: valid } : { question: valid, boardId } };
}

/**
 * Parses one line of Sysop input. Shortcut keywords are case-insensitive when
 * the line has the shortcut's exact shape (`find modems`, `summarize cloud lab`).
 * Longer free text that merely starts with "Summarize" or "Find" is sent as
 * typed, unless the keyword is written in capitals (`FIND old modems`).
 */
export function parseSysopInput(raw: string): SysopCommand {
  const text = trimOuter(raw);
  if (text === "") return { kind: "error", message: QUESTION_ERROR };
  const words = text.split(/\s+/);
  const keyword = words[0] ?? "";
  const upper = keyword.toUpperCase();
  const rest = text.slice(keyword.length).trim();
  const restIsOneWord = rest !== "" && !/\s/.test(rest);

  if (keyword.startsWith("/")) {
    return { kind: "error", message: `Unknown command ${preview(keyword)}. Type HELP to list the Sysop shortcuts.` };
  }
  if (words.length === 1) {
    if (upper === "HELP") return { kind: "help" };
    if (upper === "CLEAR") return { kind: "clear" };
    if (upper === "TRENDING") return ask(TRENDING_QUESTION);
    if (upper === "FIND") return { kind: "error", message: "FIND needs a topic, for example FIND serverless." };
    if (upper === "SUMMARIZE") {
      return { kind: "error", message: `SUMMARIZE needs a board ID: ${BOARD_IDS.join(", ")}.` };
    }
  }
  if (upper === "SUMMARIZE") {
    const board = matchBoard(rest);
    if (board !== null) return ask(summarizeQuestion(board), board);
    if (restIsOneWord || isUpper(keyword)) {
      const suggestion = closestBoard(rest);
      return {
        kind: "error",
        message:
          suggestion === null
            ? `Unknown board ${preview(rest)}. Use one of: ${BOARD_IDS.join(", ")}.`
            : `Unknown board ${preview(rest)}. Did you mean SUMMARIZE ${suggestion}?`,
      };
    }
  }
  if (upper === "FIND" && (restIsOneWord || isUpper(keyword))) return ask(findQuestion(rest));
  return ask(text);
}
