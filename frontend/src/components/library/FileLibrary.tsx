import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import manifestJson from "../../../../sample-data/library/manifest.json";
import { AsciiRule } from "../community/retro";
import { CARD_CLASS, LINK_CLASS } from "../community/SafeErrorNotice";
import {
  CATEGORIES,
  exactBytes,
  humanSize,
  parseLibraryManifest,
  verifyLibraryFile,
  type DigestLike,
  type FetchLike,
  type LibraryCategory,
  type LibraryFile,
} from "./manifest";

/**
 * P2 curated file area at `/library` (design 13.5; Requirements 12.1, 12.5).
 * Metadata comes from the manifest bundled at build time. Each file is fetched
 * and checked against its manifest byte size and SHA-256 before a download
 * link appears; a failed or mismatched file is labeled `UNAVAILABLE` and has
 * no download control.
 */

export const UNAVAILABLE = "UNAVAILABLE";

const CATEGORY_LABELS: Record<LibraryCategory, string> = {
  guide: "Guides",
  reference: "Reference",
  history: "History",
  art: "ASCII Art",
  games: "Door Games",
};

type Availability = "available" | "unavailable";

type Parsed = { readonly ok: true; readonly files: readonly LibraryFile[] } | { readonly ok: false };

function parse(raw: unknown): Parsed {
  try {
    return { ok: true, files: parseLibraryManifest(raw) };
  } catch {
    return { ok: false };
  }
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

export interface FileLibraryProps {
  /** Defaults to the bundled `sample-data/library/manifest.json`. */
  readonly manifest?: unknown;
  readonly fetchFile?: FetchLike;
  readonly digest?: DigestLike;
}

export function FileLibrary({ manifest = manifestJson, fetchFile = defaultFetch, digest }: FileLibraryProps) {
  const parsed = useMemo(() => parse(manifest), [manifest]);
  const [results, setResults] = useState<Readonly<Record<string, Availability>>>({});

  useEffect(() => {
    if (!parsed.ok) return;
    const controller = new AbortController();
    for (const file of parsed.files) {
      verifyLibraryFile(file, { fetchFile, digest, signal: controller.signal }).then(
        (ok) => setResults((prev) => ({ ...prev, [file.fileId]: ok ? "available" : "unavailable" })),
        () => {
          // Only an abort reaches here (unmount); nothing to record.
        },
      );
    }
    return () => controller.abort();
  }, [parsed, fetchFile, digest]);

  const files = parsed.ok ? parsed.files : [];
  const checking = parsed.ok && files.some((file) => results[file.fileId] === undefined);
  const groups = CATEGORIES.map((category) => ({
    category,
    files: files.filter((file) => file.category === category),
  })).filter((group) => group.files.length > 0);

  return (
    <section aria-labelledby="library-title" aria-busy={checking} className="flex flex-col gap-4">
      <div>
        <h1 id="library-title" className="text-2xl text-primary">
          FILE AREA
        </h1>
        <AsciiRule char="=" className="mt-2" />
      </div>
      <p className="text-text-muted">
        Curated original text files. Each file is checked against its listed size and SHA-256 before it can be
        downloaded.
      </p>
      {!parsed.ok && (
        <p role="alert" className="border border-error px-3 py-2 text-error" data-testid="library-invalid">
          File area {UNAVAILABLE}: the file list failed validation.
        </p>
      )}
      {parsed.ok && files.length === 0 && (
        <p role="status" data-testid="library-empty">
          No files are listed in the file area.
        </p>
      )}
      {groups.map(({ category, files: groupFiles }) => (
        <section key={category} aria-labelledby={`library-${category}`} className="flex flex-col gap-2">
          <h2 id={`library-${category}`} className="text-warning">
            {CATEGORY_LABELS[category]}
          </h2>
          <ul className="flex flex-col gap-3">
            {groupFiles.map((file) => (
              <FileEntry key={file.fileId} file={file} availability={results[file.fileId]} />
            ))}
          </ul>
        </section>
      ))}
      <div>
        <Link to="/terminal" className={LINK_CLASS}>
          Back to terminal
        </Link>
      </div>
    </section>
  );
}

interface FileEntryProps {
  readonly file: LibraryFile;
  readonly availability: Availability | undefined;
}

/** Archive-listing status cell: the only place a file's availability word appears. */
function StatusCell({ availability }: { readonly availability: Availability | undefined }) {
  if (availability === undefined) {
    return (
      <span role="status" className="text-text-muted">
        Checking file...
      </span>
    );
  }
  if (availability === "unavailable") {
    return (
      <span className="font-bold text-error" data-testid="library-unavailable">
        {UNAVAILABLE}
      </span>
    );
  }
  return (
    <span className="font-bold text-primary" data-testid="library-available">
      AVAILABLE
    </span>
  );
}

const INTEGRITY_TEXT: Record<Availability, string> = {
  available: "Integrity: size and SHA-256 match the file list.",
  unavailable:
    "Integrity: not verified. The file could not be fetched or did not match its listed size and SHA-256, so no download is offered.",
};

function FileEntry({ file, availability }: FileEntryProps) {
  return (
    <li className={`${CARD_CLASS} flex min-w-0 flex-col gap-1 px-3 py-2`} data-testid={`library-file-${file.fileId}`}>
      <p className="flex flex-wrap items-baseline gap-x-6 gap-y-1" data-testid="library-listing">
        <span className="break-all font-bold text-text-bright">{file.downloadName.toUpperCase()}</span>
        <span className="whitespace-nowrap text-text-muted">{exactBytes(file.byteSize)}</span>
        <StatusCell availability={availability} />
      </p>
      <h3 className="break-words text-primary">{file.name}</h3>
      <p className="break-words">{file.description}</p>
      <dl className="flex flex-wrap gap-x-4 text-text-muted">
        <div className="flex gap-2">
          <dt>ID</dt>
          <dd className="break-all">{file.fileId}</dd>
        </div>
        <div className="flex gap-2">
          <dt>Format</dt>
          <dd>{file.format}</dd>
        </div>
        <div className="flex gap-2">
          <dt>Size</dt>
          <dd>
            {humanSize(file.byteSize)} ({exactBytes(file.byteSize)})
          </dd>
        </div>
      </dl>
      {availability !== undefined && (
        <p
          className={`break-words ${availability === "available" ? "text-text" : "text-error"}`}
          data-testid="library-integrity"
        >
          {INTEGRITY_TEXT[availability]}
        </p>
      )}
      {availability === "available" && (
        <div>
          <a href={file.href} download={file.downloadName} className={`${LINK_CLASS} text-primary`}>
            Download {file.name}
          </a>
        </div>
      )}
    </li>
  );
}
