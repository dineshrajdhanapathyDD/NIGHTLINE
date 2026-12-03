#!/usr/bin/env node
// NIGHTLINE curated file library: manifest checker and build-time copier
// (requirements 12.2, 12.4). Node standard library only.
//
//   node manifest.mjs                 check manifest.json against files/ (default)
//   node manifest.mjs --write         recompute byteSize and sha256 in manifest.json
//   node manifest.mjs --copy <dir>    check, then copy each file to <dir>/<fileId>.txt
//                                     plus <dir>/manifest.json (used by the Amplify build)
//   --root <dir>                      library directory (default: this script's directory)
//
// The allowlist is the manifest itself. File paths are derived from the
// validated fileId and never read from user input. The check fails (exit 1)
// when a field is invalid, a file is missing, an unlisted file exists, a file
// is 16 KiB or larger, contains CR or invalid UTF-8, or its size or hash
// differs from the manifest.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_FILE_BYTES = 16 * 1024;
export const FILE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const DOWNLOAD_NAME = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*\.txt$/;
export const CONTENT_TYPES = { "text/plain; charset=utf-8": "txt" };
export const CATEGORIES = ["guide", "reference", "history", "art", "games"];
const FIELDS = ["fileId", "name", "description", "category", "format", "contentType",
  "byteSize", "sha256", "downloadName", "href"];

export function servedPath(fileId) {
  return `/library/${fileId}.txt`;
}

export function digest(bytes) {
  return { byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Returns a list of problems; empty means the manifest matches the files exactly. */
export function checkLibrary(root) {
  const problems = [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  } catch (error) {
    return [`manifest.json unreadable: ${error.message}`];
  }
  if (manifest.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) return [...problems, "files must be a non-empty array"];

  const seen = new Set();
  const names = new Set();
  for (const [index, entry] of manifest.files.entries()) {
    const at = `files[${index}]`;
    if (entry === null || typeof entry !== "object") { problems.push(`${at} must be an object`); continue; }
    const keys = Object.keys(entry).sort();
    if (keys.join() !== [...FIELDS].sort().join()) problems.push(`${at} must have exactly: ${FIELDS.join(", ")}`);
    const { fileId, name, description, category, format, contentType, byteSize, sha256, downloadName, href } = entry;
    if (typeof fileId !== "string" || fileId.length > 64 || !FILE_ID.test(fileId)) { problems.push(`${at}.fileId invalid`); continue; }
    if (seen.has(fileId)) problems.push(`${at}.fileId duplicate "${fileId}"`);
    seen.add(fileId);
    for (const [field, value, max] of [["name", name, 80], ["description", description, 300], ["format", format, 40]]) {
      if (typeof value !== "string" || value.trim() !== value || value.length < 3 || value.length > max) {
        problems.push(`${fileId}.${field} must be a trimmed string of 3-${max} characters`);
      }
    }
    if (!CATEGORIES.includes(category)) problems.push(`${fileId}.category must be one of ${CATEGORIES.join(", ")}`);
    if (!Object.hasOwn(CONTENT_TYPES, contentType)) problems.push(`${fileId}.contentType not allowed`);
    if (typeof downloadName !== "string" || downloadName.length > 64 || !DOWNLOAD_NAME.test(downloadName)) {
      problems.push(`${fileId}.downloadName invalid`);
    } else if (names.has(downloadName)) {
      problems.push(`${fileId}.downloadName duplicate`);
    }
    names.add(downloadName);
    if (href !== servedPath(fileId)) problems.push(`${fileId}.href must be ${servedPath(fileId)}`);

    const file = join(root, "files", `${fileId}.txt`);
    if (!existsSync(file)) { problems.push(`${fileId}: files/${fileId}.txt is missing`); continue; }
    const bytes = readFileSync(file);
    const actual = digest(bytes);
    if (actual.byteSize >= MAX_FILE_BYTES) problems.push(`${fileId}: ${actual.byteSize} bytes, must be under ${MAX_FILE_BYTES}`);
    if (bytes.includes(0x0d)) problems.push(`${fileId}: contains CR; library files use LF line endings`);
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { problems.push(`${fileId}: not valid UTF-8`); }
    if (byteSize !== actual.byteSize) problems.push(`${fileId}: byteSize ${byteSize} != actual ${actual.byteSize}`);
    if (sha256 !== actual.sha256) problems.push(`${fileId}: sha256 out of date`);
  }

  const filesDir = join(root, "files");
  const present = existsSync(filesDir) ? readdirSync(filesDir) : [];
  for (const entry of present) {
    if (!seen.has(entry.replace(/\.txt$/, "")) || !entry.endsWith(".txt")) problems.push(`files/${entry} is not in the manifest`);
  }
  return problems;
}

function rewrite(root) {
  const path = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  for (const entry of manifest.files) {
    if (typeof entry.fileId !== "string" || !FILE_ID.test(entry.fileId)) throw new Error("invalid fileId");
    Object.assign(entry, digest(readFileSync(join(root, "files", `${entry.fileId}.txt`))));
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function copyTo(root, target) {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  mkdirSync(target, { recursive: true });
  for (const { fileId } of manifest.files) copyFileSync(join(root, "files", `${fileId}.txt`), join(target, `${fileId}.txt`));
  copyFileSync(join(root, "manifest.json"), join(target, "manifest.json"));
}

function main(argv) {
  let root = dirname(fileURLToPath(import.meta.url));
  let write = false;
  let copy;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") continue;
    if (arg === "--write") write = true;
    else if (arg === "--root" && argv[i + 1]) root = resolve(argv[++i]);
    else if (arg === "--copy" && argv[i + 1]) copy = resolve(argv[++i]);
    else { console.error(`unknown argument: ${arg}`); return 2; }
  }
  if (write) rewrite(root);
  const problems = checkLibrary(root);
  if (problems.length > 0) {
    console.error(`library manifest check FAILED:\n  - ${problems.join("\n  - ")}`);
    return 1;
  }
  if (copy) copyTo(root, copy);
  console.log(`library manifest OK${write ? " (rewritten)" : ""}${copy ? `; copied to ${copy}` : ""}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
