# Final checkpoint (task 29)

Result: **passed for every command that ran**. Every backend, frontend, E2E, and infrastructure command below ran and passed with the P2 features off and on. No P0 or P1 regression was observed, so no P2 feature was disabled. No application, backend, or infrastructure code was changed. One test file was added (`frontend/e2e/p2-local.spec.ts`).

**Nothing has been deployed to AWS and no live Bedrock call has been made.** Every result in this file is local. No `cdk diff`, deploy, bootstrap, seed, read-back, or teardown was run.

## Run details

| Item | Value |
| --- | --- |
| Date/time | 2026-12-03, 21:39 to 21:57 +05:30 (local machine clock) |
| OS | Windows, PowerShell |
| Node.js / npm | v22.23.2 / 12.2.0 |
| Python | 3.13.15 (`backend\.venv`); pytest 9.2.0, Hypothesis 6.170.27, boto3 1.44.18 |
| TypeScript | 5.9.3 |
| Vite / Vitest | 8.4.1 / 5.1.2 |
| Playwright | 1.65.2 (Chromium) |
| CDK CLI | 2.1149.0 (build c3b0413) |

## AWS credentials

Same setup as `checkpoint-p1.md`. Before each command the shell removed all `AWS_*`, `VITE_*`, and `*_ENABLED` variables (the session started with stray `MODERATION_ENABLED` and `VITE_FILE_LIBRARY_ENABLED` values, which were cleared), then set `AWS_CONFIG_FILE=D:\nonexistent\aws\config`, `AWS_SHARED_CREDENTIALS_FILE=D:\nonexistent\aws\credentials`, and `AWS_EC2_METADATA_DISABLED=true`. In that environment `boto3.Session().get_credentials()` returned `None`.

## Commands

| Area | Command (working directory) | Result | Counts |
| --- | --- | --- | --- |
| Backend | `.\.venv\Scripts\python.exe -m pytest -q` (`backend/`) | Pass | 600 passed, 0 failed, 0 skipped, 11.91 s |
| Backend | same, with `MCP_ENABLED=true` and `MODERATION_ENABLED=true` in the shell | Pass | 600 passed, 0 failed, 0 skipped, 7.54 s (tests build their own config, so the result is the same) |
| MCP | `.\.venv\Scripts\python.exe mcp\server.py` (`backend/`, `MCP_ENABLED` unset) | Pass | exit code 2; stderr: `nightline-mcp: refusing to start: MCP_ENABLED is not true. Set MCP_ENABLED=true to run the optional MCP adapter.`; stdout empty |
| Library | `node sample-data/library/manifest.mjs` | Pass | `library manifest OK`, exit 0 |
| Frontend | `npm run lint` (`frontend/`) | Pass | eslint exit 0, no findings (run after adding `e2e/p2-local.spec.ts`) |
| Frontend | `npm run typecheck` | Pass | tsc exit 0 |
| Frontend | `npm run test:unit:ci` | Pass | 33 files passed; 371 tests passed, 0 failed, 0 skipped, 28.99 s |
| Frontend | `npm run build` (no `VITE_*`) | Pass | 148 modules; `index-BvyKArK0.css` 13.84 kB, `index-DufRSPlr.js` 473.59 kB (144.80 kB gzip). `dist/library` does not exist |
| Frontend | `npm run build` with `VITE_FILE_LIBRARY_ENABLED=true` | Pass | 148 modules; `index-DVU27KvB.js` 473.63 kB (144.82 kB gzip); `library manifest OK; copied to ...\dist\library`. `dist/library` holds 5 `.txt` files plus `manifest.json`; all 5 match the manifest byte size and SHA-256 (checked with `Get-FileHash`) |
| Infrastructure | `npm run build` (`infrastructure/`) | Pass | tsc exit 0 |
| Infrastructure | `npm run test:unit:ci` | Pass | 5 files passed; 57 tests passed, 0 failed, 0 skipped, 39.21 s |
| Infrastructure | `npm run build:lambda` | Pass | core 7, sysop 48, maintenance 7 pinned packages. **Needs PyPI network access**; ran with network and no AWS credentials. No asset contains `sample-data/library` or `mcp/server.py` |
| Infrastructure | `npx cdk synth --strict -c targetAccount=111111111111 -c targetRegion=us-east-1 -c env=dev -c frontendOrigin=https://example.com` | Pass | exit 0; stacks `nightline-dev-data`, `-backend`, `-frontend`; 12 HTTP API routes; no `ReportsByStatus`; frontend has no library build step and no attachment headers |
| Infrastructure | same plus `-c moderationEnabled=true -c fileLibraryEnabled=true` (output to scratch `cdk.out.p2/`, deleted afterwards) | Pass | exit 0; same 3 stacks (no separate library stack, by design); 15 routes; `ReportsByStatus` present; frontend stack still 3 resources, now with the `manifest.mjs` build step, 5 `Content-Disposition: attachment; filename=...` header rules, `nosniff` on each, and `VITE_FILE_LIBRARY_ENABLED=true` |

Library files in the flag-on build:

| File | Bytes | SHA-256 match |
| --- | --- | --- |
| `nightline-user-guide.txt` | 2,316 | yes |
| `command-quick-reference.txt` | 1,372 | yes |
| `bbs-etiquette-primer.txt` | 2,264 | yes |
| `nightline-ascii-logo.txt` | 1,532 | yes |
| `codebreaker-strategy.txt` | 1,900 | yes |

## E2E results per flag combination

Each run used `npx playwright test e2e/p0-local.spec.ts e2e/p1-local.spec.ts e2e/p2-local.spec.ts --reporter=list` from `frontend/`, with no `VITE_API_BASE_URL` (Local_Mode). The Playwright config rebuilds `dist/` before every run, so the shell flags reach the build. "P1 flags" means `VITE_MODERATION_ENABLED`, `VITE_STATUS_ENABLED`, `VITE_GAME_ENABLED` all `true`.

| Flags | `p0-local` | `p1-local` | `p2-local` | Totals |
| --- | --- | --- | --- | --- |
| None (no `VITE_*`) | Pass | Skipped (by design) | Skipped (by design) | 1 passed, 2 skipped, 18.9 s |
| P1 flags | Pass (4.4 s) | Pass (4.0 s) | Skipped (by design) | 2 passed, 1 skipped, 21.9 s |
| P1 flags + `VITE_FILE_LIBRARY_ENABLED=true` | Pass (4.4 s) | Pass (4.0 s) | Pass (1.2 s) | 3 passed, 0 skipped, 20.8 s |

`e2e/p2-local.spec.ts` (new) skips unless `VITE_FILE_LIBRARY_ENABLED=true`. It opens `/library`, checks the `FILE AREA` heading, waits for the first `AVAILABLE` marker (the UI shows it only after the file's size and SHA-256 check pass), and checks that entry's Download link has an `href` of `/library/<id>.txt` and a `download` attribute matching the manifest filename pattern. It does not check response headers, because `vite preview` does not apply the Amplify header rules.

After the runs, `dist/` was rebuilt with no `VITE_*` set (`index-DufRSPlr.js`, no `dist/library`). Nothing was left listening on port 4173.

Repeat the P2 walk from `frontend/`:

```powershell
$env:VITE_FILE_LIBRARY_ENABLED="true"
npm run test:e2e -- e2e/p2-local.spec.ts
```

## Requirement coverage by priority

"Verified locally" means exercised by a command above that ran and passed (unit, handler, component, E2E in Local_Mode, or CDK synth/assertion). Nothing is verified in a deployed environment.

### P0 (Requirements 1-9, 14-17, 19, 24)

| Status | Requirements |
| --- | --- |
| Implemented and verified locally | 1, 2, 3, 4, 5, 6, 7, 9, 14, 15, 16, 17, 19 (synth and assertions only), 24 |
| Implemented but unverified | 8 live path (Bedrock invocation and model verification have never run; only the deterministic fallback is verified); 19.8 teardown (documented, never run); DynamoDB adapters against a real table; 14 accessibility beyond component tests (no axe suite, no 320 px or zoom E2E) |
| Not done | `dynamodb:LeadingKeys` conditions (design 3.2); stale search-entry cleanup (16.9 relies on read-time exclusion only) |

### P1 (Requirements 10, 11, 13, 18, 20, 21, 23)

| Status | Requirements |
| --- | --- |
| Implemented and verified locally | 11 (game, E2E); 13 (status screen, E2E and component tests); 10 report creation (E2E in Local_Mode, handler tests); 21 (steering, hooks, agent; inspection); 23 (docs; inspection) |
| Implemented but unverified | 10 moderator queue and review (no environment can create a moderator session; component and handler tests only); 18 metrics and alarms (synth only; `SysopFallback` and `ToolCalls` never emitted) |
| Not done | 20 contract (23.1), a11y (23.2), security (23.3) suites; 18 performance scripts (23.4) and measurements |

### P2 (Requirements 12, 22)

| Status | Requirements |
| --- | --- |
| Implemented and verified locally | 12.1, 12.5 (component tests and `p2-local` E2E); 12.2 (manifest checker, allowlisted copy, synth); 12.3 (no upload or write path exists); 22.1-22.5 at the unit level (`tests/unit/test_mcp.py`, refusal when `MCP_ENABLED` is unset; P0/P1 suites unchanged with the adapter present) |
| Implemented but unverified | 12.4 headers (`Content-Disposition`, `Content-Type`, `nosniff`) exist only in the synthesized Amplify config; never served by Amplify. MCP over a real stdio client |
| Not done | 27.2 MCP/HTTP parity and failure-isolation tests; 28.3 manifest integrity and path-rejection tests (optional) |

## Not run

| Item | Reason |
| --- | --- |
| `npm audit --omit=dev` (frontend, infrastructure), `pip-audit -r requirements.lock` (backend) | Not run in this checkpoint. `pip-audit` is not in the lock and needs a separate install. Required before any deployment (`security.md`). |
| DynamoDB Local integration tests (5.7) | Not written; no DynamoDB Local available. |
| Contract suite (23.1) | Not written; `tests/contract` does not exist. |
| a11y suite with axe (23.2) | Not written; no axe dependency. |
| Security suite and audit scripts (23.3) | Not written. |
| Performance scripts (23.4) | Not written. **All performance targets are unmeasured**: page load, API latency, Sysop latency, and load behavior (Requirement 18). Bundle sizes above are build output, not performance measurements. |
| Optional property and unit test tasks | Not written, so not run: 2.3, 3.2, 3.3, 5.4, 5.5, 5.6, 6.2, 6.3, 7.2, 7.3, 7.5, 7.7, 10.4, 10.7, 10.8, 11.3, 12.2, 13.2, 14.2, 14.3, 15.2, 16.4, 17.2, 18.4, 20.2, 20.6, 21.2, 22.2, 27.2, 28.3. Some areas have tests from other tasks; the optional tasks themselves are not complete. |
| Live Bedrock call and model verification | No AWS credentials by design. |
| `cdk diff`, deploy, bootstrap, read-back, seed, teardown | Need explicit approval; out of scope. |
| Any deployed-environment check (Amplify headers, API Gateway, CloudWatch, request-ID format) | Nothing is deployed. |
| MCP with a real MCP client | Not attempted; only unit tests and the refusal path ran. |

## Remaining risks and known gaps

Carried from `checkpoint-p1.md` (not re-fixed; still present):

1. The moderation queue is unreachable end to end: demo auth is hard-coded off in `backend-stack.ts`, and Local_Mode rejects non-guest entry.
2. CDK `moderationEnabled` does not turn on the frontend: the synthesized branch still has `VITE_MODERATION_ENABLED=false` (re-observed in this run's flag-on synth).
3. Status, game, and demo access have no CDK switches.
4. Backend `STATUS_ENABLED` is parsed but unused; `GET /system/status` is always on.
5. `/system/status` can report `ai.status: live` after the 7-day verification expiry.
6. `SysopFallback` and `ToolCalls` metrics are never emitted.
7. `X-Request-Id` may not match the HTTP API request ID (unverified).
8. Model verification is not wired to a Lambda.
9. `dynamodb:LeadingKeys` conditions are not applied.
10. No reconciliation schedule and no stale search-entry cleanup.
11. Sysop `flag_post` uses the Sysop rate window, not the report window.
12. Also from P0: `frontendOrigin` must be updated after the first deploy; one session per demo handle; extra `unavailable`/`observedAt` members on two endpoints; logout returns 204 without a valid session.

New from P2:

13. **The MCP adapter has never been connected to a real MCP client.** Verified only through `test_mcp.py` and the refusal message. It adds a direct `mcp==2.3.0` pin to `backend/requirements.in` (the same version `strands-agents` already pulls in); it is not in any Lambda asset.
14. **Library download headers are unverified on Amplify.** `Content-Disposition`, `Content-Type`, and `nosniff` exist only as synthesized custom-header rules. `vite preview` does not apply them, so the E2E checks only the `download` attribute.
15. **Library metadata ships in the main bundle when the flag is off.** `FileLibrary.tsx` imports `sample-data/library/manifest.json` statically; all 5 SHA-256 values were found in the flags-off `index-DufRSPlr.js`. The route, nav item, and files are absent, so nothing is reachable, but the metadata (names, descriptions, hashes) is public in the bundle.
16. `-c fileLibraryEnabled=true` turns on only the library; it does not affect the other `VITE_*` flags (same pattern as gap 2).

## Changes made during this checkpoint

- Added `frontend/e2e/p2-local.spec.ts`.
- Added this file.
- No application, backend, or infrastructure code was changed, because no check failed.
