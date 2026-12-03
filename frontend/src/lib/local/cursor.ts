/**
 * Opaque Local_Mode page cursors: versioned, base64url-encoded JSON.
 *
 * Local cursors need no signature because the data never leaves the browser
 * profile, but they keep the backend's failure semantics: a malformed,
 * wrong-kind, wrong-scope, or unsupported-version cursor is a 400
 * `INVALID_CURSOR`, never a silent restart.
 */

import { localError } from "./errors";

export const LOCAL_CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 8192;

type CursorBody = Record<string, unknown>;

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("not base64url");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function encodeCursor(kind: string, scope: string, body: CursorBody): string {
  const cursor = toBase64Url(JSON.stringify({ v: LOCAL_CURSOR_VERSION, k: kind, s: scope, ...body }));
  if (cursor.length > MAX_CURSOR_LENGTH) throw new RangeError("Local cursor exceeds its size bound.");
  return cursor;
}

/** Decodes a cursor and verifies version, kind, and scope. Throws INVALID_CURSOR. */
export function decodeCursor(cursor: string, kind: string, scope: string): CursorBody {
  const invalid = () => localError("INVALID_CURSOR", { cursor: "Start again from the first page." });
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(cursor));
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid();
  const body = parsed as CursorBody;
  if (body.v !== LOCAL_CURSOR_VERSION || body.k !== kind || body.s !== scope) throw invalid();
  return body;
}

export function invalidCursor(): Error {
  return localError("INVALID_CURSOR", { cursor: "Start again from the first page." });
}
