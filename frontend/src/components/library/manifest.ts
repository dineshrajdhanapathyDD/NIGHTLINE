/**
 * Curated file library manifest parser and integrity check (design 13.5;
 * Requirements 12.1, 12.2, 12.5).
 *
 * The bundled `sample-data/library/manifest.json` is the allowlist. The parser
 * mirrors the rules in `sample-data/library/manifest.mjs` (keep them in sync):
 * schema version 1, slug-only file IDs, an `href` derived from the ID (never a
 * path or URL taken from data), an allowlisted content type, and a plain
 * `.txt` download name. Anything else rejects the whole manifest.
 */

export const LIBRARY_SCHEMA_VERSION = 1;
export const MAX_FILE_BYTES = 16 * 1024;
export const CONTENT_TYPES: readonly string[] = ["text/plain; charset=utf-8"];
export const CATEGORIES = ["guide", "reference", "history", "art", "games"] as const;
export type LibraryCategory = (typeof CATEGORIES)[number];

const FILE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOWNLOAD_NAME = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*\.txt$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FIELDS = [
  "fileId",
  "name",
  "description",
  "category",
  "format",
  "contentType",
  "byteSize",
  "sha256",
  "downloadName",
  "href",
] as const;
const TEXT_LIMITS = { name: 80, description: 300, format: 40 } as const;

export interface LibraryFile {
  readonly fileId: string;
  readonly name: string;
  readonly description: string;
  readonly category: LibraryCategory;
  readonly format: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly downloadName: string;
  readonly href: string;
}

export class ManifestError extends Error {
  override readonly name = "ManifestError";
}

/** The only path a file may be served from, derived from its validated ID. */
export function servedPath(fileId: string): string {
  return `/library/${fileId}.txt`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(raw: unknown, index: number): LibraryFile {
  const at = `files[${index}]`;
  if (!isRecord(raw)) throw new ManifestError(`${at} must be an object.`);
  const keys = Object.keys(raw).sort();
  if (keys.join() !== [...FIELDS].sort().join()) throw new ManifestError(`${at} has missing or unknown fields.`);

  const { fileId, category, contentType, byteSize, sha256, downloadName, href } = raw;
  if (typeof fileId !== "string" || fileId.length > 64 || !FILE_ID.test(fileId)) {
    throw new ManifestError(`${at}.fileId must be a lowercase slug.`);
  }
  const text: Record<keyof typeof TEXT_LIMITS, string> = { name: "", description: "", format: "" };
  for (const field of Object.keys(TEXT_LIMITS) as (keyof typeof TEXT_LIMITS)[]) {
    const value = raw[field];
    if (typeof value !== "string" || value.trim() !== value || value.length < 3 || value.length > TEXT_LIMITS[field]) {
      throw new ManifestError(`${fileId}.${field} is invalid.`);
    }
    text[field] = value;
  }
  if (typeof category !== "string" || !(CATEGORIES as readonly string[]).includes(category)) {
    throw new ManifestError(`${fileId}.category is not allowed.`);
  }
  if (typeof contentType !== "string" || !CONTENT_TYPES.includes(contentType)) {
    throw new ManifestError(`${fileId}.contentType is not allowed.`);
  }
  if (typeof byteSize !== "number" || !Number.isInteger(byteSize) || byteSize < 1 || byteSize >= MAX_FILE_BYTES) {
    throw new ManifestError(`${fileId}.byteSize is invalid.`);
  }
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new ManifestError(`${fileId}.sha256 is invalid.`);
  if (typeof downloadName !== "string" || downloadName.length > 64 || !DOWNLOAD_NAME.test(downloadName)) {
    throw new ManifestError(`${fileId}.downloadName is invalid.`);
  }
  if (href !== servedPath(fileId)) throw new ManifestError(`${fileId}.href must be ${servedPath(fileId)}.`);

  return {
    fileId,
    ...text,
    category: category as LibraryCategory,
    contentType,
    byteSize,
    sha256,
    downloadName,
    href,
  };
}

/** Validates the manifest; throws `ManifestError` on the first problem. An empty file list is valid. */
export function parseLibraryManifest(raw: unknown): readonly LibraryFile[] {
  if (!isRecord(raw)) throw new ManifestError("Manifest must be an object.");
  if (raw.schemaVersion !== LIBRARY_SCHEMA_VERSION) throw new ManifestError("Unsupported manifest schema version.");
  if (!Array.isArray(raw.files)) throw new ManifestError("Manifest files must be an array.");
  const files = raw.files.map(parseEntry);
  const ids = new Set(files.map((file) => file.fileId));
  const names = new Set(files.map((file) => file.downloadName));
  if (ids.size !== files.length) throw new ManifestError("Manifest has duplicate file IDs.");
  if (names.size !== files.length) throw new ManifestError("Manifest has duplicate download names.");
  return files;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type DigestLike = (bytes: ArrayBuffer) => Promise<ArrayBuffer>;

/** SHA-256 through Web Crypto. Rejects when `crypto.subtle` is missing (non-secure context). */
export const sha256Digest: DigestLike = (bytes) => {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) return Promise.reject(new Error("Web Crypto is unavailable."));
  return subtle.digest("SHA-256", bytes);
};

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * True only when the served bytes have exactly the manifest's length and
 * SHA-256. Any fetch failure, non-2xx status, or mismatch is false; the caller
 * then labels the file `UNAVAILABLE`. Abort errors propagate.
 */
export async function verifyLibraryFile(
  file: LibraryFile,
  options: { readonly fetchFile: FetchLike; readonly digest?: DigestLike; readonly signal?: AbortSignal },
): Promise<boolean> {
  const { fetchFile, digest = sha256Digest, signal } = options;
  let bytes: ArrayBuffer;
  try {
    const response = await fetchFile(file.href, { credentials: "omit", cache: "no-store", signal });
    if (!response.ok) return false;
    bytes = await response.arrayBuffer();
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
  if (bytes.byteLength !== file.byteSize) return false;
  try {
    return toHex(await digest(bytes)) === file.sha256;
  } catch {
    return false;
  }
}

/** "2.3 KiB" style size for display; the exact byte count is shown alongside. */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function exactBytes(bytes: number): string {
  return `${bytes.toLocaleString("en-US")} ${bytes === 1 ? "byte" : "bytes"}`;
}
