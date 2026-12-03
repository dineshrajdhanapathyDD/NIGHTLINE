# Dependency audit

Result: **no known vulnerabilities in any audited package.** No version was changed, so `backend/requirements.lock`, `frontend/package-lock.json`, and `infrastructure/package-lock.json` are unchanged.

## Run details

| Item | Value |
| --- | --- |
| Date/time | 2026-12-03, about 17:20 UTC |
| Commit | `54ddfbe` plus the uncommitted audit fixes (lock files unchanged) |
| OS | Windows, PowerShell |
| Node.js / npm | v22.23.2 / 12.2.0 |
| pip-audit | 2.10.1, run through `uvx` (uv 0.7.21) in a temporary tool environment. It is not in `requirements.in` or `requirements.lock`. |
| Advisory sources | npm registry advisories (`npm audit`); PyPI/OSV advisories (pip-audit default vulnerability service) |
| AWS credentials | None needed or used |

## Commands and results

| Package | Command (working directory) | Result |
| --- | --- | --- |
| Frontend | `npm audit --omit=dev` (`frontend/`) | Pass: `found 0 vulnerabilities`, exit 0 |
| Infrastructure | `npm audit --omit=dev` (`infrastructure/`) | Pass: `found 0 vulnerabilities`, exit 0 |
| Infrastructure (incl. dev) | `npm audit` (`infrastructure/`) | Pass: `found 0 vulnerabilities` (dev tools such as the CDK CLI and the read-back AWS SDK clients included) |
| Backend | `uvx pip-audit -r requirements.lock --require-hashes --disable-pip --progress-spinner off` (`backend/`) | Pass: `No known vulnerabilities found`, exit 0. JSON output: 56 packages audited, 0 with vulnerabilities, 0 skipped |

## Coverage notes

- `--disable-pip --require-hashes` audits the exact hash-locked pins without resolving or installing anything.
- pip-audit evaluates environment markers for the machine it runs on (Windows, CPython 3.13). `requirements.lock` has 57 pins; 56 were audited. The one not audited is `httpx2-jsfetch==1.0` (`sys_platform == 'emscripten'`, via `httpx2`). It is installed only in a browser/Pyodide runtime, never on Windows or Lambda: `scripts/build-lambda-assets.mjs` evaluates markers for Linux CPython and excludes it. It was not checked against advisories in this run.
- The Windows-only pins (`colorama`, `pywin32`) were audited but are not shipped to Lambda. Every pin that applies on Linux CPython was audited.
- High or critical findings: none, so no version bump was needed.

## Not run

- Audits of the built Lambda asset directories themselves. They install a subset of the same lock with `--require-hashes`, so the lock audit covers them.
- Licence review and SBOM generation.
