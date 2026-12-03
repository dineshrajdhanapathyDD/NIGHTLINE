# Checkpoint: P1 gate before P2 (task 26)

Result: **passed for every command that ran**. All backend, frontend, E2E, and infrastructure commands below ran and passed, with and without the P1 flags. No application, backend, or infrastructure code was changed. One test file was added (`frontend/e2e/p1-local.spec.ts`). Nothing was deployed to AWS and no live Bedrock call was made.

The P1 gate has open gaps, listed under "Known limitations and gaps". The biggest one is that no environment can create a moderator session, so the moderation queue has never been exercised end to end.

## Run details

| Item | Value |
| --- | --- |
| Date/time | 2026-12-03, 20:26 to 20:59 +05:30 (local machine clock) |
| OS | Windows, PowerShell |
| Node.js / npm | v22.23.2 / 12.2.0 |
| Python | 3.13.15 (`backend\.venv`); pytest 9.2.0, Hypothesis 6.170.27, boto3 1.44.18 |
| TypeScript | 5.9.3 |
| Vite / Vitest | 8.4.1 / 5.1.2 |
| Playwright | 1.65.2 (Chromium already installed) |
| CDK CLI | 2.1149.0 (build c3b0413) |

## AWS credentials

Same setup as `checkpoint-p0.md`. Every run first removed all `AWS_*` and `VITE_*` variables, then set `AWS_CONFIG_FILE=D:\nonexistent\aws\config`, `AWS_SHARED_CREDENTIALS_FILE=D:\nonexistent\aws\credentials`, and `AWS_EC2_METADATA_DISABLED=true`. In that environment `boto3.Session().get_credentials()` returned `None`. No `cdk diff`, deploy, bootstrap, seed, or read-back was run.

## Commands

| Area | Command (working directory) | Result | Counts |
| --- | --- | --- | --- |
| Backend | `.\.venv\Scripts\python.exe -m pytest -q` (`backend/`) | Pass | 559 passed, 0 failed, 0 skipped, 0 errors, 8.37 s |
| Backend | same, with `MODERATION_ENABLED=true` in the shell | Pass | 559 passed, 0 failed, 0 skipped, 8.91 s (tests build their own config, so the result is the same) |
| Frontend | `npm run lint` (`frontend/`) | Pass | eslint exit 0, no findings (run after adding `e2e/p1-local.spec.ts`) |
| Frontend | `npm run typecheck` | Pass | tsc exit 0 |
| Frontend | `npm run test:unit:ci` | Pass | 31 files passed; 337 tests passed, 0 failed, 0 skipped, 34.6 s |
| Frontend | `npm run build` (no `VITE_*`) | Pass | 145 modules; `index-EPG3z_ox.css` 13.80 kB, `index-C2uUxqz4.js` 465.51 kB (142.09 kB gzip) |
| E2E, flags off | `npm run test:e2e -- e2e/p0-local.spec.ts` | Pass | 1 passed, 0 failed, 0 skipped |
| E2E, flags off | `npm run test:e2e -- e2e/p1-local.spec.ts` | Skip (by design) | 0 passed, 1 skipped: the spec skips itself unless the three P1 flags are `true` |
| E2E, P1 flags on | `npm run test:e2e -- e2e/p0-local.spec.ts` | Pass | 1 passed, 0 failed, 0 skipped |
| E2E, P1 flags on | `npm run test:e2e -- e2e/p1-local.spec.ts` | Pass | 1 passed, 0 failed, 0 skipped |
| E2E, P1 flags on | `npx playwright test e2e/p0-local.spec.ts e2e/p1-local.spec.ts --reporter=json` | Pass | expected 2, unexpected 0, skipped 0, flaky 0, 22.5 s (source of the step tables below) |
| Infrastructure | `npm run build` (`infrastructure/`) | Pass | tsc exit 0 |
| Infrastructure | `npm run test:unit:ci` | Pass | 4 files passed; 50 tests passed, 0 failed, 0 skipped, 44.8 s |
| Infrastructure | `npm run build:lambda` | Pass | core 7, sysop 48, maintenance 7 pinned packages installed into `build/lambda/`. **Needs network access to PyPI**; it ran with network access and no AWS credentials. |
| Infrastructure | `npx cdk synth --strict -c targetAccount=111111111111 -c targetRegion=us-east-1 -c env=dev -c frontendOrigin=https://example.com` | Pass | exit 0; stacks `nightline-dev-data`, `-backend`, `-frontend`. 12 HTTP API routes (P0 only); no `ReportsByStatus` index |
| Infrastructure | same plus `-c moderationEnabled=true` (output to a scratch `cdk.out.mod/`, deleted afterwards) | Pass | exit 0; 15 routes (adds `POST /posts/{postId}/report`, `GET /moderation/reports`, `PATCH /moderation/reports/{reportId}`); data stack contains `ReportsByStatus` |

CDK printed its informational note that 85 feature flags are not configured on both synths.

"P1 flags on" means `VITE_MODERATION_ENABLED=true`, `VITE_STATUS_ENABLED=true`, `VITE_GAME_ENABLED=true`, with no `VITE_API_BASE_URL` (Local_Mode).

### How the flags reach the E2E build

`frontend/playwright.config.ts` runs `npm run build && npm run preview -- --port 4173 --strictPort` with `reuseExistingServer: false`, so every Playwright run rebuilds `dist/` and a stale build cannot be reused. The web server inherits the shell environment, so the `VITE_*` values set in the shell are passed to `vite build`. The config needed no change. The flags-on P1 spec passing (the `STATUS` and `GAME` commands open `/status` and `/game`, the `Report post` control is present) confirms the flags were compiled in. After the flags-on runs, `dist/` was rebuilt with no `VITE_*` set so the working tree holds a flags-off build. Nothing was left listening on port 4173.

Repeat the P1 walk from `frontend/`:

```powershell
$env:VITE_MODERATION_ENABLED="true"; $env:VITE_STATUS_ENABLED="true"; $env:VITE_GAME_ENABLED="true"
npm run test:e2e -- e2e/p1-local.spec.ts
```

## E2E steps

### `e2e/p0-local.spec.ts` with P1 flags on (no regression)

All 12 steps passed (test duration 4.88 s). The flags-off run also passed.

| Step | Result |
| --- | --- |
| 01 open `/`, `BBS ONLINE`, `LOCAL MODE` badge | Pass |
| 02 Enter BBS | Pass |
| 03 guest entry | Pass |
| 04 open TECH_TALK | Pass |
| 05 open a discussion | Pass |
| 06 publish a root post | Pass |
| 07 publish a reply | Pass |
| 08 Sysop answer with `FALLBACK`, `LOCAL MODE - SAMPLE DATA`, citations | Pass |
| 09 citation opens a real thread | Pass |
| 10 `BOARDS` | Pass |
| 11 `READ TECH_TALK` | Pass |
| 12 `SEARCH serverless` | Pass |

### `e2e/p1-local.spec.ts` with P1 flags on

All 8 steps passed (test duration 4.58 s).

| Step | Check | Result |
| --- | --- | --- |
| 01 | Open `/`, `LOCAL MODE` badge, enter as guest `P1_Walker` | Pass |
| 02 | `STATUS` opens `/status`: `LOCAL MODE - SAMPLE DATA` banner and backend value, session handle, boards `5`, threads/messages each match `UNAVAILABLE` or a positive integer (never `0`), AI `FALLBACK` | Pass |
| 03 | `GAME` opens `/game`: `NIGHTLINE CODEBREAKER`, `Attempts remaining: 10 of 10` | Pass |
| 04 | Invalid guess `12a`: error "Enter exactly four digits 0-9. No guess was used.", input `aria-invalid=true`, attempts still 10 of 10 | Pass |
| 05 | Valid guess `1234`: history and live region show the exact/misplaced hint, attempts 9 of 10 | Pass |
| 06 | Restart: attempts 10 of 10, "No guesses yet.", "New game started. History cleared." | Pass |
| 07 | `READ TECH_TALK`, open a thread, **Report post** on the root, enter a reason, submit: confirmation with `User report` and `Open` badges, "the post is unchanged" text, UUID report ID; after closing, the root post text is unchanged | Pass |
| 08 | Load `/moderation`: "A moderator session is required to view the report queue.", the Local_Mode note, no report items | Pass |

Limit of step 02: Local_Mode never returns null counts (its `getSystemStatus` always fills all three and returns `unavailable: []`), so this walk cannot show the `UNAVAILABLE` rendering of a null count. That case is covered only by the `StatusPanel` component tests.

## Not run

| Item | Reason |
| --- | --- |
| Contract suites (8.3 P0, 20.6 moderation, 23.1 all endpoints) | Not written; there is no contract command to run. Handler-level unit tests in `backend/tests/unit/` are the closest coverage. |
| a11y suite with axe (23.2) | Not written; no axe dependency installed. |
| Security suite and audit scripts (23.3) | Not written. |
| Dependency audits: `npm audit --omit=dev` (frontend, infrastructure), `pip-audit -r requirements.lock` (backend) | Not run in this checkpoint. `pip-audit` is not in the lock and needs a separate install. Still required before any deployment (`security.md`). |
| Performance scripts (23.4) | Not written; performance targets remain unmeasured. |
| DynamoDB Local integration tests (5.7) | Not written; no DynamoDB Local available. The DynamoDB adapters, including `repositories/dynamo/moderation.py`, are tested only through unit tests, not against a real table. |
| Optional property and unit test tasks | Not written, so not run: 2.3, 3.2, 3.3, 5.4, 5.5, 5.6, 6.2, 6.3, 7.2, 7.3, 7.5, 7.7, 10.4, 10.7, 10.8, 11.3, 12.2, 13.2, 14.2, 14.3, 15.2, 16.4, 17.2, 18.4, 20.2, 20.6, 21.2, 22.2 (P2: 27.2, 28.3). Some of these areas have tests written under other tasks; the optional tasks themselves are not complete. |
| Live Bedrock call and model verification | No AWS credentials by design. |
| `cdk diff`, deploy, bootstrap, read-back, seed, teardown | Out of scope; need explicit approval. |
| Walks against a deployed backend | Nothing is deployed; only Local_Mode was walked. |
| Moderation queue review flow end to end | Not possible in any environment today (see below). |

## Known limitations and gaps

Each item was checked against the source during this checkpoint unless marked unverified.

1. **The moderation queue is unreachable end to end.** No environment can create a moderator session. `infrastructure/lib/backend-stack.ts` (lines 177-179) hard-codes `DEMO_AUTH_ENABLED`, `DEMO_NON_PRIVILEGED_ENABLED`, and `DEMO_PRIVILEGED_ENABLED` to `"false"` for every function, and the Local_Mode client rejects every non-guest entry with `DEMO_ACCESS_DENIED` (`frontend/src/lib/local/client.ts` line 79). The queue and review UI are covered only by component and handler tests.
2. **CDK `moderationEnabled` does not turn on the frontend.** `infrastructure/lib/frontend-stack.ts` (lines 175-178) sets `VITE_MODERATION_ENABLED`, `VITE_STATUS_ENABLED`, `VITE_GAME_ENABLED`, and `VITE_FILE_LIBRARY_ENABLED` to `"false"` unconditionally. With `-c moderationEnabled=true` the synthesized Amplify branch still had `VITE_MODERATION_ENABLED=false`, so a deployed build would have backend moderation routes but no report control or queue.
3. **Status, game, and demo access have no CDK switches.** Backend `STATUS_ENABLED` and `GAME_ENABLED` are hard-coded `"false"` (`backend-stack.ts` lines 173-174), and there is no context value for them or for the frontend flags.
4. **Backend `STATUS_ENABLED` is parsed but unused.** `shared/config.py` parses it (line 240) and reports it in `safe_diagnostics` (line 265), but no route or service reads it. `GET /system/status` is a P0 route and is always on.
5. **`/system/status` can report `ai.status: live` after verification has expired.** `services/status.py` (lines 84-93) returns the stored health status without the 7-day age check that the Sysop applies before going live, so after expiry the status screen can show `LIVE` while the Sysop answers in fallback.
6. **`SysopFallback` and `ToolCalls` metrics are never emitted.** `shared/metrics.py` defines `emit_sysop_fallback` and `emit_tool_outcome`, but nothing outside `metrics.py` and `test_metrics.py` calls them.
7. **`X-Request-Id` may not match the HTTP API access-log request ID (unverified).** `shared/request_context.py` `REQUEST_ID_RE` (`^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$`) rejects `=`. API Gateway HTTP API request IDs typically end in `=`, in which case the handler would generate its own ID. Not confirmed against a real request.
8. **Model verification is not wired to a Lambda.** `services/model_verification.py` runs manually only (`docs/deployment.md` section 10).
9. **`dynamodb:LeadingKeys` conditions are not applied** to any role (design 3.2).
10. **No reconciliation schedule and no stale search-entry cleanup.** Counter reconciliation runs only when invoked; reads skip stale search candidates but nothing removes them.
11. **`flag_post` through the Sysop uses the Sysop rate limit.** `POST /sysop/chat` consumes the `sysop` window (30 per hour, `handlers/sysop.py` line 71). Reports created by `flag_post` do not consume the `report` window (10 per minute) that `POST /posts/{postId}/report` uses (`handlers/moderation.py` line 68).
12. **Nothing is deployed and no live Bedrock call has been made.** All results here are local.

Limitations carried over from `checkpoint-p0.md` that still apply: `frontendOrigin` must be updated to the Amplify URL after the first deploy; one session per demo handle; `GET /boards/{boardId}` and `/system/status` return extra `unavailable` and `observedAt` members; logout returns 204 without a valid session.

## Changes made during this checkpoint

- Added `frontend/e2e/p1-local.spec.ts` (repeatable P1 Local_Mode walk; skips unless the three P1 flags are `true`).
- Added this file.
- No application, backend, or infrastructure code was changed, because no check failed.
