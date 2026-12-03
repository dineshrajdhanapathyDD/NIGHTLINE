# NIGHTLINE API reference

This document describes the HTTP API as the code implements it today. Sources: `backend/handlers/*.py` (`build_pipeline` and `Route(...)`), `backend/handlers/pipeline.py`, the services in `backend/services/`, `backend/models/public.py`, and `backend/shared/errors.py`. Where the code differs from design section 8.2 (`.kiro/specs/nightline/design.md`), the code is described and the difference is listed in [Differences from design 8.2](#differences-from-design-82).

Status: nothing is deployed. Every route below is exercised by backend unit tests against the in-memory repository (`docs/evidence/checkpoint-p0.md`: 491 backend tests passed at the P0 checkpoint). No route has been called against a deployed API Gateway, DynamoDB table, or Bedrock model.

## Conventions

### Base path

The browser calls `/api/<path>` on the frontend origin. The Amplify rewrite `/api/<*>` forwards to the HTTP API stage, so the application paths below have no `/api` prefix. In Local_Mode no HTTP request is made; `frontend/src/lib/local/client.ts` implements the same `ApiClient` contract in the browser.

### Priorities

| Label | Meaning |
|---|---|
| P0 | Always registered. |
| P1 (`MODERATION_ENABLED`) | Registered in the `moderation` handler group with `enabled=gate`. When the flag is false the pipeline returns 404 `NOT_FOUND` at step 2, before body parsing, Origin, session, or rate checks. CDK creates these API routes and the `moderation` function only with `-c moderationEnabled=true`. |

### Request pipeline

Every route goes through `Pipeline.handle` (`backend/handlers/pipeline.py`). The checks run in this order and the first failure ends the request:

1. Request ID. The API Gateway `requestContext.requestId` is reused when it matches a strict safe pattern; otherwise a random ID is generated.
2. Route and method allowlist, then the route's feature gate. Unknown route or disabled gate: 404 `NOT_FOUND`.
3. Body size and content type. The body limit is 32 KiB (32,768 bytes), measured on the encoded body and on the decoded bytes of a base64 body, before any parsing: 413 `PAYLOAD_TOO_LARGE`. A body requires `Content-Type: application/json` (an optional `charset` must be `utf-8`): otherwise 400 `VALIDATION_ERROR` on `Content-Type`.
4. Strict JSON. The body must be one UTF-8 JSON object. Duplicate keys, `NaN`/`Infinity`, non-object bodies, unknown body members, missing required members, and unknown query parameters return 400 `VALIDATION_ERROR` with field guidance. A body sent to a route that accepts none is 400. A route that accepts a body requires one.
5. Origin. On `POST`, `PUT`, `PATCH`, and `DELETE` routes, `Origin` must equal `FRONTEND_ORIGIN` exactly when the route requires a session, when a session cookie is present, or when the route sets `check_origin` (`POST /sessions`, `DELETE /sessions/current`). Mismatch or absence: 403 `FORBIDDEN`. `GET` routes never check Origin. This check runs before the session is resolved.
6. Session resolution from the `__Host-nightline_session` cookie (only on routes whose auth mode is not `none`).
7. Authorization by auth mode:
   - `none`: the cookie is not read.
   - `optional`: a valid session is used; a missing, invalid, or expired cookie (401/403 from resolution) is treated as anonymous. A dependency failure (pepper unreadable) is still 503.
   - `required`: no cookie or an unusable credential is 401 `UNAUTHENTICATED`; a disabled user is 403 `FORBIDDEN`.
8. Per-session rate limit for routes with a `rate_operation` (see [Rate limits](#rate-limits)).
9. Route handler (one application service call).
10. Error mapping. A `SafeError` becomes the error envelope. Any other exception becomes 503 `DEPENDENCY_UNAVAILABLE` (non-retryable) with no detail. A failure to build the handler dependencies (bad configuration) also returns 503 `DEPENDENCY_UNAVAILABLE`.

Because validation (steps 3-4) runs before the Origin check (step 5), a request with an unknown body field and a wrong Origin gets 400, not 403.

### Response headers

Every response, success or error, carries:

| Header | Value |
|---|---|
| `Cache-Control` | `no-store` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Request-Id` | The request ID from step 1 |
| `Content-Type` | `application/json; charset=utf-8` when there is a body |
| `Retry-After` | Whole seconds, only on retryable errors: `RATE_LIMITED` (seconds until the window ends, at least 1) and `SYSOP_UNAVAILABLE` (default 5) |

Handlers cannot override `Cache-Control`, `X-Content-Type-Options`, or `X-Request-Id`. CORS (`infrastructure/lib/backend-stack.ts`): allowed origin is exactly `[frontendOrigin]`, credentials allowed, methods `GET`, `POST`, `DELETE`, `OPTIONS` (plus `PATCH` only when `moderationEnabled`), headers `content-type` and `idempotency-key`, exposed header `x-request-id`, max age 10 minutes.

### Error envelope

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request is invalid. Check the highlighted fields.",
    "requestId": "<same as X-Request-Id>",
    "fields": { "title": "Must be 3-120 characters after trimming." }
  }
}
```

`fields` appears only when there is field guidance (at most 20 entries; names up to 64 characters, messages up to 200). Guidance never echoes the rejected value. Messages come from the catalog below.

### Error catalog (`backend/shared/errors.py`)

| Code | HTTP | Retryable (`Retry-After`) | Catalog message |
|---|---|---|---|
| `VALIDATION_ERROR` | 400 | no | The request is invalid. Check the highlighted fields. |
| `ROOT_POST_REQUIRED` | 400 | no | This operation requires a root post. Use the thread ID instead. |
| `INVALID_CURSOR` | 400 | no | The page cursor is invalid or expired. Start again from the first page. |
| `HANDLE_UNAVAILABLE` | 400 (invalid syntax) or 409 (handle reserved) | no | That handle is not available. Choose a different handle. |
| `UNAUTHENTICATED` | 401 | no | Your session is missing or has expired. Enter as a guest to continue. |
| `FORBIDDEN` | 403 | no | You do not have permission to perform this action. |
| `DEMO_ACCESS_DENIED` | 403 | no | Demo access is not available. (fixed; callers cannot override it) |
| `NOT_FOUND` | 404 | no | The requested resource was not found. |
| `IDEMPOTENCY_CONFLICT` | 409 | no | This idempotency key was already used for a different request. |
| `REPORT_VERSION_CONFLICT` | 409 | no | This report changed. Refresh the queue and try again. |
| `PAYLOAD_TOO_LARGE` | 413 | no | The request body is too large. |
| `RATE_LIMITED` | 429 | yes | Too many requests. Wait before trying again. |
| `DEPENDENCY_UNAVAILABLE` | 503 | no by default; services raise it as retryable for storage write races (post and report creation), which adds `Retry-After: 5` | A required service is temporarily unavailable. |
| `SYSOP_UNAVAILABLE` | 503 | yes | The Sysop is unavailable right now. Try your question again. |

Throttling by the API Gateway stage (20 requests per second, burst 40) returns API Gateway's own 429 response, not this envelope and not from the Lambda.

### Session cookie

Set by `POST /sessions` (`handlers/pipeline.py` `session_cookie`):

```text
__Host-nightline_session=<credential>; Max-Age=<session TTL>; Path=/; Secure; HttpOnly; SameSite=Lax
```

- No `Domain`. `Max-Age` equals the server session lifetime: `SESSION_TTL_SECONDS`, default 43,200 s, maximum 86,400 s.
- The credential is `<sessionId>.<secret>` (16 + 32 random bytes, base64url, 66 characters). Only `HMAC-SHA-256(pepper, sessionIdBytes || secretBytes)` is stored. The credential never appears in a response body, URL, or log.
- `SameSite=None` exists in code (`cross_site_cookies=True`) but no configuration switch sets it; every handler uses `Lax`.
- Clearing cookie on logout: `__Host-nightline_session=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; Secure; HttpOnly; SameSite=Lax`.
- Strict parsing: more than one distinct session cookie value, more than 50 cookies, or a value over 256 characters is treated as an unusable credential.

### Idempotency-Key

Required on `POST /posts`, `POST /posts/{postId}/replies`, and P1 `POST /posts/{postId}/report`.

- Header value: 16-128 visible ASCII characters (`0x21`-`0x7E`). Missing or malformed: 400 `VALIDATION_ERROR` on `Idempotency-Key`.
- Scope: `(server-resolved userId, operation, key)`. Operations: `create_root`, `create_reply`, `create_report`.
- Request hash: SHA-256 of canonical JSON (sorted keys, no whitespace) of the operation and the normalized values (`boardId`, trimmed `title`, trimmed `content`; `postId` and `content`; `postId` and trimmed `reason`).
- Same scope and same hash within 24 hours: the original status and body are returned and nothing new is written.
- Same scope and a different hash: 409 `IDEMPOTENCY_CONFLICT`, nothing written.
- Records expire logically after 24 hours.
- A replay still consumes the per-session rate window, because the rate check (step 8) runs before the service.

### Cursors

- Opaque, base64url, at most 4,096 characters. Format version 1: version byte, key ID, zlib-compressed JSON body, HMAC-SHA-256 tag. Signed with the `nightline-<env>-cursor-signing-key` secret.
- Each cursor is bound to a kind and scope: `board:<boardId>` (descending), `thread:<rootId>` (ascending), `search:<boardId|ALL>` plus a hash of the normalized query, and P1 `reports:<status>` (ascending).
- Cursors contain abstract positions only (`[createdAt, id]` or the search snapshot). Encoding refuses DynamoDB key names, index names, and expression fields.
- Board, thread, and report cursors do not expire. Search cursors expire 15 minutes after the first page.
- A tampered, truncated, expired, wrong-scope, or unknown-key cursor is 400 `INVALID_CURSOR`. The client restarts from the first page.
- `page` objects have the shape `{"hasMore": boolean, "nextCursor": string | null}`; `hasMore` is true exactly when `nextCursor` is non-null.

### Page limits (`backend/models/validation.py`)

`limit` is a decimal string of 1-4 digits. Out of range or not a number: 400 `VALIDATION_ERROR` on `limit`.

| Collection | Default | Maximum |
|---|---|---|
| Board roots (`GET /boards/{boardId}/posts`) | 20 | 50 |
| Thread replies (`GET /posts/{postId}`) | 50 | 100 |
| Search results (`GET /search`) | 20 | 50 |
| P1 report queue (`GET /moderation/reports`) | 20 | 50 |

### Field limits

Strings are trimmed before length checks.

| Field | Rule |
|---|---|
| `handle` | `^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$` (3-20), compared case-insensitively |
| `boardId` | One of `TECH_TALK`, `CLOUD_LAB`, `AI_FRONTIER`, `RETRO_CORNER`, `COMMUNITY` |
| Public IDs (`postId`, `threadId`, `reportId`) | Canonical UUID format (8-4-4-4-12 hex), case-insensitive, returned lowercase |
| `title` | 3-120 |
| `content` | 1-5,000 |
| `question` | 1-1,000 |
| `q` (search keyword) | 2-100 |
| `reason` (P1 report) | 10-500 |

### Rate limits

Per server-resolved session, fixed UTC windows (`backend/services/rate_limit.py`). Every attempt that reaches step 8 counts, including idempotent replays and requests the service later rejects with 400 or 404. Exceeding the limit returns 429 `RATE_LIMITED` with `Retry-After` and the service is not called.

| Operation | Routes | Limit |
|---|---|---|
| `create` | `POST /posts`, `POST /posts/{postId}/replies` (shared window) | 10 per minute |
| `report` (P1) | `POST /posts/{postId}/report` | 10 per minute, independent of `create`; only while moderation is enabled |
| `sysop` | `POST /sysop/chat` | 30 per hour |

Routes without a rate operation are limited only by the stage throttle.

### Public Post

Built by `models/public.py` `public_post`; no other field is ever returned.

```text
Post = {
  postId: string, boardId: BoardId, threadId: string, handle: string,
  title: string | null, content: string,
  createdAt: RFC3339, updatedAt: RFC3339, status: "active" | <other PostStatus value>
}
```

A root has `threadId == postId` and a non-null title. A reply has the root's `threadId` and `boardId` and `title: null`. Community reads return only active posts. The P1 queue's embedded `post` is the current stored post and may carry a non-active status.

## Routes

### Session handler group (`backend/handlers/session.py`)

#### `POST /sessions` (P0)

| Item | Value |
|---|---|
| Auth mode | `none` (an existing cookie is not read) |
| Origin check | Always (`check_origin=True`) |
| Rate operation | None |
| Body | Required: `handle`. Optional: `accountType` (`guest` default, or `demo`), `demoCredential` (privileged demo only). Accepted and ignored: `role`, `userId`, `claims`. Any other member: 400. |
| Success | 201 `{"session":{"handle","role","expiresAt"}}` and the `Set-Cookie` header above. A guest always gets `role: "guest"`. |

Errors:
- 400 `VALIDATION_ERROR`: body or `accountType` invalid, pipeline schema failures.
- 400 `HANDLE_UNAVAILABLE`: guest handle fails the pattern.
- 409 `HANDLE_UNAVAILABLE`: handle actively reserved, or a configured demo handle requested as a guest.
- 403 `DEMO_ACCESS_DENIED`: every demo failure (disabled, invalid config, not allowlisted, unmapped role, mode off, missing or wrong credential, provider failure, handle in use). One fixed message; only a `reasonCategory` is logged.
- 403 `FORBIDDEN`: Origin mismatch.
- 413 `PAYLOAD_TOO_LARGE`. 503 `DEPENDENCY_UNAVAILABLE`: pepper unavailable or storage failure.

Demo access is disabled unless `DEMO_AUTH_ENABLED` and the matching mode switch are true. The CDK stack currently sets all `DEMO_*` switches to `false`, so in a CDK deployment every `accountType: "demo"` request returns 403 `DEMO_ACCESS_DENIED`.

#### `GET /sessions/current` (P0)

| Item | Value |
|---|---|
| Auth mode | `required` |
| Origin check | No (GET) |
| Rate operation | None |
| Query | None accepted |
| Success | 200 `{"session":{"handle","role","expiresAt"}}`; `role` is the current server-resolved role. No cookie is set. |

Errors: 401 `UNAUTHENTICATED` (missing, malformed, unknown, expired, or mismatched credential; a demo user whose role is no longer granted by configuration), 403 `FORBIDDEN` (disabled user), 400 (unknown query parameter), 503 `DEPENDENCY_UNAVAILABLE`.

#### `DELETE /sessions/current` (P0)

| Item | Value |
|---|---|
| Auth mode | `optional` |
| Origin check | Always (`check_origin=True`) |
| Rate operation | None |
| Body | None accepted |
| Success | 204, no body, clearing `Set-Cookie`. Returned when the session was invalidated **and** when the cookie was missing, expired, or invalid. The session's own handle reservation is released; a reservation already owned by a newer session is kept. |

Errors: 403 `FORBIDDEN` (Origin mismatch), 400 (body present), 413, 503 `DEPENDENCY_UNAVAILABLE` (pepper or storage failure during resolution or delete).

### Community-read handler group (`backend/handlers/community_read.py`)

All routes here are `GET`, P0, with no Origin check and no rate operation.

#### `GET /boards`

Auth `none`. No query parameters.

200:

```text
{
  "boards": [{ "boardId", "name", "description",
               "threadCount": int | null, "messageCount": int | null,
               "latestActivityAt": RFC3339 | null }],
  "unavailable": [string]
}
```

Boards are in the fixed order `TECH_TALK`, `CLOUD_LAB`, `AI_FRONTIER`, `RETRO_CORNER`, `COMMUNITY`. A metric that cannot be read or verified is `null` and named in `unavailable` as `<boardId>.<metric>`; it is never reported as 0. A board whose metadata record is missing is omitted and listed as `<boardId>`. Inactive boards are omitted without an `unavailable` entry.

Errors: 400 (unknown query parameter), 503 `DEPENDENCY_UNAVAILABLE`.

#### `GET /boards/{boardId}`

Auth `none`. No query parameters.

200: `{"board": {...same fields as a /boards entry...}, "unavailable": [string]}`.

Errors: 400 `VALIDATION_ERROR` (unknown `boardId` value, unknown query parameter), 404 `NOT_FOUND` (board record missing or inactive), 503.

#### `GET /boards/{boardId}/posts`

Auth `none`. Query: `cursor`, `limit` (both optional).

200: `{"posts": [Post], "page": Page}`. Active root posts only, ordered `createdAt` descending then `postId` descending.

Errors: 400 `VALIDATION_ERROR` (board ID, limit, unknown query), 400 `INVALID_CURSOR`, 404 `NOT_FOUND` (board missing or inactive), 503 (including cursor key unavailable).

#### `GET /posts/{postId}`

Auth `none`. Query: `cursor`, `limit` (both optional). `postId` must be a root ID.

200: `{"post": Post, "replies": [Post], "page": Page}`. Replies are active only, ordered `createdAt` ascending then `postId` ascending.

Errors: 400 `VALIDATION_ERROR` (ID format, limit, unknown query), 400 `ROOT_POST_REQUIRED` (the ID is a reply; `fields.postId` names the root `threadId`, nothing written), 400 `INVALID_CURSOR`, 404 `NOT_FOUND` (unknown or inactive post), 503.

#### `GET /search`

Auth `none`. Query: `q` (required by the service), `boardId`, `cursor`, `limit` (optional).

200:

```text
{
  "results": [{ "postId", "boardId", "threadId", "handle",
                "title": string | null, "excerpt": string, "createdAt" }],
  "page": Page,
  "search": { "partial": boolean, "truncated": boolean, "reason": string | null }
}
```

- Excerpt: whitespace-collapsed content, at most 240 characters with `...`. A reply has `title: null` and an excerpt starting `Reply in "<root title>": `.
- Order: score descending, then `createdAt` descending, then `postId` descending.
- `reason` values: `WORK_BOUND_REACHED`, `QUERY_TERM_BOUND_REACHED`, `MULTIPLE_WORK_BOUNDS_REACHED` (these set `partial`), `RESULT_BOUND_REACHED` (sets `truncated`), `MULTIPLE_SEARCH_BOUNDS_REACHED` (both). No total count is returned.
- A keyword with no searchable terms (only stop words or too-short tokens) returns an empty first page with no storage work.
- `nextCursor` is valid only with the same normalized query and board filter, for 15 minutes.

Errors: 400 `VALIDATION_ERROR` (`q` missing or not 2-100 characters, board ID, limit, unknown query), 400 `INVALID_CURSOR`, 503.

Limits are described in `docs/architecture.md` (Bounded search).

#### `GET /system/status`

Auth `optional`. No query parameters. Registered in P0; it is not gated by `STATUS_ENABLED` (only the frontend status screen is).

200:

```text
{
  "bbsName": "NIGHTLINE",
  "sessionHandle": string | null,
  "counts": { "boards": int | null, "threads": int | null, "messages": int | null },
  "ai": { "status": "live" | "fallback" | "unavailable", "checkedAt": RFC3339 | null },
  "backend": { "status": "online" | "degraded" },
  "serverTime": RFC3339,
  "version": string | null,
  "observedAt": RFC3339,
  "unavailable": [string]
}
```

- Counts come from the five board counter records. If any board record is missing or unreadable, all three counts are `null` and listed (`counts.boards`, `counts.threads`, `counts.messages`). `backend.status` is `degraded` only when the board read fails.
- `ai.status` is `live` only when the stored AI health record says `live` and live AI is configured; no stored record means `fallback`; an unreadable or unknown record means `unavailable` and adds `ai` to `unavailable`.
- `version` is `NIGHTLINE_VERSION` or `null` (then `version` is in `unavailable`).
- No model ID, table name, key, account ID, or provider detail is returned.

Errors: 400 (unknown query parameter), 503 `DEPENDENCY_UNAVAILABLE` (composition failure, or pepper unavailable while resolving a present cookie).

### Community-write handler group (`backend/handlers/community_write.py`)

#### `POST /posts` (P0)

| Item | Value |
|---|---|
| Auth mode | `required` |
| Origin check | Yes |
| Rate operation | `create` |
| Headers | `Idempotency-Key` required |
| Body | Required: `boardId`, `title`, `content`. No optional members. |
| Success | 201 `{"post": Post}` (a root). A replay returns the stored 201 body. |

The author handle comes only from the server-resolved session. Creation is one DynamoDB transaction: post, board activity entry, board counters, up to 48 search entries, and the idempotency record.

Errors: 400 `VALIDATION_ERROR` (fields, `Idempotency-Key`), 401 `UNAUTHENTICATED`, 403 `FORBIDDEN` (Origin, disabled user), 404 `NOT_FOUND` (board missing or inactive), 409 `IDEMPOTENCY_CONFLICT`, 413, 429 `RATE_LIMITED`, 503 `DEPENDENCY_UNAVAILABLE`.

#### `POST /posts/{postId}/replies` (P0)

| Item | Value |
|---|---|
| Auth mode | `required` |
| Origin check | Yes |
| Rate operation | `create` (shared with root creation) |
| Headers | `Idempotency-Key` required |
| Body | Required: `content`. No optional members. |
| Success | 201 `{"post": Post}` (a reply with the stored root's `boardId` and `threadId`, `title: null`). |

Errors: 400 `VALIDATION_ERROR`, 400 `ROOT_POST_REQUIRED` (`postId` is a reply; nothing written), 401, 403, 404 `NOT_FOUND` (root unknown or inactive, or changed during the transaction), 409 `IDEMPOTENCY_CONFLICT`, 413, 429, 503.

### Sysop handler group (`backend/handlers/sysop.py`)

#### `POST /sysop/chat` (P0; P1 behaviour added when `MODERATION_ENABLED`)

| Item | Value |
|---|---|
| Auth mode | `required` |
| Origin check | Yes |
| Rate operation | `sysop` |
| Body | Required: `question`. Optional: `boardId`, `threadId`. |
| Success | 200 `{"answer", "mode", "citations", "observedAt", "availability"}` |

```text
{
  "answer": string,
  "mode": "live" | "fallback",
  "citations": [{ "boardId", "threadId"?, "postId"?, "label" }],
  "observedAt": RFC3339,
  "availability": { "status": "available" | "degraded", "reason": string | null }
}
```

- Live answers have `availability {"status":"available","reason":null}`. Fallback answers have `status: "degraded"` and a reason such as `LIVE_AI_DISABLED`, `LIVE_AI_NOT_VERIFIED`, `LIVE_AI_BUDGET_EXHAUSTED`, `LIVE_AI_NOT_CONFIGURED`, `LIVE_AI_SDK_UNAVAILABLE`, `LIVE_AI_TIMEOUT`, `LIVE_AI_PROVIDER_ERROR`, `LIVE_AI_OUTPUT_LIMIT`, `LIVE_AI_INVALID_OUTPUT`, `LIVE_AI_INVALID_CITATIONS`, or `FLAG_REQUEST_SERVER_HANDLED` (P1).
- Board citations carry only `boardId` and `label`. Post citations carry `boardId`, `threadId`, `postId`, `label`. Every citation is validated against the posts retrieved in this request. At most 5 citations and 180 words.
- If nothing matches, the answer says "No matching NIGHTLINE information was found" instead of inventing content.
- P1: with moderation enabled, an explicit user request such as `FLAG POST <postId> REASON <10-500 chars>` creates or returns a report through the guarded `flag_post` path. The answer is composed by the server from the report result and `citations` is empty. Without a valid reason the answer asks for one and nothing is reported.

Errors: 400 `VALIDATION_ERROR` (question, `boardId`, `threadId` format, unknown or not-found `threadId`), 400 `ROOT_POST_REQUIRED` (`threadId` is a reply, when the thread is read), 401, 403, 413, 429, 503 `SYSOP_UNAVAILABLE` (both live and fallback failed, or the cursor key is unavailable; retryable), 503 `DEPENDENCY_UNAVAILABLE` (session or composition failure).

### Moderation handler group (`backend/handlers/moderation.py`, P1 behind `MODERATION_ENABLED`)

All three routes return 404 `NOT_FOUND` when the flag is false. `ModerationService` also returns 404 when disabled, as a second check.

#### `POST /posts/{postId}/report` (P1)

| Item | Value |
|---|---|
| Auth mode | `required` (any role may report) |
| Origin check | Yes |
| Rate operation | `report` |
| Headers | `Idempotency-Key` required |
| Body | Required: `reason`. No optional members. |
| Success | 202 `{"report":{"reportId","postId","reason","status":"open","createdAt"}}` |

The same reporter and post within 24 hours returns the existing open report (202) and keeps one queue item. Replies and roots can both be reported. Post content and visibility are never changed.

Errors: 400 `VALIDATION_ERROR` (`reason`, `postId`, `Idempotency-Key`), 401, 403, 404 `NOT_FOUND` (flag off, post unknown or inactive), 409 `IDEMPOTENCY_CONFLICT`, 413, 429 `RATE_LIMITED`, 503 `DEPENDENCY_UNAVAILABLE`.

#### `GET /moderation/reports` (P1)

| Item | Value |
|---|---|
| Auth mode | `required`; the service then requires role `moderator` and re-reads the stored user (active, role `moderator`) on every call |
| Origin check | No (GET) |
| Rate operation | None |
| Query | `status` (`open` default, or `reviewed`), `cursor`, `limit` |
| Success | 200 `{"reports": [QueueItem], "page": Page}` |

```text
QueueItem = { "reportId", "postId", "boardId", "handle", "reason", "status",
              "createdAt", "reviewedAt": RFC3339 | null, "version": int,
              "post": Post | null }
```

Ordered by `createdAt` ascending, then `reportId`. `post` is `null` when the post record cannot be read. No reporter or reviewer identity is returned.

Errors: 400 `VALIDATION_ERROR` (`status`, `limit`, unknown query), 400 `INVALID_CURSOR`, 401, 403 `FORBIDDEN` (not an active moderator; no report data), 404 (flag off), 503. The moderator check runs before query validation, so a non-moderator gets 403 even with a bad query.

#### `PATCH /moderation/reports/{reportId}` (P1)

| Item | Value |
|---|---|
| Auth mode | `required`; active moderator re-checked on every call |
| Origin check | Yes |
| Rate operation | None |
| Body | Required: `status` (must be `"reviewed"`), `version` (positive integer, the current version) |
| Success | 200 `{"report":{"reportId","postId","status":"reviewed","reviewedAt","version"}}`; `version` is incremented |

Only `open -> reviewed` at the current version is allowed. Post content and visibility are not changed.

Errors: 400 `VALIDATION_ERROR` (`reportId`, `status`, `version`), 401, 403 (Origin or not a moderator), 404 `NOT_FOUND` (flag off or unknown report), 409 `REPORT_VERSION_CONFLICT` (stale version or already reviewed; report unchanged), 413, 503.

### Maintenance handler (`backend/handlers/maintenance.py`)

No HTTP route. Invoked directly (for example `aws lambda invoke`, which needs approval per `docs/deployment.md`). The event must be exactly `{"action": "seed"}` or `{"action": "reconcile"}`; anything else returns `{"ok": false, "error": "UNSUPPORTED_ACTION"}` without touching storage. Success returns `{"ok": true, "action": ..., "result": {counts}}`. No EventBridge schedule exists in the CDK app.

## Differences from design 8.2

| Area | Design 8.2 | Code |
|---|---|---|
| `DELETE /sessions/current` | Valid session required; errors 401, 403, 503 | Auth is optional. Returns 204 with a clearing cookie even when the cookie is missing, expired, or invalid; never 401. (Known deviation, `docs/evidence/checkpoint-p0.md`.) |
| `GET /boards/{boardId}` | `{board}` | `{board, unavailable}` (extra member). Known deviation. |
| `GET /system/status` | No `observedAt` | Adds `observedAt` (a second clock reading taken in the same request as `serverTime`). Known deviation. |
| 429 on public routes | 429 listed for `POST /sessions`, `GET /sessions/current`, all community reads, `GET /moderation/reports`, `PATCH /moderation/reports/{reportId}`, `GET /system/status` | These routes have no per-session rate operation. A 429 can come only from the API Gateway stage throttle, with API Gateway's own body. |
| `POST /sysop/chat` 409 | Listed | No code path returns 409. P1 flag conflicts become 503 `SYSOP_UNAVAILABLE`. |
| `availability.status` | `available`, `degraded`, `unavailable` | Only `available` and `degraded` are produced; total failure is the 503 error instead. |
| Sysop unknown `threadId` | Not specified | 400 `VALIDATION_ERROR` on `threadId` ("The thread was not found."), not 404. |
| Session cookie `SameSite=None` | For explicit cross-site development | Supported by `Pipeline(cross_site_cookies=True)` but no configuration enables it. |
| P1 queue embedded `post` | `post: Post` | `post: Post | null` when the post record is missing. |
