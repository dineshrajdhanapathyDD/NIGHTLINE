# NIGHTLINE operations runbook

Status: **not exercised.** Nothing in this runbook has been run against a deployed environment. No NIGHTLINE stack has been deployed, no log group or metric has been observed, and no live Bedrock call has been made (`docs/evidence/checkpoint-p0.md`). Field names, event names, metric names, and reason codes below were checked by reading the code at the paths given. The CloudWatch queries and the alarm suggestions are untested. Record real observations in `docs/evidence/` and correct this file when they differ.

Requirements: 18.9, 23.5, 23.7. Deployment, read-back, rollback, and teardown commands live in `docs/deployment.md`; this file points to them rather than repeating them.

Every command here is read-only unless marked otherwise. Changes (redeploy, restore, model verification, seed) need the approval flow in `docs/deployment.md`. Use short-term credentials, confirm the account and Region with the owner first, and never read secret values.

## 1. Health checks

### `GET /system/status`

Public route on the `community-read` function. No session needed. With a valid session cookie, `sessionHandle` is filled in. The connection screen calls it and shows `BBS ONLINE` only after it succeeds. The route is always on. `STATUS_ENABLED` / `VITE_STATUS_ENABLED` only control the P1 status screen in the frontend.

```powershell
# Through the Amplify proxy (same origin as the browser). Read-only.
Invoke-RestMethod -Uri "$env:FRONTEND_ORIGIN/api/system/status" | ConvertTo-Json -Depth 4
```

The body is built in `backend/services/status.py` (`StatusService.status`):

| Field | Values | Meaning |
|---|---|---|
| `bbsName` | `"NIGHTLINE"` | Constant. |
| `sessionHandle` | handle or `null` | Handle of the caller's valid session; `null` without one. |
| `counts.boards` | integer or `null` | Active boards among the five fixed board records. |
| `counts.threads`, `counts.messages` | integer or `null` | Sums of the maintained board counters. `null` when any board record is missing or a counter is not a valid number. Never reported as `0` in that case. |
| `ai.status` | `live`, `fallback`, `unavailable` | `live`: the stored AI health item says `live` **and** live AI is configured. `fallback`: no health item, or live AI not configured; the Sysop answers with the deterministic fallback. `unavailable`: the health item could not be read or has an unknown status. |
| `ai.checkedAt` | timestamp or `null` | When the stored health item was written. |
| `backend.status` | `online`, `degraded` | `degraded` means the board records could not be read (DynamoDB or permissions problem). A missing board record still gives `online` with `null` counts. |
| `serverTime`, `observedAt` | UTC timestamps | When the response was built. |
| `version` | string or `null` | `NIGHTLINE_VERSION` (`-c nightlineVersion=...`), else `null`. |
| `unavailable` | list | Names of fields that could not be verified: `counts.boards`, `counts.threads`, `counts.messages`, `ai`, `version`. |

**Known gap: `ai.status` does not check freshness, model, or Region.** The Sysop uses live AI only when the stored item is `live`, matches the configured model and Region, and is at most 7 days old (`live_ai_ready` in `backend/agents/strands_adapter.py`, `HEALTH_MAX_AGE`). `StatusService` checks only `live` plus "live AI configured". After 7 days without re-verification, `/system/status` can still say `live` while every Sysop answer is `fallback` with reason `LIVE_AI_NOT_VERIFIED`. Compare `ai.checkedAt` with the current time.

What healthy looks like (expected, never observed): HTTP 200, `backend.status` `online`, three integer counts, `unavailable` empty or `["version"]`, and `ai.status` `fallback` (fallback-only deployment) or `live` with `ai.checkedAt` less than 7 days old.

### Deployment read-back

`npm run readback` in `infrastructure/` (`docs/deployment.md` section 7) checks stacks, table, indexes, PITR, TTL, AI health item, functions, routes, throttling, secrets (existence only), log retention, and Amplify. Report `unverified` items as unverified.

### Sysop check

Ask the Sysop a question from a guest session. Every answer carries `mode` (`live` or `fallback`) and `availability.reason`. Section 4.4 lists the reasons.

## 2. Find the logs for one request

### Get the request ID

- Every API response has an `X-Request-Id` header (`handlers/pipeline.py`). Error bodies also carry it as `error.requestId`, and the frontend error notice shows it as `Request ID: <id>`.
- The pipeline reuses API Gateway's `requestContext.requestId` only when it matches `^[A-Za-z0-9][A-Za-z0-9_=-]{7,63}$` (`shared/request_context.py`). Otherwise it generates its own ID. The pattern allows `=` (after the first character) because HTTP API request IDs can end in `=` padding, so `X-Request-Id` should equal the `requestId` in the API access log. **Unverified:** not yet confirmed against a real deployed request.

### Where the logs are

| Log group | Contents |
|---|---|
| `/aws/lambda/nightline-<env>-session` | `POST /sessions`, `GET /sessions/current`, `DELETE /sessions/current` |
| `/aws/lambda/nightline-<env>-community-read` | boards, threads, search, `/system/status` |
| `/aws/lambda/nightline-<env>-community-write` | `POST /posts`, `POST /posts/{postId}/replies` |
| `/aws/lambda/nightline-<env>-sysop` | `POST /sysop/chat` |
| `/aws/lambda/nightline-<env>-moderation` | P1 report and queue routes, only with `-c moderationEnabled=true` |
| `/aws/lambda/nightline-<env>-maintenance` | seed and reconcile |
| `/aws/apigateway/nightline-<env>-api-access` | API access log: `requestId`, `routeKey`, `status`, `responseLength`, `responseLatency`, `integrationLatency` |

Retention is 30 days (90 in prod), set in `infrastructure/lib/backend-stack.ts`.

### Structured log fields

`StructuredLogger` (`backend/shared/logging.py`) writes one JSON line per entry. Every entry has `timestamp`, `level` (`DEBUG`, `INFO`, `WARNING`, `ERROR`), `event`, and `requestId`, plus `route` when the request has a route key. Any other field must be in `ALLOWED_FIELDS`:

`route`, `method`, `statusCode`, `latencyMs`, `outcome`, `errorCode`, `reasonCategory`, `toolName`, `toolLatencyMs`, `resultCount`, `fallback`, `mode`, `bounded`, `truncated`, `deniedToolCalls`, `coldStart`, `errorClass` (exception class name only, never its message).

There are no bodies, questions, prompts, model output, post content, cookies, headers, or handles in the logs. Do not add them while debugging.

Events emitted by the code:

| Event | Emitted by | Useful fields |
|---|---|---|
| `request.completed` | pipeline, once per API request. `WARNING` for 4xx, `ERROR` for 5xx | `statusCode`, `outcome` (`success` / `error`), `errorCode`, `latencyMs`, `method` |
| `request.unexpected_exception` | pipeline, a non-SafeError exception (returned as 503) | `reasonCategory=unhandled` |
| `handler.composition_failed` | composition, dependencies could not be built | `reasonCategory=configuration` |
| `cursor.keyring.unavailable` | composition, cursor key secret unreadable | `reasonCategory=secret_unavailable` |
| `session.created`, `session.logout` | identity service | `outcome`, `mode` (account kind) |
| `session.create.failed`, `session.resolve.failed` | identity service, pepper secret unreadable | `reasonCategory=pepper_unavailable` |
| `session.demo.denied` | identity service | `reasonCategory` (for example `mode_disabled`, `credential_not_configured`, `credential_missing`) |
| `sysop.request` | orchestrator, once per Sysop request | `mode`, `outcome` (`ok`, `invalid_context`, `unavailable`, P1 `flag_*`), `fallback`, `reasonCategory` (section 4.4), `errorCode`, `resultCount`, `latencyMs` |
| `sysop_live` | live adapter | `outcome` (`ok` / `unavailable`), `reasonCategory`, `latencyMs`, `resultCount`, `errorClass` (on unexpected live exceptions) |
| `sysop.tool` | each Sysop tool call | `toolName`, `toolLatencyMs`, `resultCount`, `outcome`, `bounded` |
| `model_verification` | verification job (manual run only) | `mode` (`live` / `fallback`), `outcome`, `reasonCategory` |
| `maintenance.rejected`, `maintenance.seed.completed`, `maintenance.reconcile.*` | maintenance | `outcome`, `reasonCategory`, `resultCount` |

The same log groups also contain Lambda platform lines (`START`, `END`, `REPORT`) and the EMF metric records from section 3. Filter on `ispresent(event)` to see only structured entries.

### CloudWatch Logs Insights queries (untested)

Select all `/aws/lambda/nightline-<env>-*` log groups, then:

```text
# Everything logged for one request ID
fields @timestamp, @log, level, event, route, method, statusCode, errorCode, outcome, reasonCategory, mode, fallback, toolName, latencyMs
| filter requestId = "<X-Request-Id value>"
| sort @timestamp asc
```

```text
# Error responses by route and code in the selected window
filter event = "request.completed" and statusCode >= 400
| stats count(*) as n by route, statusCode, errorCode
| sort n desc
```

```text
# Why the Sysop used the fallback
filter event = "sysop.request"
| stats count(*) as n by mode, outcome, reasonCategory
| sort n desc
```

```text
# Slowest requests
filter event = "request.completed"
| sort latencyMs desc
| limit 20
```

For the access log group, query `filter routeKey = "POST /posts" and status >= 400` and match by time when the request IDs differ.

## 3. Metrics (EMF)

`backend/shared/metrics.py` writes CloudWatch Embedded Metric Format records to stdout in namespace `NIGHTLINE`. Emission is on unless `NIGHTLINE_METRICS_ENABLED` is `false`, `0`, `no`, or `off`. No IDs, handles, bodies, or messages are used as dimensions.

| Metric | Unit | Dimensions | Emitted |
|---|---|---|---|
| `Requests` | Count | `route`, `outcome` | Yes, by the pipeline for every API request |
| `Errors` | Count (1 when status >= 400) | `route`, `outcome` | Yes |
| `ServerErrors` | Count (1 when status >= 500) | `route`, `outcome` | Yes |
| `Throttles` | Count (1 when status 429) | `route`, `outcome` | Yes |
| `LatencyMs` | Milliseconds | `route`, `outcome` | Yes |
| `SysopFallback` | Count | `route`, `outcome=fallback` | **No.** `emit_sysop_fallback` exists but is not called anywhere yet. |
| `ToolCalls` | Count | `tool`, `outcome` | **No.** `emit_tool_outcome` is not called anywhere yet. |
| `ToolLatencyMs` | Milliseconds | `tool`, `outcome` | **No**, same helper. |

Dimension values:

- `route`: the matched route template, for example `GET /boards/{boardId}` or `POST /sysop/chat`. Unknown routes become `unmatched`.
- `outcome` for request metrics: `success`, `client_error`, `throttled`, `server_error`. These differ from the `outcome` log field (`success` / `error`).
- `tool`: `list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, `summarize_board`, `flag_post`, else `unknown`.
- Tool `outcome`: `ok`, `invalid`, `error`, `denied`, `rejected`, `budget_exhausted`, `timeout`, else `other`.

Because every record carries both dimensions, CloudWatch stores each metric per `(route, outcome)` pair. Alarms have to target a specific pair or use metric math (`SUM(SEARCH('{NIGHTLINE,route,outcome} MetricName="ServerErrors"', 'Sum', 300))`).

Until `SysopFallback` is wired, count fallbacks with the `sysop.request` query in section 2.

### Suggested alarms (not created)

None of these exist. Create them only with approval, in CDK, with an SNS topic the owner chooses. Thresholds are starting points for a small demo workload.

| Alarm | Source | Suggested condition |
|---|---|---|
| Server errors | `ServerErrors`, summed over all routes and outcomes | Sum >= 5 in 5 minutes, 1 of 1 periods |
| Sysop server errors | `ServerErrors` for `route=POST /sysop/chat`, `outcome=server_error` | Sum >= 3 in 5 minutes (`SYSOP_UNAVAILABLE` means fallback retrieval also failed) |
| Throttling | `Throttles`, summed | Sum >= 20 in 5 minutes. Stage throttling (20 rps, burst 40) happens in API Gateway before Lambda, so it is not in this metric; see section 4.2. |
| Slow requests | `LatencyMs` p95 for `route=POST /sysop/chat`, `outcome=success` | p95 > 14,000 ms for 3 of 3 periods (request deadline is 14 s, Lambda timeout 15 s) |
| Lambda errors | `AWS/Lambda` `Errors` per `nightline-<env>-*` function | Sum >= 1 in 5 minutes (the pipeline turns exceptions into responses, so this catches crashes and timeouts) |
| AI health stale | none yet | No metric exists. Until the verification job is scheduled, put a calendar reminder 6 days after each run. |

## 4. Common failures

### 4.1 401 and 403

| Response | Cause | Check |
|---|---|---|
| 401 `UNAUTHENTICATED` (`Your session is missing or has expired...`) | No session cookie, expired session (default 12 h, max 24 h), deleted session, more than one session cookie, or more than 50 cookies in the request. The frontend shows the session-expired notice and asks to enter again. | `request.completed` with `errorCode=UNAUTHENTICATED`. Check that the browser has exactly one `__Host-nightline_session` cookie. The cookie value never appears in logs; do not copy it anywhere. |
| 403 `FORBIDDEN` on posts, replies, Sysop questions, `POST /sessions`, or `DELETE /sessions/current` | The `Origin` header is not exactly `FRONTEND_ORIGIN` (scheme, host, and port; no trailing slash). Typical after the first deploy, before `docs/deployment.md` section 8, or when browsing through a different hostname (custom domain vs. `amplifyapp.com`). | Compare the address bar origin with the Lambda `FRONTEND_ORIGIN` (`npm run readback` reports `FRONTEND_ORIGIN differs`). Fix by redeploying with the right origin (section 8). Browser CORS errors on the same calls have the same cause. |
| 403 `FORBIDDEN` on a P1 moderation call | The session's current server role is not `moderator`. Hiding the nav item is not authorization; the server checks the role on every call. | Expected for guests. |
| 403 `DEMO_ACCESS_DENIED` (`Demo access is not available.`) | Any demo-login failure. The message is deliberately the same for every cause. The CDK stack sets all `DEMO_*` flags to `false`, so every demo login is denied in a deployment from this repository. | `session.demo.denied` with `reasonCategory`. Do not add the cause to the response. |

### 4.2 429

| Source | How to tell | Meaning |
|---|---|---|
| Per-session limit (`services/rate_limit.py`) | JSON body `RATE_LIMITED` with `X-Request-Id` and `Retry-After` (seconds to the end of the fixed window); `request.completed` with `statusCode=429`; `Throttles` metric | `create`: 10 posts and replies per UTC minute. `sysop`: 30 Sysop questions per UTC hour. `report` (P1): 10 per minute. Every attempt counts, including idempotent replays and denied requests. Wait for `Retry-After`. |
| API stage throttle (20 rps, burst 40) | API Gateway returns 429 itself; no `X-Request-Id`, no Lambda log entry, no NIGHTLINE metric. The access log shows `status` 429. | Whole-API traffic above the stage limit. For a demo this usually means a retry loop or a load test. |

### 4.3 503

| Response | Meaning | Check |
|---|---|---|
| 503 `DEPENDENCY_UNAVAILABLE` (`A required service is temporarily unavailable.`) | An unexpected exception (mapped by `to_safe_error`, no `Retry-After`), a configuration problem at startup, an unreadable secret (session pepper or cursor key), or a storage failure while writing posts or reports (those two services add `Retry-After`). | Look for `request.unexpected_exception`, `handler.composition_failed`, `cursor.keyring.unavailable`, or `session.*.failed` with `reasonCategory=pepper_unavailable` for the request ID. For secrets, check that the secret exists and the function role can read it (`npm run readback`, `DescribeSecret` only). For DynamoDB, check table status and throttling in `AWS/DynamoDB`. |
| 503 `SYSOP_UNAVAILABLE` (`The Sysop is unavailable right now...`), retryable, `Retry-After: 5` | Live AI (if tried) failed **and** the fallback retrieval also failed. A live AI failure alone never causes this; it causes a fallback answer. | `sysop.request` with `outcome=unavailable` and an `errorCode` (`UNHANDLED` or the failing SafeError code). Usually a DynamoDB or budget problem on the read path. |
| 503 from API Gateway with no `X-Request-Id` | Lambda timed out (15 s) or failed before the pipeline ran. | `REPORT` lines with `Status: timeout` in the function's log group; `AWS/Lambda` `Errors` and `Duration`. |

### 4.4 Sysop fallback reasons

A fallback answer is a success (200) with `mode: "fallback"` and `availability: {"status": "degraded", "reason": <code>}`. The same code is in the `sysop.request` log entry as `reasonCategory`. Sources: `backend/agents/orchestrator.py`, `backend/agents/strands_adapter.py` (`LiveUnavailableReason`), `frontend/src/components/sysop/SysopResponse.tsx` (user-facing text).

| Reason | Meaning | Action |
|---|---|---|
| `LIVE_AI_DISABLED` | Live AI is not configured (`liveAiEnabled=false` or no model ID), or no live planner exists. This is the normal state of a fallback-only deployment. | None, unless live AI is intended; then `docs/deployment.md` section 10. |
| `LIVE_AI_NOT_VERIFIED` | Live AI is configured, but the stored health item is missing, not `live`, for a different model or Region, older than 7 days, or unreadable. | Run the verification job again (section 4.6). |
| `LIVE_AI_NOT_CONFIGURED` | The live adapter ran but found no model ID. Should not happen when `LIVE_AI_NOT_VERIFIED` checks pass; indicates a configuration mismatch between functions. | Compare `BEDROCK_MODEL_ID` and `LIVE_AI_ENABLED` across functions with `npm run readback`. |
| `LIVE_AI_SDK_UNAVAILABLE` | The Strands SDK could not be imported in the Sysop function. | Rebuild the Sysop asset (`npm run build:lambda`) and redeploy with approval. |
| `LIVE_AI_TIMEOUT` | The model did not answer inside the live window (8.5 s). | Occasional: expected. Frequent: check Bedrock latency and quotas for the model and Region. |
| `LIVE_AI_PROVIDER_ERROR` | Bedrock returned an error (access denied, throttling, validation), or any other unexpected live failure. | Check `sysop_live` entries (`errorClass` names the exception class), Bedrock model access, `bedrock:InvokeModel` on the Sysop role, and Bedrock service quotas. |
| `LIVE_AI_OUTPUT_LIMIT` | A model call stopped at the output-token cap (Strands `MaxTokensReachedException`, default cap 800 tokens per call). | Occasional: expected. Frequent: check Bedrock `OutputTokenCount`; the cap can be raised up to 1,000 in `backend/agents/strands_adapter.py`. |
| `LIVE_AI_INVALID_OUTPUT` | The model's answer failed validation (format or size). | Occasional: expected; the fallback answered. Frequent: review the prompt and model choice. |
| `LIVE_AI_INVALID_CITATIONS` | The model cited posts it did not retrieve in this request; the answer was discarded. | Same as above. This is the grounding check working. |
| `LIVE_AI_BUDGET_EXHAUSTED` | The per-request tool budget ran out during live planning (6 tool calls, 100 posts, 24,000 characters, 20 queries, or the 12.5 s retrieval deadline). | Occasional: expected. |
| `LIVE_AI_UNAVAILABLE` | Default reason of the fallback planner when none was passed. Not expected from the orchestrator. | Treat as a bug report with the request ID. |
| `FLAG_REQUEST_SERVER_HANDLED` | P1 only: a flag request was handled by the server instead of the model. | None. |
| `LOCAL_MODE` | Frontend Local_Mode only; never from the backend. | None. |

### 4.5 400 `INVALID_CURSOR`

Message: `The page cursor is invalid or expired. Start again from the first page.` Cursors are HMAC-signed and scoped (`backend/shared/cursors.py`). Any decode failure gives this code with no detail: malformed or oversized cursor, unknown key ID after a cursor key rotation, bad signature, cursor reused on another board, thread, query, or direction, or an expired search cursor (search snapshots last 15 minutes). The client should drop the cursor and load the first page again. A burst right after a key change is expected. A steady stream from one route means a client is building or reusing cursors wrongly. Check with the error query in section 2 (`errorCode = "INVALID_CURSOR"`).

Related 400s: `VALIDATION_ERROR` (field limits, unknown fields, duplicate JSON keys, missing `Idempotency-Key`), `ROOT_POST_REQUIRED` (a reply ID where a thread root is needed). 409 `IDEMPOTENCY_CONFLICT` means a reused `Idempotency-Key` with a different body. 413 `PAYLOAD_TOO_LARGE` means a body over 32 KiB.

### 4.6 Bedrock verification stale after 7 days

Symptom: live AI was working, then every answer is `fallback` with `LIVE_AI_NOT_VERIFIED`, about 7 days after the last verification. `/system/status` may still show `ai.status: live` (section 1 gap); `ai.checkedAt` shows the age.

Cause: the verification job (`backend/services/model_verification.py`) is not wired to any Lambda or schedule. It runs only by hand, and its `live` result counts for 7 days (`HEALTH_MAX_AGE`).

Fix: run the job again with approval, as in `docs/deployment.md` section 10. It prints `live None <timestamp>` on success or `fallback <REASON>` on failure. Its reasons: `LIVE_AI_DISABLED`, `MODEL_NOT_CONFIGURED`, `REGION_NOT_CONFIGURED`, `REGION_MISMATCH`, `MODEL_NOT_FOUND`, `MODEL_IDENTIFIER_MISMATCH`, `MODEL_NOT_ACTIVE`, `MODEL_UNSUPPORTED`, `ACCESS_DENIED`, `VERIFICATION_THROTTLED`, `VERIFICATION_FAILED`. Then run `npm run readback` and check the `AI health` item. Until the job is scheduled, rerun it at least every 6 days while live AI is wanted.

## 5. Rollback, redeploy, and data restore

All of these change AWS resources and need approval. The commands are in `docs/deployment.md`:

| Situation | Section in `docs/deployment.md` |
|---|---|
| Failed deploy, stack stuck in `UPDATE_ROLLBACK_FAILED` | 12, "Failed deploy" |
| Roll back the application to a known-good revision | 12, "Application rollback" (sections 3 to 7 with the earlier revision) |
| Roll back the frontend | 12, "Frontend rollback", and 9 |
| Wrong `FRONTEND_ORIGIN` (403s, CORS errors) | 8 |
| Restore table data (PITR restores to a new table) | 12, "Data restore" |
| Reseed boards or reconcile counters | 11 |
| Re-verify the Bedrock model | 10 |
| Read back after any change | 7 |
| Teardown | 14 |

Keep `FRONTEND_ORIGIN` and the Bedrock context unchanged across redeploys. Never let a rollback replace the table; stop if `cdk diff` shows a replacement of `MainTable`.

## 6. Not exercised

None of the following has been done for this runbook: deploying a stack, calling a deployed `/system/status`, reading a NIGHTLINE log group, running the Logs Insights queries, seeing an EMF metric in CloudWatch, creating an alarm, triggering any failure in section 4 against AWS, running the model verification job, or rolling back. The behavior described comes from the code and its unit tests. Mark each item as verified only after it has been observed, and record the evidence in `docs/evidence/`.
