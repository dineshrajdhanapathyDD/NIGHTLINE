# Checkpoint: P0 gate before P1 (task 19)

Result: **passed**. Every command below ran and passed, and the 12-step Local_Mode walk passed. No code fixes were needed. Nothing was deployed to AWS.

## Run details

| Item | Value |
| --- | --- |
| Date/time | 2026-12-03, 18:01 to 18:10 +05:30 (local machine clock) |
| OS | Windows 11 Home Single Language, PowerShell |
| Node.js / npm | v22.23.2 / 12.2.0 |
| Python | 3.13.15 (`backend\.venv`); pytest 9.2.0, Hypothesis 6.170.27, boto3 1.44.18 |
| TypeScript | 5.9.3 (frontend and infrastructure) |
| Vite / Vitest | 8.4.1 / 5.1.2 |
| Playwright | 1.65.2, Chromium headless shell build 1255 (already installed; no install needed) |
| aws-cdk-lib / CDK CLI | 2.278.0 / 2.1149.0 (build c3b0413) |

## AWS credentials

For every run, the shell removed all `AWS_*` variables (before the runs only `AWS_CONFIG_FILE=NUL`, `AWS_SHARED_CREDENTIALS_FILE=NUL`, `AWS_EC2_METADATA_DISABLED=true`, and an empty `AWS_PAGER` were set; no keys, session token, or profile), then set `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` to nonexistent paths under `D:\nonexistent\aws\` and `AWS_EC2_METADATA_DISABLED=true`. In that environment `boto3.Session().get_credentials()` returned `None`. The frontend runs also removed all `VITE_*` variables, so the build used Local_Mode.

## Commands

| Area | Command (working directory) | Result | Counts |
| --- | --- | --- | --- |
| Backend | `.\.venv\Scripts\python.exe -m pytest -q` (`backend/`) | Pass | 491 passed, 0 failed, 0 skipped, 0 errors, 6.88 s |
| Frontend | `npm run lint` (`frontend/`) | Pass | eslint exit 0, no findings |
| Frontend | `npm run typecheck` | Pass | tsc exit 0, no errors |
| Frontend | `npm run test:unit:ci` | Pass | 25 files passed; 261 tests passed, 0 failed, 0 skipped, 25.88 s |
| Frontend | `npm run build` | Pass | tsc + vite build, 138 modules; `index-BWXxBe68.css` 13.03 kB, `index-HenTBIlc.js` 433.86 kB (134.39 kB gzip) |
| Infrastructure | `npm run build` (`infrastructure/`) | Pass | tsc exit 0 |
| Infrastructure | `npm run test:unit:ci` | Pass | 3 files passed; 38 tests passed, 0 failed, 0 skipped, 20.03 s |
| Infrastructure | `npm run build:lambda` | Pass | core 7, sysop 48, maintenance 7 pinned packages installed into `build/lambda/`. **Needs network access to PyPI** (pip downloads hash-pinned wheels); it needs no AWS credentials. |
| Infrastructure | `npx cdk synth --strict -c targetAccount=111111111111 -c targetRegion=us-east-1 -c env=dev -c frontendOrigin=https://example.com` | Pass | exit 0; stacks `nightline-dev-data`, `nightline-dev-backend`, `nightline-dev-frontend` synthesized to `cdk.out/`. CDK printed an informational note that 85 feature flags are not configured. |
| Frontend E2E | `npx playwright test e2e/p0-local.spec.ts` (`frontend/`) | Pass | 1 test passed, 0 failed, 0 skipped, 0 flaky; run twice (list reporter, then JSON reporter), both passed |

The frontend lint and typecheck were run a second time (`npx eslint .`, `npx tsc --noEmit -p tsconfig.json`) after adding `frontend/e2e/p0-local.spec.ts`, because `tsconfig.json` and the eslint config cover `e2e/`. Both passed.

## P0 walk in a Local_Mode production build

Script: `frontend/e2e/p0-local.spec.ts`. It runs with the existing `frontend/playwright.config.ts`, whose `webServer` runs `npm run build && npm run preview -- --port 4173 --strictPort` (a production build served by `vite preview`) with no `VITE_API_BASE_URL`, so Local_Mode is on. Playwright stops the preview server when the run ends; after the run nothing was listening on port 4173.

Repeat with: `npm run test:e2e -- e2e/p0-local.spec.ts` in `frontend/` (no `VITE_*` variables set).

Results from the JSON-reporter run (test duration 3.76 s):

| Step | Check | Result |
| --- | --- | --- |
| 01 | Open `/`: heading `NIGHTLINE BBS`, status `BBS ONLINE` (`data-status=online`), header badge `LOCAL MODE` | Pass |
| 02 | Click `Enter BBS`: `/enter` with heading `Enter NIGHTLINE` | Pass |
| 03 | Guest entry with handle `P0_Walker`: lands on `/boards`, header shows `P0_Walker [guest]` | Pass |
| 04 | Open `Tech Talk`: `/boards/TECH_TALK`, heading `Tech Talk`, at least one discussion listed | Pass |
| 05 | Open the first discussion: `/threads/<id>`, heading matches the listed title, root post shown | Pass |
| 06 | Publish a root post on TECH_TALK: `Message posted.`, new thread opens with the title, content, and handle | Pass |
| 07 | Publish a reply to that thread: `Reply posted.`, reply shown in the thread | Pass |
| 08 | Ask the Sysop "What is everyone discussing today?": mode badge contains `FALLBACK`, label `LOCAL MODE - SAMPLE DATA`, at least one citation link | Pass |
| 09 | Click the first `/threads/` citation: real thread opens (root post shown, heading is the thread title) | Pass |
| 10 | Command `BOARDS`: `/boards`, heading `Boards`, Tech Talk listed | Pass |
| 11 | Command `READ TECH_TALK`: `/boards/TECH_TALK`, the root post from step 06 is listed | Pass |
| 12 | Command `SEARCH serverless`: `/search?q=serverless`, first result contains "serverless" | Pass |

No screenshots were saved. Playwright output folders (`test-results/`, `playwright-report/`) are git-ignored.

## Not run

Optional test tasks not yet written, so not run: 2.3, 3.2, 3.3, 5.4, 5.5, 5.6, 5.7, 6.2, 6.3, 7.2, 7.3, 7.5, 7.7, 8.3, 10.4, 10.7, 10.8, 11.3, 12.2, 13.2, 14.2, 14.3, 15.2, 16.4, 17.2, 18.4.

Also not run:

- DynamoDB Local integration tests (task 5.7 not written; no DynamoDB Local).
- Any live Bedrock call or model verification run (no AWS credentials by design).
- `cdk diff`, deploy, read-back, seed, and teardown (task scope stops at synth).
- The P0 walk against a deployed backend (only Local_Mode was walked).

## Known limitations

- The model verification job is not wired to any Lambda. It runs manually only, and its result is treated as fresh for 7 days.
- `frontendOrigin` must be updated to the Amplify URL after the first deploy.
- Demo login allows one session per demo handle.
- `GET /boards/{boardId}` and `/system/status` return extra `unavailable` and `observedAt` members.
- Logout returns 204 even without a valid session.
- There is no cleanup of stale search entries.
- Nothing has been deployed to AWS.

## Code changes made during this checkpoint

- Added `frontend/e2e/p0-local.spec.ts` (the repeatable walk). No application, backend, or infrastructure code was changed, because no check failed.
