---
inclusion: always
---

# NIGHTLINE architecture

Single-Region serverless app: React terminal client on Amplify Hosting, which proxies `/api/*` same-origin to an API Gateway HTTP API. The API routes to Python 3.13 Lambda handler groups that share one DynamoDB table. The Sysop uses Strands Agents + Bedrock, with a deterministic fallback. Nothing is deployed yet; the CDK app is synth-verified only.

## Repository layout

```text
backend/            Python 3.13, stdlib-first (deps: boto3, strands-agents; pytest, hypothesis)
  handlers/         Lambda transport only. pipeline.py (ordered checks), composition.py (DI),
                    session.py, community_read.py, community_write.py, sysop.py, maintenance.py
  services/         Use cases: identity, boards, threads, posts (+idempotency), search, tokenize,
                    rate_limit, status, maintenance (seed/reconcile), model_verification
  repositories/     ports.py (Protocols, records, WorkCounters), memory.py (in-memory adapter),
                    dynamo/ (table.py keys, boards, posts, search, sessions, idempotency, rates, ...)
  models/           entities.py (invariants), validation.py (limits), public.py (allowlisted serializers)
  agents/           orchestrator.py, planner.py, strands_adapter.py (live), fallback.py, prompts.py, citations.py
  tools/            community_tools.py (allowlisted Sysop tools), budget.py (ToolBudget)
  shared/           errors (SafeError), config, clock, ids, cursors (HMAC), logging, secrets, request_context
  tests/unit/       pytest + Hypothesis
frontend/src/
  app/              App, routes.tsx, config.ts (VITE_* parsing), commandRouter, EnterRoute, ProfileRoute, NotFound
  components/       terminal/, community/, sysop/ (P0); game/ etc. are P1 and flag-gated
  lib/api/          client.ts (HTTP ApiClient), schemas.ts (public types), errors.ts
  lib/commands/     pure parser/formatter/model (round-trip property-tested)
  lib/local/        Local_Mode ApiClient: repository, search, fallback, cursor, validation, reset
  lib/state/        feature.tsx (flags + client choice), session.tsx, terminal.tsx
  styles/           palette.ts, tokens.css, index.css
frontend/e2e/       Playwright (p0-local.spec.ts)
infrastructure/     CDK TypeScript: lib/{config,app,data-stack,backend-stack,frontend-stack,lambda-bundling}.ts,
                    scripts/{preflight,readback,build-lambda-assets}, test/
sample-data/        boards.json, discussions.json: shared by backend seed and frontend Local_Mode
docs/               deployment.md runbook, evidence/ checkpoint records
```

## Layering rules

- Handlers parse and authorize, then call one service. No business rules or DynamoDB calls in handlers.
- Services depend on repository ports, never on boto3 or key strings. HTTP, Sysop tools, maintenance, and any future MCP adapter all call the same services.
- `InMemoryRepository` and the DynamoDB adapter implement the same ports; tests run services against the memory adapter.
- Public responses come only from `models/public.py` serializers, which build new allowlisted objects. Never return internal records.
- Frontend screens call one `ApiClient` interface. `lib/state/feature.tsx` picks the HTTP client or the Local_Mode client; screens never branch on mode. Local adapters mirror backend contracts, limits, and error codes.

## Data model (one table `nightline-<env>-main`)

Keys `PK`/`SK` (strings), TTL attribute `ttl`, on-demand, PITR, deletion protection. Key timestamps are fixed-width UTC ms, so lexical order is chronological. Main items: `USER#`, `HANDLE#`, `SESSION#`, `BOARD#<id>/META` (counters), `BOARD#<id>/ACTIVITY#...`, `POST#<id>/META`, `TERM#<token>[#BOARD#<id>]` search entries, `IDEM#...`, `RATE#...`, `SYSTEM#AI_HEALTH/STATE`, `MAINTENANCE#...`.

GSIs deployed by `data-stack.ts` (sparse, INCLUDE projection of public post fields):
- `BoardRoots` (`GSI1PK=BOARD#<boardId>`, `GSI1SK=<createdAt>#<postId>`): roots only, read descending.
- `ThreadReplies` (`GSI2PK=THREAD#<rootId>`, `GSI2SK=<createdAt>#<postId>`): replies only, read ascending.

Difference from design: design 4.2 lists three GSIs. `ReportsByStatus` (`GSI3PK/GSI3SK`) is P1 and is absent from the data stack; the P1 moderation tasks add it (`backend/repositories/dynamo/moderation.py` already names it). Index names must match between `infrastructure/lib/data-stack.ts` and `backend/repositories/dynamo/table.py`.

### Root/reply invariants (`models/entities.py`)

- Root: `threadId == postId`, non-null title (3-120), no parent reference, carries GSI1 keys.
- Reply: `threadId == root postId`, `boardId` copied from the stored root, `title = null`, no parent reference, carries GSI2 keys.
- Reply board/thread are derived from the stored root, never from the client. A reply ID where a root is required returns 400 `ROOT_POST_REQUIRED` and writes nothing.
- Post creation is one transaction (post, activity, counters, up to 48 search entries, idempotency record).

### Bounded search (`repositories/dynamo/search.py`, `services/tokenize.py`)

- Tokenizer: NFKC, casefold, `[a-z0-9]+`, 44 fixed stop words, length 2-24; up to 24 terms per post; first 3 query terms.
- First page: at most 3 term Queries x 150 entries = 450 inspected (ceiling 10 Queries / 1,000 entries). Snapshot of up to 60 candidates is signed into a 15-minute cursor.
- Every page: one strongly consistent BatchGet of at most the page size (max 50). Later pages run no term Queries.
- `partial` and `truncated` are reported separately with a safe `reason`. No Scan, no OpenSearch.
- Gap: no cleanup of stale search entries yet; reads exclude stale or inactive candidates.

## Sysop flow (`agents/`, `tools/`)

1. `POST /sysop/chat` (session required, rate `sysop`). Orchestrator validates the question (1-1,000 chars) and optional `boardId`/`threadId`.
2. One `ToolBudget` per request: 6 tool calls, 100 posts, 24,000 content chars, 20 repository Queries, 1,000 search entries, 10 term Queries, 12.5 s retrieval deadline. Request deadline 14 s; Lambda timeout 15 s.
3. Live only if `LIVE_AI_ENABLED`, a `BEDROCK_MODEL_ID` is set, and the stored `SYSTEM#AI_HEALTH` record is `live` for that model and Region and younger than 7 days. Live window 8.5 s, max 7 turns, 400 output tokens default.
4. On any live failure or budget stop, `FallbackPlanner` runs in the same request with the same budget and reuses results live already fetched.
5. Response `{answer, mode, citations, observedAt, availability}`. If fallback retrieval also fails, retryable 503 `SYSOP_UNAVAILABLE`.

P0 tools: `list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, `summarize_board`. All read-only. `flag_post` is P1 and exists only when moderation is enabled.

Known gap: `services/model_verification.py` is not wired to any Lambda; it runs manually (`docs/deployment.md` section 10). AI health lives in DynamoDB, not the `ai-verification` SSM parameter.

## Feature gates

Backend `shared/config.py` `FeatureFlags` and frontend `app/config.ts` both default every flag to false. A disabled backend route returns 404 via `Route(enabled=...)`. A disabled frontend route is not registered (`routes.tsx`) and has no nav item (`navigationItems`); moderation nav also needs the `moderator` role. Hiding UI is not authorization; the server checks every P1 call.

## CDK stacks (`infrastructure/lib/app.ts`)

- `nightline-<env>-data`: table and the two GSIs, RETAIN by default.
- `nightline-<env>-backend`: HTTP API (`$default`, 20 rps, burst 40), Lambdas `session`, `community-read`, `community-write`, `sysop`, `maintenance` with one role each, log groups (30 days, 90 in prod), generated secrets `session-pepper` and `cursor-signing-key`, SSM `ai-verification`.
- `nightline-<env>-frontend`: Amplify app/branch, `/api/<*>` proxy, SPA rewrite, security headers.
- Lambda code is prebuilt by `npm run build:lambda` into `infrastructure/build/lambda/{core,sysop,maintenance}`; synth fails without it.

## Adding a route

1. Service method in `backend/services/` against ports (add port methods to `ports.py`, `memory.py`, and the dynamo adapter).
2. `Route("METHOD /path", fn, auth=..., body_fields=..., required_fields=..., query_fields=..., rate_operation=..., enabled=...)` in the matching handler group's `build_pipeline`.
3. Add the route to `P0_ROUTES` (or a gated list) in `infrastructure/lib/backend-stack.ts`, adjust that group's IAM policy with exact actions, and update `scripts/readback.ts`, which checks the exact route set. A new handler group also needs `HANDLER_GROUPS` in `lambda-bundling.ts` and `scripts/build-lambda-assets.mjs`.
4. Frontend: types in `lib/api/schemas.ts`, method on `ApiClient` (`lib/api/client.ts`) and the Local_Mode twin (`lib/local/client.ts`), route in `routes.tsx` behind its flag, nav item, and command mapping in `commandRouter.ts`.
5. Tests at each layer (handler test, service test, CDK assertion, component test).
