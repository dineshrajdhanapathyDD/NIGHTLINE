# Live deployment check (dev, us-east-1)

This file has three entries. The [final redeploy](#final-redeploy-2026-12-03-after-1835-utc) is the latest: a code-only Sysop fix, a passing live smoke walk, and four warm `live` answers. The [fix deploy and second check](#fix-deploy-and-second-check-2026-12-03-1825-1835-utc) (about 18:25-18:35 UTC) recorded **the first live Bedrock answer (`LIVE AI`) and the Amplify security and download headers being served.** The [first check](#first-check-2026-12-03-about-1808-1812-utc) (about 18:08-18:12 UTC, all Sysop answers `FALLBACK`, no custom headers) is kept below as history.

## Final redeploy (2026-12-03, after 18:35 UTC)

Performed by the account owner with approval, recorded here as reported. The exact time and the `cdk diff` output were not stored in this folder.

- Change: Lambda code update only (Sysop ungrounded-answer fix). No IAM changes and no resource replacements. The deploy succeeded.
- Live smoke walk (`frontend/e2e/live-smoke.spec.ts` with `playwright.live.config.ts`): **passed**. The smoke post persisted, the Sysop answer had 5 citations, and `/status` showed AI `LIVE` and `BACKEND ONLINE`.
- The walk's Sysop answer was **`FALLBACK`** with reason `LIVE_AI_INVALID_OUTPUT`: the Nova Lite reply was not valid JSON, on a cold start. The fallback answered in the same request, as designed.
- Four warm questions sent afterwards directly to the API all answered **`mode: live`**, with 5, 3, 3, and 2 citations.

Not verified in this entry: the live success rate beyond these five requests (one cold fallback, four warm live), whether cold starts regularly produce invalid JSON, Sysop log entries and Bedrock metrics for these requests, `npm run readback`, and every performance target.

## Fix deploy and second check (2026-12-03, 18:25-18:35 UTC)

### Fix deploy

Performed by the account owner with approval, recorded here as reported.

- `cdk diff` (`cdk-diff-fix1.txt`) showed only: Lambda code updates; sysop `MemorySize` 512 → 1024; Amplify `CustomHeaders` rewritten in the non-monorepo format, with the app's `EnvironmentVariables` removed. No IAM changes and no resource replacements.
- The deploy succeeded.

### Frontend upload (manual Amplify zip)

| Job | Zip command | Zip entries | Result |
| --- | --- | --- | --- |
| 3 | `tar -a -c -f <zip> -C dist .` | `./`-prefixed (`./index.html`, `./assets/...`) | `/` and `/index.html` returned 404 |
| 4 | `tar -a -c -f <zip> *`, run from inside `frontend/dist` | `assets/`, `index.html`, `library/...` (no prefix) | `/` returned 200 |

Correct Windows command, now in `docs/deployment.md` section 9: `Push-Location frontend\dist; tar -a -c -f $zip *; Pop-Location`, then check that `tar -tf $zip` shows no `./` prefix and no backslashes.

### Headers

| URL | Observed |
| --- | --- |
| `/` | `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`; `x-content-type-options: nosniff`; `referrer-policy: strict-origin-when-cross-origin`; `strict-transport-security: max-age=31536000; includeSubDomains`; `x-frame-options: DENY`; `permissions-policy: camera=(), microphone=(), geolocation=(), payment=()` |
| `/library/nightline-user-guide.txt` | `Content-Type: text/plain; charset=utf-8`; `Content-Disposition: attachment; filename="nightline-user-guide.txt"`; `nosniff` |

This confirms the first check's inference: the monorepo-format header rules were not applied to the manual deployment, and the non-monorepo rules are.

### Live browser walk

| Item | Value |
| --- | --- |
| Command (`frontend/`) | `$env:NIGHTLINE_LIVE_URL="https://main.d27nhzl56ov4vd.amplifyapp.com"; npx playwright test -c playwright.live.config.ts` |
| Result | **1 passed, 40.7 s** |
| Guest handle | `smoke_mx7wzhlg` |
| Smoke thread | `/threads/b67a8c95-d1ed-4033-aa81-43cb47bba75a` |
| Persistence | `GET /api/posts/<id>` returned 200 with the root post and the reply |
| Sysop | **Mode `LIVE AI`**, availability `Live AI is available.`, 40-word answer, 5 citations; the opened citation was `/threads/5eed0000-0000-4000-8000-000000000011` |
| `/status` | Boards 5, Threads 13, Messages 33, AI `LIVE`, `BACKEND ONLINE`, Version `UNAVAILABLE` |
| `/library` | 5 files `AVAILABLE` |
| Logout | `GET /api/sessions/current` afterwards returned 401 |

This is the **first observed live Bedrock answer** on the deployment (model `amazon.nova-lite-v1:0`, us-east-1). The deterministic fallback remains in place for any live failure.

Data left in the deployment by this walk: one TECH_TALK root post and one reply in thread `b67a8c95-d1ed-4033-aa81-43cb47bba75a`, and the logged-out guest session `smoke_mx7wzhlg`.

### Not verified in the second check

- Which change made the live answer succeed (sysop memory 512 → 1024 MB, the Lambda code update, or a warm Lambda). Not established.
- Sysop log entries (`reasonCategory`, live-phase latency) and Bedrock metrics for the live request. Not inspected.
- How often live answers succeed. One live answer was observed; no rate was measured.
- `npm run readback` after the fix deploy. Not recorded.
- API response headers on `/api/*` after the fix deploy. Not rechecked.
- The other items under the first check's "Not verified" list that are not covered above (moderation, demo access, MCP, performance targets, alarms and dashboards, other browsers and mobile layouts).

## First check (2026-12-03, about 18:08-18:12 UTC)

History. The headers and Sysop results in this section were superseded by the second check above.

Result: **the deployed P0 path works end to end in a real browser, but the Sysop answered in `FALLBACK` on every observed request, and none of the Amplify custom headers (security headers, library download headers) are served.** Nothing was changed in AWS during this check. Every AWS command in this file was read-only (`sts get-caller-identity`, `amplify get-app`/`get-branch`/`list-jobs`, `logs describe-log-groups`/`filter-log-events`, `cloudwatch get-metric-statistics`).

### Deployment facts

Steps 1 to 5 were performed by the account owner before this check and are recorded here as reported; the stack outputs are in `cdk-outputs.json` in this folder. The diffs for steps 1 and 2 are no longer kept in the repository; the fix deploy's diff is `cdk-diff-fix1.txt`.

| Item | Value |
| --- | --- |
| Account / Region | <account-id> / us-east-1 (account confirmed read-only with `aws sts get-caller-identity`) |
| Frontend | https://main.d27nhzl56ov4vd.amplifyapp.com (Amplify app `d27nhzl56ov4vd`, branch `main`, platform `WEB`, manual zip deployment) |
| API | https://kl34zyijm9.execute-api.us-east-1.amazonaws.com/ (HTTP API), reached same-origin through the Amplify `/api/<*>` rewrite |
| Stacks | `nightline-dev-data`, `nightline-dev-backend`, `nightline-dev-frontend` (`cdk-outputs.json`) |
| Deploy context | `env=dev`, `frontendOrigin=https://main.d27nhzl56ov4vd.amplifyapp.com`, `liveAiEnabled=true`, `bedrockModelId=amazon.nova-lite-v1:0`, `statusEnabled=true`, `gameEnabled=true`, `fileLibraryEnabled=true`; moderation off; demo access off |

Steps performed, as reported by the owner:

1. `cdk diff` reviewed and approved, then deploy.
2. Redeploy with the real `frontendOrigin`.
3. Seed through the maintenance function: 5 boards, 29 posts created.
4. `verify-model`: status `live`, checked 2026-12-03T17:57:05.366Z. This job is control-plane only (`get_foundation_model` in `backend/services/model_verification.py`); it does not call the model. CloudWatch `AWS/Bedrock` metrics for `amazon.nova-lite-v1:0` show no invocation between 17:50 and 18:07 UTC, which matches that.
5. Manual Amplify frontend upload. Job 1 (started 2026-12-03 18:02:39 UTC) reached `SUCCEED` but did not serve assets: Windows `Compress-Archive` wrote the zip entries with backslash paths. Job 2 (started 18:04:18 UTC), zipped with `tar -a`, serves them. `aws amplify list-jobs` shows both jobs as `SUCCEED`.

### Live browser walk (first check)

| Item | Value |
| --- | --- |
| Spec | `frontend/e2e/live-smoke.spec.ts` with `frontend/playwright.live.config.ts` (no web server; `baseURL` from `NIGHTLINE_LIVE_URL`; skips when unset) |
| Command (`frontend/`) | `$env:NIGHTLINE_LIVE_URL="https://main.d27nhzl56ov4vd.amplifyapp.com"; npx playwright test -c playwright.live.config.ts --reporter=list` |
| Time | about 2026-12-03 18:08 UTC (Sysop request logged 18:08:29-18:08:38 UTC) |
| Browser | Playwright 1.65.2 Chromium |
| Result | **1 passed (33.5 s test, 39.0 s total)**, all 12 steps passed |

| Step | Result | Observed |
| --- | --- | --- |
| 01 Connection screen | Pass | `BBS ONLINE`, `data-status="online"`, no `LOCAL MODE` badge |
| 02 Enter BBS | Pass | `/enter` |
| 03 Guest entry | Pass | Handle `smoke_mx7vbbnl`, header `smoke_mx7vbbnl [guest]` |
| 04 TECH_TALK and a thread | Pass | Board list had posts; first thread opened with its root post |
| 05 Root post | Pass | Title `Smoke test <ISO timestamp>`, thread `/threads/9ef30d46-81a7-4301-9cd7-39441be59d1f` |
| 06 Reply | Pass | `Reply posted.`, reply shown in the thread |
| 07 Reload, persistence | Pass | Full page load of the thread shows the root post and reply and the restored session; localStorage and sessionStorage do not contain the title; `GET /api/posts/9ef30d46-...` returned 200 with the title and the reply |
| 08 Sysop | Pass (mode `FALLBACK`) | Badge `FALLBACK (real posts, no generative AI)`; availability text `The live AI did not respond in time.` (reason `LIVE_AI_TIMEOUT`, see below); answer 62 words; 5 citations; no `LOCAL MODE - SAMPLE DATA` label. The first citation (`/threads/9ef30d46-...`, the smoke thread) opened a real thread |
| 09 `/status` | Pass | Boards `5`, Threads `12`, Messages `31`, AI `LIVE`, Backend `BACKEND ONLINE`, Version `UNAVAILABLE`; no Local_Mode label. Counts are the owner's 5/11/29 plus this walk's root post and reply |
| 10 `/game` | Pass | `NIGHTLINE CODEBREAKER`, `Attempts remaining: 10 of 10` |
| 11 `/library` | Pass | 5 entries `AVAILABLE` (the UI checks size and SHA-256), none `UNAVAILABLE` |
| 12 Logout | Pass | Header identity gone; `GET /api/sessions/current` afterwards returned 401 |

Data left in the deployment by this check: one TECH_TALK root post titled `Smoke test <timestamp>` (thread `9ef30d46-81a7-4301-9cd7-39441be59d1f`), one reply, and two guest sessions (`smoke_mx7vbbnl` and `smoke_api_<unix seconds>`, both logged out). They were not removed; there is no delete path in P0.

### Headers (read-only `curl.exe -s -D - -o NUL <url>`, 2026-12-03 18:09 UTC)

| URL | Expected | Observed |
| --- | --- | --- |
| `/` | CSP, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, HSTS, `X-Frame-Options: DENY`, `Permissions-Policy` | **None present.** `Content-Type: text/html`, `Cache-Control: public, max-age=0, s-maxage=31536000`, `Server: AmazonS3`, CloudFront headers only |
| `/library/nightline-user-guide.txt` | `Content-Type: text/plain; charset=utf-8`, `Content-Disposition: attachment; filename="nightline-user-guide.txt"`, `nosniff` | **Not applied.** `Content-Type: text/plain` (no charset), no `Content-Disposition`, no `nosniff` |
| `/library/manifest.json` | security headers | None; `Content-Type: application/json` |
| `/api/boards` | `Cache-Control: no-store`, `nosniff`, `X-Request-Id` | Present: `Cache-Control: no-store`, `x-content-type-options: nosniff`, `x-request-id: H0h8HjPHoAMEM_A=` (equals `apigw-requestid`). Amplify security headers are absent here too |

`aws amplify get-app --app-id d27nhzl56ov4vd --region us-east-1 --query app.customHeaders` (read-only) shows **the rules exist on the app**: the `**` pattern with all six security headers, and one rule per library file (5) with `Content-Type`, `Content-Disposition`, and `nosniff`. They are written in the monorepo format (`applications: - appRoot: frontend`), and the app has the `AMPLIFY_MONOREPO_APP_ROOT` environment variable. The branch's last deployment (job 2) was a manual zip with no app root. Likely cause: Amplify does not match monorepo-format header rules to a manual deployment. This is an inference and was not confirmed; Amplify's docs say a manual-deploy app must be deployed again after headers change, and job 2 came after the stack created the rules. The rules were not changed.

### Sysop live check

Log group `/aws/lambda/nightline-dev-sysop`, read with `aws logs filter-log-events`. Bedrock metrics from `cloudwatch get-metric-statistics` (namespace `AWS/Bedrock`, `ModelId=amazon.nova-lite-v1:0`, 60 s periods).

| Request | Source | Mode | `reasonCategory` | Live phase | Total |
| --- | --- | --- | --- | --- | --- |
| `H0h0ajA5IAMES5g=`, 18:08:29 UTC (cold start, init 758 ms) | Browser walk | fallback | `LIVE_AI_TIMEOUT` | 8,496 ms | 8,924 ms, HTTP 200 |
| `H0iZIgD_oAMEbOg=`, 18:12:22 UTC (warm) | `curl.exe` POST `/api/sysop/chat` with a new guest session | fallback | `LIVE_AI_PROVIDER_ERROR` | 3,594 ms | 3,724 ms, HTTP 200, 5 citations |
| `H0iZyge9IAMEV0Q=`, 18:12:26 UTC (warm) | same | fallback | `LIVE_AI_PROVIDER_ERROR` | 3,873 ms | 4,079 ms, HTTP 200, 5 citations |

Bedrock metrics for those minutes:

| Minute (UTC) | Invocations | Latency sum / max (ms) | Output tokens sum / max | Input tokens sum / max | Client / server errors, throttles |
| --- | --- | --- | --- | --- | --- |
| 18:08 | 2 | 3,282 / 2,657 | 458 / **400** | 6,737 / 4,571 | none |
| 18:12 | 4 | 6,424 / 2,690 | 928 / **400** | 13,129 / 4,585 | none |

What this shows:

- Bedrock access works: 6 invocations, no client errors, server errors, or throttles. In each request the model made one tool call (`get_recent_posts` appears in the logs during the live phase) and then a second turn.
- The maximum output per invocation was exactly **400 tokens** in both minutes (the 18:12 sum of 928 fits two 400-token answer turns plus two short tool-call turns, but per-invocation values are not available), which is the configured cap (`DEFAULT_MAX_OUTPUT_TOKENS = 400`, `backend/agents/strands_adapter.py:70`). Strands 1.69.0 raises `MaxTokensReachedException` when the stop reason is `max_tokens` (`strands/event_loop/event_loop.py:297`), and the adapter maps any unexpected exception to `LIVE_AI_PROVIDER_ERROR` (`strands_adapter.py:479-482`). **Likely cause of the warm fallbacks: the answer turn hits the 400-token cap and is cut off.** The log entries do not record the exception class, so this is inferred from the token counts, not observed directly.
- The cold request spent about 6.5 s between request start and the end of the first tool call, while Bedrock latency for both calls summed to 3.3 s, and the 8.5 s live window expired (`LIVE_AI_TIMEOUT`). The remaining time is outside Bedrock (likely cold-start setup of Strands and the Bedrock client) and was not measured.
- The fallback ran in the same request each time, with real posts and citations, as designed. `/status` shows AI `LIVE` because it reports the stored verification record, not recent answer outcomes.

So **no live AI answer had been observed** in this deployment at the time of the first check (one was observed in the second check above). No infrastructure or code was changed. Possible fixes for the owner to decide (each needs a code or context change, review, and an approved deploy): raise the output-token cap (ceiling 1,000), shorten the required JSON answer, and log the exception class as a safe category.

### Not verified (first check)

- A live (`mode: live`) Sysop answer. Not observed.
- Amplify security and download headers on any path. Not served; cause inferred, not confirmed.
- `npm run readback` was not run in this check.
- Moderation (off; no moderator session can be created because demo access is off) and demo access (off).
- MCP adapter (local only; not deployed).
- Performance targets. The latencies above are single observations, not measurements against targets.
- CloudWatch alarms and dashboards were not inspected.
- Behaviour from browsers other than Chromium, and mobile layouts, on the deployment.
