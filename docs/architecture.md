# NIGHTLINE architecture

This document describes the system as the code implements it. Each section names its source files. Where the code differs from `.kiro/specs/nightline/design.md`, the difference is stated. The HTTP contract is in `docs/api.md`.

Diagram of the deployed `dev` environment (CDK stacks, request path, Sysop, secrets, logs, and the Kiro dev-time lane): [`architecture.drawio`](architecture.drawio) (PNG export: [`architecture.png`](architecture.png)). Open it in diagrams.net or the draw.io desktop app.

## Verified versus planned

Evidence: `docs/evidence/checkpoint-p0.md` (P0 gate, task 19), `checkpoint-p1.md`, `final-report.md`, and `deployment-live.md`.

| Item | State | Evidence |
|---|---|---|
| Backend unit and property tests (in-memory repository, botocore Stubber, no AWS credentials) | Verified at the P0 checkpoint: 491 passed | `checkpoint-p0.md` |
| Frontend lint, typecheck, unit tests (261 passed), production build | Verified at the P0 checkpoint | `checkpoint-p0.md` |
| P0 walk in a Local_Mode production build (12 steps: enter, read, post, reply, Sysop citation, commands, search) | Verified with Playwright `e2e/p0-local.spec.ts` | `checkpoint-p0.md` |
| CDK `build`, assertion tests (38 passed), `build:lambda`, `cdk synth --strict` with placeholder context | Verified at the P0 checkpoint, with moderation off | `checkpoint-p0.md` |
| P1 moderation, CODEBREAKER, status screen, metrics (tasks 20-22) | Code and unit tests exist (tasks marked done in `tasks.md`). No P1 checkpoint has been recorded, so no P1 run is cited here. | none in `docs/evidence/` |
| DynamoDB Local integration tests | Not written, not run | `checkpoint-p0.md` "Not run" |
| Any live Bedrock call or model verification | Not run | `checkpoint-p0.md` |
| `cdk diff`, deploy, read-back, seed, teardown | Not run. Nothing is deployed to AWS. | `checkpoint-p0.md` |
| P0 walk against a deployed backend | Not run | `checkpoint-p0.md` |
| Dependency audits (`npm audit`, `pip-audit`) | Not run | `.kiro/steering/security.md` |
| Performance targets (design section 18) | Not measured | none |

Everything in the rest of this document about AWS behaviour (IAM, throttling, GSIs, Amplify rewrites) describes synthesized templates and code, not observed deployments.

## Components

```mermaid
flowchart LR
  subgraph Browser
    UI["React terminal UI<br/>frontend/src"]
    HTTPC["HTTP ApiClient<br/>lib/api/client.ts"]
    LOCALC["Local_Mode ApiClient<br/>lib/local/client.ts"]
    LS[("localStorage<br/>nightline:local:v1")]
    UI --> HTTPC
    UI --> LOCALC
    LOCALC --> LS
  end

  subgraph Amplify["Amplify Hosting (nightline-env-frontend)"]
    SPA["Static build + security headers"]
    PROXY["Rewrite /api/* to HTTP API"]
  end

  subgraph Backend["nightline-env-backend"]
    APIGW["HTTP API, $default stage<br/>20 rps, burst 40"]
    SESSION["session Lambda"]
    READ["community-read Lambda"]
    WRITE["community-write Lambda"]
    SYSOP["sysop Lambda"]
    MOD["moderation Lambda<br/>(P1, only if moderationEnabled)"]
    MAINT["maintenance Lambda<br/>(no route)"]
    SECRETS[("Secrets Manager<br/>session-pepper, cursor-signing-key")]
  end

  subgraph Data["nightline-env-data"]
    TABLE[("DynamoDB nightline-env-main<br/>GSIs BoardRoots, ThreadReplies,<br/>ReportsByStatus (P1)")]
  end

  BEDROCK["Amazon Bedrock<br/>(only if a model ID is configured)"]
  SAMPLE[("sample-data/*.json")]

  HTTPC -->|"same-origin /api"| PROXY
  PROXY --> APIGW
  APIGW --> SESSION
  APIGW --> READ
  APIGW --> WRITE
  APIGW --> SYSOP
  APIGW --> MOD
  SESSION --> TABLE
  READ --> TABLE
  WRITE --> TABLE
  SYSOP --> TABLE
  MOD --> TABLE
  MAINT --> TABLE
  SESSION --> SECRETS
  READ --> SECRETS
  WRITE --> SECRETS
  SYSOP --> SECRETS
  MOD --> SECRETS
  SYSOP --> BEDROCK
  SAMPLE -->|"bundled into maintenance asset"| MAINT
  SAMPLE -->|"imported at build time"| LOCALC
```

`lib/state/feature.tsx` picks one client at startup. Screens call the `ApiClient` interface and never branch on mode.

### Backend layering (`backend/`)

| Layer | Files | Rule |
|---|---|---|
| Transport | `handlers/pipeline.py`, `handlers/{session,community_read,community_write,sysop,moderation,maintenance}.py`, `handlers/composition.py` | Parse, run the ordered checks, call one service. No business rules or DynamoDB calls. `composition.py` builds dependencies lazily (boto3 is imported inside factories). |
| Services | `services/identity.py`, `boards.py`, `threads.py`, `posts.py`, `search.py`, `tokenize.py`, `rate_limit.py`, `status.py`, `moderation.py`, `maintenance.py`, `model_verification.py` | Use cases over repository ports. HTTP, Sysop tools, and maintenance all call these. |
| Ports and adapters | `repositories/ports.py`, `repositories/memory.py`, `repositories/dynamo/*.py` | The in-memory adapter and the DynamoDB adapter implement the same ports. No port has a scan method. |
| Models | `models/entities.py`, `validation.py`, `public.py` | Invariants, limits, allowlisted serializers. |
| Sysop | `agents/orchestrator.py`, `planner.py`, `strands_adapter.py`, `fallback.py`, `prompts.py`, `citations.py`; `tools/community_tools.py`, `tools/budget.py`, `tools/flag_post.py` | Live planner (Strands + Bedrock) and deterministic fallback behind one `AnswerPlanner` interface. |
| Shared | `shared/errors.py`, `config.py`, `clock.py`, `ids.py`, `cursors.py`, `logging.py`, `secrets.py`, `request_context.py`, `metrics.py` | Safe errors, configuration, signed cursors, allowlisted logging. |

## Request flows

### P0 community read

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Amplify /api proxy
  participant G as HTTP API
  participant L as community-read Lambda
  participant S as BoardService / ThreadService / SearchService
  participant D as DynamoDB
  B->>A: GET /api/boards/TECH_TALK/posts?limit=20
  A->>G: GET /boards/TECH_TALK/posts?limit=20
  G->>L: payload v2 event
  L->>L: pipeline steps 1-4 (route, query allowlist)
  L->>S: list_roots(boardId, cursor, limit)
  S->>S: validate board and limit, verify cursor HMAC
  S->>D: GetItem BOARD#TECH_TALK / META
  S->>D: Query BoardRoots (descending, limit)
  D-->>S: root posts
  S-->>L: {posts, page}
  L-->>B: 200 + no-store, nosniff, X-Request-Id
```

Thread reads do a strongly consistent GetItem on `POST#<id>` and one Query on `ThreadReplies`. `GET /boards` does one BatchGet of the five board records plus one bounded activity Query per board.

### P0 community write

```mermaid
sequenceDiagram
  participant B as Browser
  participant L as community-write Lambda
  participant I as IdentityService
  participant R as RateLimiter
  participant P as PostService
  participant D as DynamoDB
  B->>L: POST /posts (Origin, cookie, Idempotency-Key, JSON body)
  L->>L: size, content type, strict JSON, required fields
  L->>L: exact Origin check
  L->>I: resolve(cookie)
  I->>D: GetItem SESSION#, GetItem USER#
  L->>R: check(sessionId, create)
  R->>D: UpdateItem RATE#... ADD count
  L->>P: create_root(identity, body, key)
  P->>D: GetItem IDEM#... (replay or 409)
  P->>D: GetItem BOARD#.../META
  P->>D: TransactWriteItems: POST#, ACTIVITY#, board counters, up to 48 TERM# entries, IDEM#
  D-->>P: ok or ConditionalCheckFailed
  P-->>L: 201 {post}
  L-->>B: 201
```

A reply resolves the stored active root first; its board and thread come from that root. A reply ID in place of a root returns 400 `ROOT_POST_REQUIRED` and writes nothing.

### Sysop live then fallback

```mermaid
sequenceDiagram
  participant B as Browser
  participant L as sysop Lambda
  participant O as SysopOrchestrator
  participant LP as LivePlanner (Strands)
  participant M as Bedrock
  participant F as FallbackPlanner
  participant T as CommunityTools + ToolBudget
  B->>L: POST /sysop/chat {question}
  L->>L: pipeline, session, rate sysop (30/hour)
  L->>O: answer(question, boardId?, threadId?)
  O->>O: validate, create one ToolBudget (12.5 s retrieval deadline)
  alt live AI configured and stored health live for model and Region, under 7 days old
    O->>LP: plan (live window ends 8.5 s after start)
    LP->>M: Converse (max 7 turns, 800 output tokens)
    LP->>T: read-only tool calls (budgeted)
    alt valid JSON answer with valid citations
      LP-->>O: live answer
      O-->>B: 200 mode live, availability available
    else timeout, provider error, invalid output, budget exhausted
      LP-->>O: LiveUnavailable
      O->>F: plan with same budget, reusing identical tool results
      F->>T: tool calls
      F-->>O: fallback answer
      O-->>B: 200 mode fallback, availability degraded + reason
    end
  else live not configured or not verified
    O->>F: plan
    F->>T: tool calls
    F-->>O: fallback answer
    O-->>B: 200 mode fallback, availability degraded + reason
  end
  Note over O,B: If fallback retrieval also fails: 503 SYSOP_UNAVAILABLE with Retry-After
```

`LivePlanner` is built only when `LIVE_AI_ENABLED` is true and `BEDROCK_MODEL_ID` is set. Live use also needs the `SYSTEM#AI_HEALTH` record to say `live` for that model and Region. Nothing writes that record automatically (see Known gaps), so a fresh deployment answers in fallback mode.

### P1 moderation (behind `MODERATION_ENABLED`)

```mermaid
sequenceDiagram
  participant U as Any session
  participant Mo as Moderator session
  participant L as moderation Lambda
  participant S as ModerationService
  participant D as DynamoDB
  U->>L: POST /posts/{postId}/report {reason} + Idempotency-Key
  L->>L: gate (404 if off), pipeline, rate report (10/min)
  L->>S: create_report
  S->>D: GetItem IDEM#, GetItem POST#, GetItem REPORT_DEDUPE#
  S->>D: TransactWriteItems: ConditionCheck POST#, Put REPORT#, Put REPORT_DEDUPE#, Put IDEM#
  S-->>U: 202 {report}
  Mo->>L: GET /moderation/reports?status=open
  L->>S: list_reports (re-reads USER#, needs active moderator)
  S->>D: Query ReportsByStatus (ascending), BatchGet POST#
  S-->>Mo: 200 {reports, page}
  Mo->>L: PATCH /moderation/reports/{id} {status: reviewed, version}
  L->>S: review_report (moderator re-check)
  S->>D: UpdateItem REPORT# if status = open AND version = expected
  S-->>Mo: 200 {report} or 409 REPORT_VERSION_CONFLICT
```

The Sysop can create a report only through the guarded `flag_post` path: the intent is parsed from the user question and explicit `threadId` only, a 10-500 character reason is required, and the tool can only create a report. Post content and visibility are never changed by any P1 path.

A moderator identity exists only through a privileged demo session. CDK hard-codes the demo switches to `false`, and Local_Mode creates guest sessions only, so the queue and review cannot be reached in either environment without further wiring (see Known gaps).

### Local_Mode

```mermaid
flowchart TD
  START["App start: app/config.ts"] --> Q{"VITE_API_BASE_URL set<br/>and VITE_LOCAL_MODE not true?"}
  Q -->|no| LOCAL["Local_Mode ApiClient"]
  Q -->|yes| HTTP["HTTP ApiClient (/api)"]
  LOCAL --> FIX["sample-data/boards.json + discussions.json<br/>imported at build time, schema-validated"]
  LOCAL --> STORE["localStorage key nightline:local:v1<br/>(user posts, P1 reports); in-memory if unavailable"]
  LOCAL --> SESS["In-memory guest session (12 h)<br/>demo always DEMO_ACCESS_DENIED"]
  LOCAL --> SRCH["lib/local/search.ts<br/>same tokenizer and stop words"]
  LOCAL --> FB["lib/local/fallback.ts<br/>deterministic Sysop, mode fallback"]
  LOCAL --> BADGE["Header LOCAL MODE;<br/>Sysop label LOCAL MODE - SAMPLE DATA"]
```

Local_Mode never calls AWS. It mirrors backend limits and error codes (`lib/local/validation.ts`, `lib/local/errors.ts`). Reset (`lib/local/reset.ts`) removes only the `nightline:local:v1` key and requires the confirmation string `RESET LOCAL DATA`.

## Data model

One table, `nightline-<env>-main` (`infrastructure/lib/data-stack.ts`, `backend/repositories/dynamo/table.py`, `backend/repositories/dynamo/moderation.py`). String keys `PK`/`SK`, TTL attribute `ttl`, on-demand billing, AWS-owned key encryption, point-in-time recovery, deletion protection, `RETAIN` unless `dataRemovalPolicy=destroy` in dev. Key timestamps are fixed-width UTC RFC 3339 with milliseconds, so lexical order is chronological.

| Item | PK | SK |
|---|---|---|
| User | `USER#<userId>` | `PROFILE` |
| Handle reservation | `HANDLE#<handleLower>` | `RESERVATION` |
| Session | `SESSION#<sessionId>` | `META` |
| Board metadata and counters | `BOARD#<boardId>` | `META` |
| Board activity | `BOARD#<boardId>` | `ACTIVITY#<createdAt>#<postId>` |
| Post (root or reply) | `POST#<postId>` | `META` |
| Search entry, global | `TERM#<token>` | `<createdAt>#<postId>` |
| Search entry, board-scoped | `TERM#<token>#BOARD#<boardId>` | `<createdAt>#<postId>` |
| Idempotency record | `IDEM#<actorId>#<operation>#<keyHash>` | `META` |
| Rate counter | `RATE#<sessionId>#<operation>#<windowStart>` | `COUNTER` |
| AI health | `SYSTEM#AI_HEALTH` | `STATE` |
| Schema version | `SYSTEM#SCHEMA` | `META` |
| Maintenance checkpoint | `MAINTENANCE#<job>` | `CHECKPOINT` |
| Report (P1) | `REPORT#<reportId>` | `META` |
| Report dedupe pointer (P1) | `REPORT_DEDUPE#<reporterId>#<postId>` | `META` |

### Global secondary indexes

| Index | Keys | Items | Read | Projection | Present |
|---|---|---|---|---|---|
| `BoardRoots` | `GSI1PK = BOARD#<boardId>`, `GSI1SK = <createdAt>#<postId>` | Root posts only | Descending | INCLUDE `postId, boardId, threadId, userId, handle, title, content, createdAt, updatedAt, status` | Always |
| `ThreadReplies` | `GSI2PK = THREAD#<rootPostId>`, `GSI2SK = <createdAt>#<postId>` | Replies only | Ascending | Same as `BoardRoots` | Always |
| `ReportsByStatus` | `GSI3PK = REPORT_STATUS#<status>`, `GSI3SK = <createdAt>#<reportId>` | P1 reports only | Ascending | INCLUDE `reportId, postId, boardId, handle, reason, status, createdAt, reviewedAt, version` | Only when synthesized with `-c moderationEnabled=true` |

Difference from design 4.2: the design lists three GSIs unconditionally; the code adds `ReportsByStatus` only when moderation is enabled. `userId` is projected into the post indexes for internal use; public serializers never return it.

### Root and reply invariants (`backend/models/entities.py`)

- Root: `threadId == postId`, title 3-120 characters, no parent reference, carries GSI1 keys.
- Reply: `threadId` is the root `postId`, `boardId` copied from the stored root, `title = null`, no parent reference, carries GSI2 keys. Replies never point at replies.

## Bounded search

Sources: `backend/services/tokenize.py`, `backend/repositories/dynamo/search.py`, `backend/repositories/ports.py`.

| Bound | Value |
|---|---|
| Tokenizer | NFKC, casefold, `[a-z0-9]+`, tokens of 2-24 characters, 44 fixed stop words |
| Terms stored per post | At most 24 (at most 8 from the title), each written as a global and a board-scoped entry: at most 48 entries per post |
| Query terms used | First 3 normalized terms; more terms set `partial` with `QUERY_TERM_BOUND_REACHED` |
| First page | At most 3 term Queries of at most 150 entries: 450 entries inspected. Results are the AND of the inspected windows. |
| Score | `20` per matched term plus `8 x min(titleCount, 3) + min(contentCount, 5)` per term; order score, `createdAt`, `postId`, all descending |
| Snapshot | At most 60 candidates, signed into a 15-minute cursor; more candidates set `truncated` (`RESULT_BOUND_REACHED`) |
| Every page | One strongly consistent BatchGet of at most the page size (maximum 50). Later pages run no term Queries. |
| Stale candidates | Missing, inactive, wrong-board, or timestamp-changed posts are dropped but keep their snapshot position |
| Sysop aggregate | 10 term Queries and 1,000 inspected entries per Sysop request (from `ToolBudget`) |

No Scan and no OpenSearch. Local_Mode reimplements the tokenizer and stop words in `frontend/src/lib/local/search.ts`; no automated test compares the two lists.

## Sysop budgets and deadlines

Sources: `backend/tools/budget.py`, `backend/agents/orchestrator.py`, `backend/agents/strands_adapter.py`, `infrastructure/lib/backend-stack.ts`.

| Limit | Value |
|---|---|
| Tool calls per request | 6 attempted calls, including invalid or denied calls |
| Unique posts retrieved | 100 |
| Retrieved content characters | 24,000 |
| Repository Queries | 20 |
| Inspected search entries | 1,000 |
| Search term Queries | 10 |
| Retrieval deadline | 12.5 s after request start (shared by live and fallback) |
| Live window | Ends 8.5 s after request start |
| Live turns / output tokens | 7 turns (6 tool calls plus the answer) / 800 tokens default, ceiling 1,000; SDK retries disabled |
| Request deadline constant | 14.0 s (`REQUEST_DEADLINE_SECONDS`) |
| Lambda timeout / API integration timeout | 15 s / 17 s |
| Answer | At most 180 words and 5 citations; citations validated against this request's retrieved data |
| AI health freshness | Stored `live` health is trusted for 7 days |

P0 tools: `list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, `summarize_board`, all read-only with closed schemas. `flag_post` (P1) is added only when moderation is enabled. Prompts keep `system`, `tools`, `untrusted_user_question`, and `untrusted_community_data` in separate labeled channels.

## CDK stacks

Source: `infrastructure/lib/app.ts`, `config.ts`, `data-stack.ts`, `backend-stack.ts`, `frontend-stack.ts`, `lambda-bundling.ts`. Account and Region come only from context or environment (`targetAccount`/`TARGET_ACCOUNT_ID`, `targetRegion`/`TARGET_REGION`); synth makes no AWS calls. Tags on every resource: `Project=nightline`, `Environment=<env>`, `Owner=dines`, `ManagedBy=cdk`.

| Stack | Resources |
|---|---|
| `nightline-<env>-data` | Main table and GSIs as above |
| `nightline-<env>-backend` | HTTP API with `$default` stage (throttle 20 rps, burst 40, access logs without headers, bodies, query strings, or IPs); one Python 3.13 x86_64 Lambda and one role per handler group; log groups (30 days, 90 in prod); generated secrets `nightline-<env>-session-pepper` and `nightline-<env>-cursor-signing-key` (64 characters); SSM parameter `nightline-<env>-ai-verification` (value `unverified`, read by nothing) |
| `nightline-<env>-frontend` | Amplify app and branch, custom rules `/api/<*>` proxy then SPA rewrite, CSP and other security headers, public `VITE_*` build variables only |

Lambda code comes from prebuilt assets (`npm run build:lambda` into `infrastructure/build/lambda/{core,sysop,maintenance}`). `core` holds the session, community, and moderation entry points with boto3 only; `sysop` adds `strands-agents`; `maintenance` also bundles `sample-data/`.

### Per-function IAM summary

DynamoDB actions apply to the exact table ARN unless an index is named. Every role also writes only to its own log group (`:*` log-stream suffix is the only wildcard). No role has `dynamodb:Scan`.

| Function | Timeout / memory | DynamoDB | Other |
|---|---|---|---|
| `session` | 10 s / 256 MB | `GetItem`, `PutItem`, `DeleteItem` | Read `session-pepper` |
| `community-read` | 10 s / 256 MB | `GetItem`, `Query`, `BatchGetItem`; `Query` on `BoardRoots`, `ThreadReplies` | Read `session-pepper`, `cursor-signing-key` |
| `community-write` | 10 s / 512 MB | `GetItem`, `PutItem`, `UpdateItem`, `ConditionCheckItem` | Read `session-pepper` |
| `sysop` | 15 s / 512 MB | `GetItem`, `Query`, `BatchGetItem`, `UpdateItem` (rate counter); `Query` on `BoardRoots`, `ThreadReplies`; plus `PutItem`, `ConditionCheckItem` when `moderationEnabled` (`flag_post`) | Read both secrets; `bedrock:InvokeModel` and `InvokeModelWithResponseStream` on the exact model or inference-profile ARNs, the foundation-model ARNs in the listed Regions, and the account's default Bedrock project ARN, only when a model ID is configured |
| `maintenance` | 300 s / 512 MB | Seed policy: `GetItem`, `PutItem`, `UpdateItem`, `ConditionCheckItem`. Reconcile policy: `GetItem`, `BatchGetItem`, `PutItem`, `UpdateItem`, `DeleteItem`; `Query` on `BoardRoots`, `ThreadReplies` | No secrets. `bedrock:GetFoundationModel` (and `GetInferenceProfile` for profiles) when a model ID is configured, although no Lambda code runs model verification yet |
| `moderation` (P1) | 10 s / 256 MB | `GetItem`, `BatchGetItem`, `PutItem`, `UpdateItem`, `ConditionCheckItem`; `Query` on `ReportsByStatus` only | Read both secrets |

P0 roles get no `ReportsByStatus` access. TransactWriteItems is authorized through the item actions it contains.

## Feature flags

| Flag | Backend (`shared/config.py`) | Frontend (`app/config.ts`) | Effect today | Can CDK switch it? |
|---|---|---|---|---|
| Moderation | `MODERATION_ENABLED` | `VITE_MODERATION_ENABLED` | Backend: registers the 3 moderation routes, `report` rate window, Sysop `flag_post`. Frontend: moderation route and nav (moderator role also required). | Partly. `-c moderationEnabled=true` adds the GSI, the moderation function, role, routes, `PATCH` in CORS, and `MODERATION_ENABLED=true` on the moderation and Sysop functions. The Amplify build still sets `VITE_MODERATION_ENABLED=false`. |
| Status screen | `STATUS_ENABLED` | `VITE_STATUS_ENABLED` | Backend reads the flag but no code uses it; `GET /system/status` is always registered. Frontend: `/status` route and nav. | No. Hard-coded `false` in the backend environment and the Amplify build variables. |
| Game | `GAME_ENABLED` | `VITE_GAME_ENABLED` | Frontend only (CODEBREAKER has no backend). | No. Hard-coded `false`. |
| File library (P2) | `FILE_LIBRARY_ENABLED` | `VITE_FILE_LIBRARY_ENABLED` | Read but unused. | No. Hard-coded `false`. |
| MCP (P2) | `MCP_ENABLED` | none | Read but unused; no MCP adapter exists. | No. Hard-coded `false`. |
| Demo access | `DEMO_AUTH_ENABLED`, `DEMO_NON_PRIVILEGED_ENABLED`, `DEMO_PRIVILEGED_ENABLED`, `DEMO_HANDLE_ALLOWLIST`, `DEMO_HANDLE_ROLE_MAP`, `DEMO_CREDENTIAL_PARAMETER` | none | Demo sessions and the only path to a `moderator` role. | No. The three switches are hard-coded `false`; no allowlist, role map, or credential parameter is passed. |
| Live AI | `LIVE_AI_ENABLED`, `BEDROCK_MODEL_ID` | none | Enables the live planner. | Yes: `-c liveAiEnabled=true -c bedrockModelId=...` (live use still needs a stored `live` health record). |
| Local_Mode | none | `VITE_LOCAL_MODE`, `VITE_API_BASE_URL` | Local_Mode is on when no API URL is set. | Amplify build sets `VITE_LOCAL_MODE=false` and `VITE_API_BASE_URL=<frontendOrigin>/api`. |

Every flag defaults to `false`. A disabled backend route returns 404; a disabled frontend route is not registered and has no nav item. Hiding UI is not authorization; the server checks every P1 call.

## Known gaps

- **Model verification is not wired.** `services/model_verification.py` has no Lambda entry point and is run manually (`docs/deployment.md` section 10). The maintenance role already has the Bedrock read permissions for it. AI health is stored in DynamoDB (`SYSTEM#AI_HEALTH`), not in the `ai-verification` SSM parameter, which nothing reads or writes.
- **`dynamodb:LeadingKeys` conditions are not applied.** Design 3.2 calls for key-prefix conditions on base-table item actions; the roles use exact actions and ARNs only.
- **No reconciliation schedule.** `{"action": "reconcile"}` runs only when invoked by an operator. There is no EventBridge rule. Each run handles at most 5 roots, 20 replies per root, 11 collection Queries, 250 entry reads, and 100 repair writes, resuming from a checkpoint.
- **No stale search-entry cleanup.** Reads exclude stale or inactive candidates. Reconcile repairs entries only for posts it reaches through the board and thread indexes, and only when invoked; nothing sweeps entries whose post is gone.
- **Demo enablement is not wired in CDK or the frontend.** The backend stack hard-codes the demo switches to `false` and passes no allowlist, role map, or credential parameter; the Amplify build has no demo variables; Local_Mode rejects demo entry. As a result no deployment or Local_Mode session can hold the `moderator` role, so the P1 queue and review are unreachable end to end.
- **Moderation frontend flag is not wired in CDK.** `moderationEnabled` does not change `VITE_MODERATION_ENABLED` in the Amplify build.
- **One session per demo handle.** A demo handle reservation blocks a second concurrent session.
- **`frontendOrigin` must be updated** to the Amplify branch URL (or custom domain) after the first deploy; Origin checks and CORS use it.
- **Contract deviations** listed in `docs/api.md` (logout 204 without a session, extra `unavailable`/`observedAt` members, no per-session 429 on read and session routes).

## Differences from design

| Area | Design | Code |
|---|---|---|
| `ReportsByStatus` GSI | Listed with the other GSIs (4.2) | Synthesized only with `moderationEnabled` |
| AI verification state | `AI_VERIFICATION_PARAMETER` SSM port (2.3, 10.2) | Stored in DynamoDB `SYSTEM#AI_HEALTH`; the SSM parameter is created but unused |
| IAM | `dynamodb:LeadingKeys` restrictions (3.2) | Not applied |
| Reconciliation | Rotating reconciliation (3.3) | Manual invocation only |
| `STATUS_ENABLED` | Gates the P1 status screen | Backend flag is unused; only the frontend flag gates the screen |
| HTTP contract | Design 8.2 | See `docs/api.md`, "Differences from design 8.2" |
