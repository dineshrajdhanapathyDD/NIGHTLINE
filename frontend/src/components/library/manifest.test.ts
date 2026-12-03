import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import manifestJson from "../../../../sample-data/library/manifest.json";
import {
  exactBytes,
  humanSize,
  ManifestError,
  parseLibraryManifest,
  verifyLibraryFile,
  type FetchLike,
  type LibraryFile,
} from "./manifest";

const FILES_DIR = join(process.cwd(), "..", "sample-data", "library", "files");

function bytesOf(fileId: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(join(FILES_DIR, `${fileId}.txt`)));
}

const files = parseLibraryManifest(manifestJson);
const first = files[0] as LibraryFile;
const firstRaw = manifestJson.files[0] as Record<string, unknown>;

function withEntry(patch: Record<string, unknown>, drop?: string): unknown {
  const entry: Record<string, unknown> = { ...firstRaw, ...patch };
  if (drop !== undefined) delete entry[drop];
  return { schemaVersion: 1, files: [entry] };
}

describe("parseLibraryManifest", () => {
  it("accepts the bundled manifest with every href derived from the file ID", () => {
    expect(files).toHaveLength(manifestJson.files.length);
    for (const file of files) expect(file.href).toBe(`/library/${file.fileId}.txt`);
  });

  it("accepts an empty file list", () => {
    expect(parseLibraryManifest({ schemaVersion: 1, files: [] })).toEqual([]);
  });

  it.each([
    ["unknown schema version", { schemaVersion: 2, files: [] }],
    ["missing schema version", { files: [] }],
    ["non-object manifest", [1]],
    ["non-array files", { schemaVersion: 1, files: {} }],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseLibraryManifest(raw)).toThrow(ManifestError);
  });

  it.each([
    ["path traversal ID", { fileId: "../secrets" }],
    ["slash in ID", { fileId: "docs/guide", href: "/library/docs/guide.txt" }],
    ["backslash in ID", { fileId: "docs\\guide" }],
    ["uppercase ID", { fileId: "Guide" }],
    ["absolute URL href", { href: "https://evil.example/x.txt" }],
    ["href to another path", { href: "/etc/passwd" }],
    ["href not matching the ID", { href: "/library/command-quick-reference.txt" }],
    ["HTML content type", { contentType: "text/html" }],
    ["content type without charset", { contentType: "text/plain" }],
    ["path-like download name", { downloadName: "../guide.txt" }],
    ["executable download name", { downloadName: "guide.exe" }],
    ["unknown category", { category: "warez" }],
    ["non-integer size", { byteSize: 12.5 }],
    ["oversized file", { byteSize: 16 * 1024 }],
    ["malformed hash", { sha256: "abc" }],
    ["unknown field", { url: "https://evil.example" }],
  ])("rejects an entry with %s", (_label, patch) => {
    expect(() => parseLibraryManifest(withEntry(patch))).toThrow(ManifestError);
  });

  it("rejects a missing field and duplicate IDs", () => {
    expect(() => parseLibraryManifest(withEntry({}, "sha256"))).toThrow(ManifestError);
    expect(() => parseLibraryManifest({ schemaVersion: 1, files: [firstRaw, firstRaw] })).toThrow(ManifestError);
  });
});

describe("verifyLibraryFile", () => {
  const serve =
    (body: BodyInit | null, status = 200): FetchLike =>
    () =>
      Promise.resolve(new Response(body, { status }));

  it("accepts the real file using Web Crypto SHA-256", async () => {
    await expect(verifyLibraryFile(first, { fetchFile: serve(bytesOf(first.fileId)) })).resolves.toBe(true);
  });

  it("rejects a hash mismatch with the same length", async () => {
    const bytes = bytesOf(first.fileId);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    await expect(verifyLibraryFile(first, { fetchFile: serve(bytes) })).resolves.toBe(false);
  });

  it("rejects a size mismatch, a 404, and a network failure", async () => {
    const bytes = bytesOf(first.fileId);
    await expect(verifyLibraryFile(first, { fetchFile: serve(bytes.slice(1)) })).resolves.toBe(false);
    await expect(verifyLibraryFile(first, { fetchFile: serve(bytes, 404) })).resolves.toBe(false);
    await expect(verifyLibraryFile(first, { fetchFile: () => Promise.reject(new TypeError("offline")) })).resolves.toBe(
      false,
    );
  });

  it("requests only the manifest href without credentials", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetchFile: FetchLike = (input, init) => {
      calls.push([input, init]);
      return Promise.resolve(new Response(bytesOf(first.fileId)));
    };
    await verifyLibraryFile(first, { fetchFile });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(first.href);
    expect(calls[0]?.[1]?.credentials).toBe("omit");
  });

  it("treats a missing Web Crypto implementation as a failed check", async () => {
    const digest = () => Promise.reject(new Error("no subtle"));
    await expect(verifyLibraryFile(first, { fetchFile: serve(bytesOf(first.fileId)), digest })).resolves.toBe(false);
  });
});

describe("size formatting", () => {
  it("shows a human-readable size and the exact byte count", () => {
    expect(humanSize(512)).toBe("512 B");
    expect(humanSize(2316)).toBe("2.3 KiB");
    expect(exactBytes(2316)).toBe("2,316 bytes");
    expect(exactBytes(1)).toBe("1 byte");
  });
});
