// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import manifestJson from "../../../../sample-data/library/manifest.json";
import { FileLibrary, UNAVAILABLE } from "./FileLibrary";
import type { DigestLike, FetchLike } from "./manifest";

afterEach(cleanup);

// Vitest runs from `frontend/`; jsdom's URL cannot resolve file paths, so join from the cwd.
const FILES_DIR = join(process.cwd(), "..", "sample-data", "library", "files");
const bytesOf = (fileId: string) => new Uint8Array(readFileSync(join(FILES_DIR, `${fileId}.txt`)));
// jsdom does not provide `crypto.subtle`; use Node's Web Crypto implementation of the same API.
const digest: DigestLike = (bytes) => webcrypto.subtle.digest("SHA-256", bytes);

const GUIDE = "nightline-user-guide";
const REFERENCE = "command-quick-reference";
const PRIMER = "bbs-etiquette-primer";
const LOGO = "nightline-ascii-logo";
const STRATEGY = "codebreaker-strategy";

/** Serves the real bytes for every file except those overridden. */
function server(overrides: Record<string, () => Promise<Response>> = {}): FetchLike {
  return (input) => {
    const fileId = input.replace(/^\/library\//, "").replace(/\.txt$/, "");
    const override = overrides[fileId];
    if (override !== undefined) return override();
    return Promise.resolve(new Response(bytesOf(fileId)));
  };
}

function renderLibrary(fetchFile: FetchLike, manifest: unknown = manifestJson) {
  const router = createMemoryRouter(
    [
      { path: "/library", element: <FileLibrary manifest={manifest} fetchFile={fetchFile} digest={digest} /> },
      { path: "*", element: <p>Other</p> },
    ],
    { initialEntries: ["/library"] },
  );
  render(<RouterProvider router={router} />);
}

const entry = (fileId: string) => screen.getByTestId(`library-file-${fileId}`);

describe("FileLibrary", () => {
  it("lists files by category and links verified files to their href with the download name", async () => {
    renderLibrary(server());
    expect(screen.getByRole("heading", { level: 1, name: "FILE AREA" })).toBeTruthy();
    for (const label of ["Guides", "Reference", "History", "ASCII Art", "Door Games"]) {
      expect(screen.getByRole("heading", { level: 2, name: label })).toBeTruthy();
    }

    const link = await within(entry(GUIDE)).findByRole("link", { name: "Download NIGHTLINE User Guide" });
    expect(link.getAttribute("href")).toBe("/library/nightline-user-guide.txt");
    expect(link.getAttribute("download")).toBe("nightline-user-guide.txt");
    const guide = within(entry(GUIDE));
    expect(guide.getByText("AVAILABLE")).toBeTruthy();
    expect(guide.getByText("Plain text")).toBeTruthy();
    expect(guide.getByText("2.3 KiB (2,316 bytes)")).toBeTruthy();
    expect(guide.getByText(GUIDE)).toBeTruthy();
    expect(guide.getByText(/Connecting, boards and threads/)).toBeTruthy();
    // Archive listing line: filename, exact size, availability.
    expect(guide.getByTestId("library-listing").textContent).toBe("NIGHTLINE-USER-GUIDE.TXT2,316 bytesAVAILABLE");
    expect(guide.getByTestId("library-integrity").textContent).toContain("size and SHA-256 match");
  });

  it("labels hash mismatch, size mismatch, 404, and network failure UNAVAILABLE with no download link", async () => {
    const tampered = bytesOf(REFERENCE);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    renderLibrary(
      server({
        [REFERENCE]: () => Promise.resolve(new Response(tampered)),
        [PRIMER]: () => Promise.resolve(new Response(bytesOf(PRIMER).slice(0, 100))),
        [LOGO]: () => Promise.resolve(new Response("Not found", { status: 404 })),
        [STRATEGY]: () => Promise.reject(new TypeError("offline")),
      }),
    );

    await within(entry(GUIDE)).findByRole("link");
    for (const fileId of [REFERENCE, PRIMER, LOGO, STRATEGY]) {
      const item = within(entry(fileId));
      expect(await item.findByText(UNAVAILABLE)).toBeTruthy();
      expect(item.queryByRole("link")).toBeNull();
      expect(item.queryByText("AVAILABLE")).toBeNull();
      expect(item.getByTestId("library-integrity").textContent).toContain("not verified");
    }
    expect(screen.getAllByRole("link", { name: /^Download/ })).toHaveLength(1);
  });

  it("shows a checking line per file and no download link before the check finishes", () => {
    renderLibrary(() => new Promise<Response>(() => {}));
    expect(screen.getAllByRole("status").filter((node) => node.textContent === "Checking file...")).toHaveLength(
      manifestJson.files.length,
    );
    expect(screen.queryByRole("link", { name: /^Download/ })).toBeNull();
    expect(screen.getByRole("region", { name: "FILE AREA" }).getAttribute("aria-busy")).toBe("true");
  });

  it("shows an empty state when the manifest lists no files", () => {
    renderLibrary(server(), { schemaVersion: 1, files: [] });
    expect(screen.getByTestId("library-empty").textContent).toBe("No files are listed in the file area.");
    expect(screen.getByRole("link", { name: "Back to terminal" })).toBeTruthy();
  });

  it("refuses an invalid manifest without listing or fetching files", () => {
    let fetched = 0;
    const fetchFile: FetchLike = () => {
      fetched += 1;
      return Promise.resolve(new Response(""));
    };
    renderLibrary(fetchFile, { ...manifestJson, schemaVersion: 2 });
    expect(screen.getByRole("alert").textContent).toContain(UNAVAILABLE);
    expect(screen.queryByRole("link", { name: /^Download/ })).toBeNull();
    expect(fetched).toBe(0);
  });
});
