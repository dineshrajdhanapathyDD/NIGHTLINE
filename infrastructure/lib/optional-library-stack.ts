// Optional P2 curated file library (design 1.2, 2.1, 14.1; requirements 12.2-12.4).
//
// Serving approach: the allowlisted files are static assets of the frontend
// build, served by Amplify Hosting at `/library/<fileId>.txt`, with
// `/library/manifest.json` next to them. No separate AWS resource is needed,
// so there is no `optional-library` stack, no S3 bucket, no Lambda, and no
// IAM grant. This module is a construct (with no CloudFormation resources of
// its own) that, only when `-c fileLibraryEnabled=true`:
//
//   * adds a preBuild command to the Amplify build spec that runs
//     `sample-data/library/manifest.mjs --copy public/library`; the script
//     fails the build if any size or hash differs from the manifest, then
//     copies exactly the manifest entries into Vite's public directory;
//   * adds one custom-header rule per file: the declared Content-Type,
//     `Content-Disposition: attachment; filename="<downloadName>"`, and
//     `X-Content-Type-Options: nosniff`;
//   * sets VITE_FILE_LIBRARY_ENABLED=true on the branch.
//
// With the flag false the construct is never created and the frontend
// template is byte-for-byte what it was before the library existed.
//
// There is no upload or write path: files come only from the repository at
// build time. Paths are derived from validated file IDs, never from input.
// `.txt` and `.json` are excluded from the SPA rewrite, so `/library/<id>.txt`
// is served as a file and an unlisted `/library/<x>.txt` is a 404.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CfnApp, CfnBranch } from "aws-cdk-lib/aws-amplify";
import { Construct } from "constructs";
import { ConfigError } from "./config.js";
import { infrastructureRoot } from "./lambda-bundling.js";

export const LIBRARY_URL_PREFIX = "/library/";
/** Repository-relative library directory; the Amplify build runs in `frontend/`. */
export const LIBRARY_SOURCE = "sample-data/library";
export const LIBRARY_COPY_COMMAND = `node ../${LIBRARY_SOURCE}/manifest.mjs --copy public/library`;

const FILE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOWNLOAD_NAME = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*\.txt$/;
const CONTENT_TYPES = new Set(["text/plain; charset=utf-8"]);
const MAX_FILE_BYTES = 16 * 1024;

export interface LibraryEntry {
  readonly fileId: string;
  readonly contentType: string;
  readonly downloadName: string;
  readonly byteSize: number;
  readonly sha256: string;
}

export interface HeaderRule {
  readonly pattern: string;
  readonly headers: ReadonlyArray<{ key: string; value: string }>;
}

export function defaultLibraryDir(): string {
  return join(dirname(infrastructureRoot()), LIBRARY_SOURCE);
}

/**
 * Read and validate the manifest, and check every file's size and hash, so
 * synth fails on a stale or unsafe manifest (the build check repeats this).
 */
export function loadLibraryManifest(dir: string = defaultLibraryDir()): LibraryEntry[] {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) throw new ConfigError(`fileLibraryEnabled=true but ${LIBRARY_SOURCE}/manifest.json is missing`);
  const raw = JSON.parse(readFileSync(path, "utf8")) as { files?: unknown };
  if (!Array.isArray(raw.files) || raw.files.length === 0) throw new ConfigError("library manifest has no files");
  const ids = new Set<string>();
  return raw.files.map((value: unknown) => {
    const e = value as Partial<LibraryEntry>;
    const fail = (why: string): never => { throw new ConfigError(`library manifest: ${why}`); };
    if (typeof e.fileId !== "string" || e.fileId.length > 64 || !FILE_ID.test(e.fileId)) fail("invalid fileId");
    const fileId = e.fileId as string;
    if (ids.has(fileId)) fail(`duplicate fileId ${fileId}`);
    ids.add(fileId);
    if (typeof e.contentType !== "string" || !CONTENT_TYPES.has(e.contentType)) fail(`${fileId}: contentType not allowed`);
    if (typeof e.downloadName !== "string" || e.downloadName.length > 64 || !DOWNLOAD_NAME.test(e.downloadName)) {
      fail(`${fileId}: invalid downloadName`);
    }
    const bytes = readFileSync(join(dir, "files", `${fileId}.txt`));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length >= MAX_FILE_BYTES) fail(`${fileId}: file too large`);
    if (e.byteSize !== bytes.length || e.sha256 !== sha256) fail(`${fileId}: byteSize or sha256 out of date`);
    return { fileId, contentType: e.contentType as string, downloadName: e.downloadName as string,
      byteSize: bytes.length, sha256 };
  });
}

/** One exact-path header rule per allowlisted file. */
export function libraryHeaderRules(entries: readonly LibraryEntry[]): HeaderRule[] {
  return entries.map((e) => ({
    pattern: `${LIBRARY_URL_PREFIX}${e.fileId}.txt`,
    headers: [
      { key: "Content-Type", value: e.contentType },
      { key: "Content-Disposition", value: `attachment; filename="${e.downloadName}"` },
      { key: "X-Content-Type-Options", value: "nosniff" },
    ],
  }));
}

export interface OptionalLibraryProps {
  readonly app: CfnApp;
  readonly branch: CfnBranch;
  /** Renders the app's custom-headers YAML with extra rules appended after `**`. */
  readonly renderHeaders: (extra: readonly HeaderRule[]) => string;
  /** Renders the build spec with extra preBuild commands before `npm ci`. */
  readonly renderBuildSpec: (preBuild: readonly string[]) => string;
  /** Library directory; defaults to the repository's `sample-data/library`. */
  readonly libraryDir?: string;
}

/** Adds the library's build step, download headers, and UI flag to the Amplify app. Creates no resources. */
export class OptionalLibrary extends Construct {
  readonly entries: readonly LibraryEntry[];

  constructor(scope: Construct, id: string, props: OptionalLibraryProps) {
    super(scope, id);
    this.entries = loadLibraryManifest(props.libraryDir);
    props.app.customHeaders = props.renderHeaders(libraryHeaderRules(this.entries));
    props.app.buildSpec = props.renderBuildSpec([LIBRARY_COPY_COMMAND]);
    const vars = (props.branch.environmentVariables ?? []) as Array<{ name: string; value: string }>;
    props.branch.environmentVariables = vars.map((v) =>
      v.name === "VITE_FILE_LIBRARY_ENABLED" ? { name: v.name, value: "true" } : v);
  }
}
