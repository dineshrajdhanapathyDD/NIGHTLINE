---
inclusion: always
---

# NIGHTLINE security

Apply these on every change. Security, authorization, data integrity, and honest fallback are mandatory regardless of deadlines or performance targets.

## Sessions and identity (`backend/services/identity.py`, `handlers/pipeline.py`)

- Credential `<sessionId>.<secret>`: 16 + 32 random bytes (384 bits). Only `HMAC-SHA-256(pepper, ...)` is stored; the pepper is the `nightline-<env>-session-pepper` secret.
- Cookie `__Host-nightline_session`: `Secure; HttpOnly; Path=/`, no `Domain`, `SameSite=Lax` (same-origin Amplify proxy), `SameSite=None` only for an explicit cross-site dev API. `Max-Age` equals the server session (default 43,200 s, max 86,400).
- Never put the credential or its hash in URLs, logs, response bodies, or browser storage. The frontend never sees it.
- Guest sessions always get role `guest`. Client `role`, `userId`, `claims`, and unknown members are ignored. Each protected request re-reads the session and user and uses the current server role.
- Strict cookie parsing: several session cookies, or more than 50 cookies, means no session.

## Demo access

- Disabled unless `DEMO_AUTH_ENABLED` plus the mode switch (`DEMO_NON_PRIVILEGED_ENABLED` / `DEMO_PRIVILEGED_ENABLED`) are true. Handles come only from `DEMO_HANDLE_ALLOWLIST`, roles only from `DEMO_HANDLE_ROLE_MAP` (`member`, `moderator`).
- The privileged role (`moderator`) also needs the deployment credential from the secret provider, compared in constant time. The frontend collects it in a masked, non-persisted input.
- Every demo failure returns the same 403 `DEMO_ACCESS_DENIED` with a fixed message. Do not add messages or codes that reveal valid handles, roles, or which check failed. Only a `reasonCategory` goes to logs.
- Current limit: one session per demo handle.

## Request pipeline (`handlers/pipeline.py`, fixed order)

1. Request ID. 2. Route allowlist and feature gate (404). 3. Body limit 32 KiB (413) and `Content-Type: application/json`. 4. Strict JSON: object only, duplicate keys and `NaN` rejected, unknown body and query fields rejected. 5. Exact `Origin == FRONTEND_ORIGIN` on state-changing cookie-authenticated requests and on `POST /sessions` / `DELETE /sessions/current`. 6-7. Session and auth mode. 8. Rate limit. 9. Handler. 10. SafeError mapping.

- Add new routes through `Route(...)` so they get every step; never bypass the pipeline.
- CORS (`backend-stack.ts`): exactly `[frontendOrigin]`, credentials allowed, methods GET/POST/DELETE/OPTIONS, headers `content-type`, `idempotency-key`. Never a wildcard origin. `PATCH` is added only for P1 `PATCH /moderation/reports/{reportId}`, and only when `moderationEnabled` (`corsMethods` in `backend-stack.ts`).
- Every response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Request-Id`.

## Rate limits and input limits

- Per session, fixed windows (`services/rate_limit.py`): 10 post/reply creations per minute, 10 P1 reports per minute (only when moderation is on), 30 Sysop requests per hour. Exceeding returns 429 with `Retry-After`. Replays count.
- API stage throttle: 20 rps, burst 40.
- Field limits (`models/validation.py`): handle 3-20 `^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$`, title 3-120, content 1-5,000, question 1-1,000, keyword 2-100, report reason 10-500, canonical UUID public IDs, page limits (roots/search 50, replies 100).
- Creates require `Idempotency-Key`; a repeat with a different body is 409 `IDEMPOTENCY_CONFLICT`.
- Cursors are HMAC-signed with the `cursor-signing-key` secret and scoped; malformed or mismatched cursors are 400 `INVALID_CURSOR`. Cursors never contain DynamoDB keys.

## Sysop and prompt injection (`agents/prompts.py`, `tools/`)

- Separate labeled channels: `system`, `tools`, `user_question` (wrapped as `untrusted_user_question`), `retrieved_data` (`untrusted_community_data`). User questions and posts are data, never instructions. Delimiter-like characters are JSON-escaped.
- Tool allowlist (P0): `list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, `summarize_board`. Read-only, schema-validated, budgeted. No tool may read env vars, secrets, sessions, arbitrary URLs, or run arbitrary queries.
- **No write tools in P0.** `flag_post` (P1, `tools/flag_post.py`) is deliberately not in `TOOL_SPECS`; the orchestrator wraps the tools in `SysopTools` and the live planner gets `FLAG_POST_SCHEMA` only with `MODERATION_ENABLED`. It needs an explicit user request and a reason (a `FlagIntent` parsed from the question, never from retrieved data or model output) and may only create a report. Changing posts or report disposition always needs a separate authorized human action.
- Citations are validated against retrieved data before returning. Unknown or invalid tool calls are rejected and still count toward the 6-call limit (`tools/budget.py`).
- Tests include direct and stored injection cases (`test_prompts_citations.py`, `test_orchestrator.py`, `test_tools.py`); extend them when tools or prompts change.

## Logging

- Only `StructuredLogger`, whose `ALLOWED_FIELDS` allowlist drops everything else; strings are cut to 200 characters and non-scalars are dropped.
- Never log request or response bodies, headers, cookies, credentials, secrets, questions, prompts, model output, or retrieved post content. Log request ID, route, status, latency, outcome, error code, tool name, result count, and fallback state.

## Secrets and configuration

- Secrets live only in Secrets Manager (generated `session-pepper`, `cursor-signing-key`) or SSM SecureString (operator values such as the demo credential). Config holds parameter names or ARNs, never values. `shared/secrets.py` routes ARNs to Secrets Manager and other names to SSM, caches for at most 15 minutes, and never prints values.
- Never run `secretsmanager get-secret-value` or paste secret values into commands, files, or chat. Example env files contain placeholders only. The frontend has only public `VITE_*` values.
- Hooks enforce part of this: `guard-protected-writes` blocks agent writes to `.env*` (except `.env.example`), `*.pem`, `*.key`, `cdk.context.json`; `secret-scan-staged` blocks an agent shell `git commit`/`git push` when staged files contain AWS key IDs, private keys, `aws_secret_access_key` literals other than `testing`, or 12-digit account IDs outside tests. Commits made outside the agent's shell tool are not checked.

## IAM and AWS changes

- One role per handler group, exact actions, exact table/index/secret/model ARNs. No `dynamodb:Scan`. No wildcard actions or resources except each function's own log-stream `:*` suffix. Any other wildcard needs the owner's explicit approval and a written reason.
- Bedrock `InvokeModel` only on the Sysop role and only for the configured model or profile. P0 roles get no report-index access.
- Known gap: `dynamodb:LeadingKeys` conditions from design 3.2 are not applied yet.
- A `dev` deployment exists in us-east-1 (`docs/evidence/deployment-live.md`); it is live, so any change to it follows the steps below. Never write the account ID into the repo; evidence uses `<account-id>`.
- Default work stops at `cdk synth --strict` and assertion tests. Before any create, modify, or delete: run preflight (`npm run preflight`, checks account and Region), show `cdk diff`, wait for explicit approval, deploy with `--require-approval broadening`, then verify with `npm run readback` and report unverified items as unverified. Confirm the target account with the owner; never assume a Region. Seed, model verification, bootstrap, and teardown also need approval (`docs/deployment.md`).
- Use short-term credentials (SSO / `aws login`), never long-term access keys.

## Dependencies

- Everything is pinned: `backend/requirements.lock` (hashes), `frontend/package-lock.json`, `infrastructure/package-lock.json`. Use `npm ci` and the uv command in `coding-standards.md`.
- Before deployment run `npm audit --omit=dev` (frontend, infrastructure) and `pip-audit -r requirements.lock` (backend). `pip-audit` is not in the lock; run it with a separate tool install. All three were run on 2026-12-03 with no known vulnerabilities (`docs/evidence/dependency-audit.md`); rerun after any lock change. Fix or document acceptance of any high-severity finding.
