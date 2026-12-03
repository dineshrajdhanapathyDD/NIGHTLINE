# Curated file library (P2)

Original NIGHTLINE text files for the optional file library (requirement 12). Off unless the CDK app is synthesized with `-c fileLibraryEnabled=true`.

## Contents

- `files/<fileId>.txt`: the only files that can be served. Plain UTF-8, LF line endings, each under 16 KiB. `.gitattributes` stops Git from converting line endings, which would break the hashes.
- `manifest.json`: the allowlist. Each entry has `fileId`, `name`, `description`, `category` (`guide`, `reference`, `history`, `art`, `games`), `format`, `contentType` (only `text/plain; charset=utf-8`), exact `byteSize`, `sha256` hex, `downloadName`, and `href`.
- `manifest.mjs`: Node script, no dependencies.

```powershell
node sample-data/library/manifest.mjs            # check; exit 1 if anything is out of date
node sample-data/library/manifest.mjs --write    # after editing a file: recompute byteSize and sha256
node sample-data/library/manifest.mjs --copy <dir>   # check, then copy files and manifest.json to <dir>
```

The check fails on an invalid field, a missing file, an unlisted file in `files/`, a file of 16 KiB or more, CR characters, invalid UTF-8, or a size or hash mismatch. `infrastructure/test/library.test.ts` runs it.

## Serving

Static files from the Amplify frontend build. No S3 bucket, Lambda, or IAM grant, and no upload or write path.

- URL: `/library/<fileId>.txt` (the same value as `href`), plus `/library/manifest.json`.
- With the flag on, `infrastructure/lib/optional-library-stack.ts` changes the Amplify app: the build first runs `node ../sample-data/library/manifest.mjs --copy public/library` in `frontend/`, so a stale manifest fails the build. Each file gets an exact-path header rule with its `Content-Type`, `Content-Disposition: attachment; filename="<downloadName>"`, and `X-Content-Type-Options: nosniff`. The branch gets `VITE_FILE_LIBRARY_ENABLED=true`.
- `.txt` and `.json` are excluded from the SPA rewrite, so an unlisted `/library/x.txt` returns 404.
- With the flag off, all three templates are byte-identical to the templates before the library existed.

These files are not copied into the maintenance Lambda asset.

Not verified: no deployment has been made, so nobody has seen Amplify return these headers. Check them with a real download after an approved deploy.
