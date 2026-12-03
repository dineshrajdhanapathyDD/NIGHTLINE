/**
 * Input validation for Local_Mode, mirroring backend `models/validation.py`
 * (design 4.3, 7.3): trimmed code-point lengths, UUID-compatible public IDs,
 * the five board IDs, and the same page limits.
 */

import { BOARD_IDS, type BoardId } from "../api/schemas";
import { validationError } from "./errors";

export const HANDLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$/;
export const PUBLIC_ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const TITLE_MIN = 3;
export const TITLE_MAX = 120;
export const CONTENT_MIN = 1;
export const CONTENT_MAX = 5000;
export const KEYWORD_MIN = 2;
export const KEYWORD_MAX = 100;
export const QUESTION_MIN = 1;
export const QUESTION_MAX = 1000;
export const REASON_MIN = 10;
export const REASON_MAX = 500;

export interface PageLimit {
  readonly default: number;
  readonly maximum: number;
}

export const ROOTS_PAGE: PageLimit = { default: 20, maximum: 50 };
export const REPLIES_PAGE: PageLimit = { default: 50, maximum: 100 };
export const SEARCH_PAGE: PageLimit = { default: 20, maximum: 50 };
export const REPORTS_PAGE: PageLimit = { default: 20, maximum: 50 };

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function isBoardId(value: unknown): value is BoardId {
  return typeof value === "string" && (BOARD_IDS as readonly string[]).includes(value);
}

function trimmed(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== "string") throw validationError(field, "Must be a string.");
  const text = value.trim();
  const length = codePointLength(text);
  if (length < min || length > max) {
    throw validationError(field, `Must be ${min}-${max.toLocaleString("en-US")} characters after trimming.`);
  }
  return text;
}

export const validateTitle = (value: unknown): string => trimmed(value, "title", TITLE_MIN, TITLE_MAX);
export const validateContent = (value: unknown): string => trimmed(value, "content", CONTENT_MIN, CONTENT_MAX);
export const validateKeyword = (value: unknown): string => trimmed(value, "q", KEYWORD_MIN, KEYWORD_MAX);
export const validateQuestion = (value: unknown): string =>
  trimmed(value, "question", QUESTION_MIN, QUESTION_MAX);
export const validateReportReason = (value: unknown): string => trimmed(value, "reason", REASON_MIN, REASON_MAX);

export function validateHandle(value: unknown, field = "handle"): string {
  if (typeof value !== "string" || !HANDLE_PATTERN.test(value)) {
    throw validationError(field, "Use 3-20 characters: letters, digits, '_' or '-', starting with a letter or digit.");
  }
  return value;
}

export function validateBoardId(value: unknown, field = "boardId"): BoardId {
  if (!isBoardId(value)) throw validationError(field, `Must be one of: ${BOARD_IDS.join(", ")}.`);
  return value;
}

/** Returns the lower-cased public ID, as the backend does. */
export function validatePublicId(value: unknown, field = "postId"): string {
  if (typeof value !== "string" || !PUBLIC_ID_PATTERN.test(value)) {
    throw validationError(field, "Must be a valid identifier.");
  }
  return value.toLowerCase();
}

export function validatePageLimit(value: number | undefined, limits: PageLimit, field = "limit"): number {
  if (value === undefined) return limits.default;
  if (!Number.isSafeInteger(value) || value < 1 || value > limits.maximum) {
    throw validationError(field, `Must be an integer from 1 to ${limits.maximum}.`);
  }
  return value;
}
