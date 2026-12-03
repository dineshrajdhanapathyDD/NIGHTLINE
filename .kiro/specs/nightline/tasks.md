# Implementation Plan: NIGHTLINE

## Overview

This plan builds NIGHTLINE in priority gates. P0 delivers scaffolding, shared validation, the single-table DynamoDB repositories with bounded search, Python services and Lambda handlers, secure sessions, the React terminal with Local_Mode, the grounded Sysop with deterministic fallback, and CDK TypeScript infrastructure. P1 adds moderation, CODEBREAKER, verified status, full test suites, Kiro steering/hooks/agent, and documentation. P2 adds the optional MCP adapter and file library.

Languages follow the design: Python (pytest, Hypothesis) for `backend/`, TypeScript (Vitest, fast-check, Playwright) for `frontend/`, and CDK TypeScript for `infrastructure/`. Local validation uses in-memory fakes and needs no AWS credentials. No task deploys: CDK work stops at `cdk synth --strict` plus a documented diff, approval, read-back, and teardown runbook. Performance targets are recorded measurements, not gates.

Each task lists requirements, files, outcome, and a single-run validation. Each task group carries a rollback note.

## Tasks

### P0 gate

- [x] 1. Scaffold repository and toolchains
  - Files: `frontend/` (Vite React TS, Tailwind, React Router, Vitest, fast-check, Playwright), `backend/` (handlers, services, repositories, agents, tools, models, shared, tests), `infrastructure/` (CDK TS), `sample-data/`, `docs/`, root `.gitignore`, pinned lockfiles (`package-lock.json`, `requirements.lock` with hashes)
  - Outcome: empty packages build; scripts `lint`, `typecheck`, `test:unit:ci` (vitest run), `build` exist; pytest and Hypothesis configured
  - Validate: `npm ci && npm run typecheck && npm run test:unit:ci` in `frontend/`; `python -m pytest -q` in `backend/`; `npx tsc --noEmit` in `infrastructure/`
  - Rollback: delete the scaffold commit; nothing outside the workspace is touched
  - _Requirements: 15.1, 15.7, 17.1, 17.8, 19.1, 20.1_

- [x] 2. Backend shared foundations
  - Rollback: revert `backend/shared/`; no callers exist yet
  - [x] 2.1 Implement config loader, Safe_Error catalog, request IDs, and structured logging
    - Files: `backend/shared/config.py`, `errors.py`, `logging.py`, `request_context.py`
    - Outcome: config schema from design 2.3 with default-false flags and no `BEDROCK_MODEL_ID` default; error codes from design 7.2 map to the common envelope; logs exclude bodies, cookies, secrets
    - Validate: `python -m pytest tests/unit/test_shared.py -q`
    - _Requirements: 6.4, 6.5, 8.3, 17.6, 17.7, 17.9_
  - [x] 2.2 Implement IDs, UTC time, and signed opaque cursors
    - Files: `backend/shared/ids.py`, `clock.py`, `cursors.py`
    - Outcome: 128-bit public IDs; fixed-width RFC 3339 ms timestamps; versioned HMAC cursors scoped to route and query; tampered, expired, or mismatched cursors raise `INVALID_CURSOR`
    - Validate: `python -m pytest tests/unit/test_cursors.py -q`
    - _Requirements: 6.6, 16.6_
  - [ ]* 2.3 Write unit tests for safe error mapping and log redaction
    - Assert no table names, key expressions, stack traces, or credential values in envelopes or logs
    - _Requirements: 6.4, 6.6, 9.7, 17.9_

- [x] 3. Domain models, validation, and public serializers
  - Rollback: revert `backend/models/`; repositories are not yet wired
  - [x] 3.1 Implement entity models, validators, and allowlisted public serializers
    - Files: `backend/models/entities.py`, `validation.py`, `public.py`
    - Outcome: Handle regex, board enum, title 3-120, content 1-5,000, reason 10-500, question 1-1,000, keyword 2-100, page limits; Root_Post and Reply constructors enforce invariants with no parent reference; serializers build new allowlisted objects
    - Validate: `python -m pytest tests/unit/test_models.py -q`
    - _Requirements: 2.3, 5.3, 5.4, 5.6, 6.3, 16.2, 16.3_
  - [ ]* 3.2 Write property test for root and reply invariants
    - **Property 4: Root and reply representations preserve their invariants**
    - **Validates: Requirements 5.3, 5.4, 5.5, 5.6, 16.2, 16.3, 20.4**
  - [ ]* 3.3 Write property test for community text as data in serializers
    - **Property 15: Community text remains data at every rendering boundary** (backend serializer half)
    - **Validates: Requirements 3.8, 6.8, 9.1, 9.2**

- [x] 4. Create deterministic sample data fixtures
  - Files: `sample-data/boards.json`, `sample-data/discussions.json`, `sample-data/README.md`
  - Outcome: five boards with stable IDs; at least two roots and two replies per board; six or more Handles; timestamps across seven days; stable seed IDs; original content
  - Validate: `python -m pytest tests/unit/test_sample_data.py -q` checks counts, invariants, and ID stability
  - Rollback: revert fixture files; seed is idempotent by stable ID
  - _Requirements: 4.1, 4.3, 4.4, 15.3_

- [x] 5. Repository ports and DynamoDB single-table adapters
  - Rollback: revert `backend/repositories/`; services fall back to the in-memory adapter for tests
  - [x] 5.1 Define repository ports and the in-memory adapter
    - Files: `backend/repositories/ports.py`, `memory.py`
    - Outcome: Session, Board, Post, Search, Status, Idempotency, Rate, Maintenance ports; in-memory adapter with Query and BatchGet work counters
    - Validate: `python -m pytest tests/unit/test_memory_repo.py -q`
    - _Requirements: 15.7, 16.1, 16.4_
  - [x] 5.2 Implement the DynamoDB adapter for sessions, boards, posts, idempotency, rates, and counters
    - Files: `backend/repositories/dynamo/table.py`, `sessions.py`, `posts.py`, `idempotency.py`, `rates.py`
    - Outcome: key schema and sparse GSIs `BoardRoots` and `ThreadReplies` per design 4.2; post and reply creation in one bounded transaction with conditions; strongly consistent GetItem for sessions; no Scan anywhere
    - Validate: `python -m pytest tests/unit/test_dynamo_repo.py -q` using botocore Stubber, no AWS credentials
    - _Requirements: 4.5, 5.1, 5.2, 16.4, 16.5, 16.7_
  - [x] 5.3 Implement the bounded search repository and snapshot cursor
    - Files: `backend/repositories/dynamo/search.py`, `backend/services/tokenize.py`
    - Outcome: token entries written with posts; first page uses at most 3 term Queries and 450 inspected entries; each page uses at most one strongly consistent BatchGet capped at page size (max 50); later pages repeat no term Queries; inactive or stale posts excluded; `partial` and `truncated` set separately
    - Validate: `python -m pytest tests/unit/test_search_repo.py -q` asserting work counters
    - _Requirements: 5.10, 5.11, 5.12, 5.13, 16.8, 16.9_
  - [ ]* 5.4 Write property test for board and thread traversal
    - **Property 6: Board and thread traversal is totally ordered and stable**
    - **Validates: Requirements 5.1, 5.2, 16.5, 16.6, 20.5, 20.8**
  - [ ]* 5.5 Write property test for search work bounds and relevance order
    - **Property 7: Bounded search obeys work ceilings and deterministic relevance order**
    - **Validates: Requirements 5.10, 5.11, 5.12, 16.8**
  - [ ]* 5.6 Write property test for search snapshot traversal and current-state exclusion
    - **Property 8: Search snapshot traversal is stable and current state wins**
    - **Validates: Requirements 5.10, 5.11, 5.12, 16.6, 16.9, 20.5, 20.8**
  - [ ]* 5.7 Write DynamoDB Local integration tests for keys, conditions, GSIs, and TTL
    - Marked `integration`; skipped when DynamoDB Local is not running
    - _Requirements: 16.4, 16.5, 20.3_

- [x] 6. Identity service and secure sessions
  - Rollback: revert `backend/services/identity.py`; demo access stays disabled by default config
  - [x] 6.1 Implement IdentityService, secret provider, and demo policy
    - Files: `backend/services/identity.py`, `backend/shared/secrets.py`
    - Outcome: 384-bit opaque credential, keyed hash at rest; guest role forced; handle reservation transaction; master, mode, and allowlist switches; privileged demo requires credential from SSM or Secrets Manager; identical `DEMO_ACCESS_DENIED` for every failure; logout invalidates
    - Validate: `python -m pytest tests/unit/test_identity.py -q` with a fake secret provider
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.11, 2.13, 2.15, 2.16_
  - [ ]* 6.2 Write property test for guest identity and claim forcing
    - **Property 2: Guest identity and session claims cannot elevate authority**
    - **Validates: Requirements 2.2, 2.3, 2.7, 2.11, 2.16**
  - [ ]* 6.3 Write property test for non-revealing demo configuration
    - **Property 3: Demo configuration is authoritative and failures are non-revealing**
    - **Validates: Requirements 2.4, 2.5, 2.6, 2.8, 2.9**

- [x] 7. Community, rate, status, and maintenance services
  - Rollback: revert the affected service module; repository data is unchanged
  - [x] 7.1 Implement BoardService, ThreadService, PostService, SearchService, and idempotency
    - Files: `backend/services/boards.py`, `threads.py`, `posts.py`, `search.py`
    - Outcome: reply targets resolved from stored active root; reply ID to root-only operation returns `ROOT_POST_REQUIRED` with public `threadId` and no write; idempotency scope `(actor, operation, key)` with canonical SHA-256 hash and 409 on mismatch
    - Validate: `python -m pytest tests/unit/test_community_services.py -q`
    - _Requirements: 4.2, 5.1, 5.2, 5.3, 5.5, 5.7, 5.8, 5.9, 16.7_
  - [ ]* 7.2 Write property test for reply target derivation
    - **Property 5: Reply targets and associations come only from a stored active root**
    - **Validates: Requirements 5.5, 5.7, 5.8, 16.7**
  - [ ]* 7.3 Write property test for idempotent creates
    - **Property 9: Equivalent retries create one logical result**
    - **Validates: Requirements 5.9, 10.4, 16.5, 20.7**
  - [x] 7.4 Implement per-session fixed-window rate limiter
    - Files: `backend/services/rate_limit.py`
    - Outcome: 10 creates per minute, 30 Sysop per hour, independent P1 report window; 429 with `Retry-After`; denied requests call no service
    - Validate: `python -m pytest tests/unit/test_rate_limit.py -q`
    - _Requirements: 17.3_
  - [ ]* 7.5 Write property test for rate windows
    - **Property 11: Session rate windows enforce their exact limits**
    - **Validates: Requirements 17.2, 17.3**
  - [x] 7.6 Implement StatusService and MaintenanceService seed and bounded reconciliation
    - Files: `backend/services/status.py`, `maintenance.py`
    - Outcome: counts from verified counters or null plus `unavailable`; seed uses conditional puts by stable seed ID and preserves user posts; reconciliation uses Query with checkpoint and stated per-run ceilings, no Scan
    - Validate: `python -m pytest tests/unit/test_status_maintenance.py -q`
    - _Requirements: 4.2, 4.3, 4.4, 13.2, 13.3, 16.8_
  - [ ]* 7.7 Write property test for counter honesty and reconciliation
    - **Property 16: Counters and status remain honest under reconciliation and failure**
    - **Validates: Requirements 4.2, 13.2, 13.3, 16.9, 18.7**

- [x] 8. Lambda transport handlers
  - Rollback: revert `backend/handlers/`; services remain tested independently
  - [x] 8.1 Implement the shared HTTP pipeline
    - Files: `backend/handlers/pipeline.py`
    - Outcome: ordered checks per design 7.1; 32 KiB limit with 413 before parsing; JSON content type; unknown fields rejected; exact Origin on state-changing cookie requests; `__Host-nightline_session` cookie attributes; `Cache-Control: no-store`, `nosniff`, `X-Request-Id`
    - Validate: `python -m pytest tests/unit/test_pipeline.py -q`
    - _Requirements: 2.16, 6.2, 6.3, 6.4, 6.5, 17.2, 17.4_
  - [x] 8.2 Implement session, community-read, community-write, and maintenance handlers
    - Files: `backend/handlers/session.py`, `community_read.py`, `community_write.py`, `maintenance.py`
    - Outcome: P0 routes from design 14.2 wired to services; maintenance has no public route
    - Validate: `python -m pytest tests/unit/test_handlers.py -q`
    - _Requirements: 2.12, 2.13, 4.1, 5.1, 5.2, 5.3, 5.5, 5.10, 6.1_
  - [ ]* 8.3 Write P0 API contract tests
    - JSON Schemas in `backend/tests/contract/schemas/`; every P0 endpoint, envelope, auth class, page shape, multibyte 32 KiB boundary, and demo enablement
    - _Requirements: 6.1, 6.4, 6.6, 20.3_

- [x] 9. Checkpoint - backend core
  - Run `python -m pytest -q` in `backend/` without AWS credentials. Ensure all tests pass, ask the user if questions arise. Record actual pass, fail, or not-run counts in `docs/evidence/checkpoint-backend.md`.

- [x] 10. Grounded Sysop with Strands, Bedrock, and deterministic fallback
  - Rollback: set `LIVE_AI_ENABLED=false`; fallback stays operational; revert `backend/agents/` and `backend/tools/` if needed
  - [x] 10.1 Implement ToolBudget and P0 tool adapters
    - Files: `backend/tools/budget.py`, `backend/tools/community_tools.py`
    - Outcome: `list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, `summarize_board` with closed schemas over existing services; limits of 6 calls, 100 posts, 24,000 chars, 20 Queries, 1,000 entries; `bounded:true` marker; no tool reads env, secrets, sessions, URLs, or raw queries
    - Validate: `python -m pytest tests/unit/test_tools.py -q`
    - _Requirements: 7.2, 9.3, 9.4, 9.5_
  - [x] 10.2 Implement labeled-channel prompt builder and citation validator
    - Files: `backend/agents/prompts.py`, `citations.py`
    - Outcome: system, tools, user question, and retrieved data in separate labeled channels; citations resolved against the grounding set; invented IDs rejected; 180-word and 5-citation limits; advisory label `AI recommendation - human review required`
    - Validate: `python -m pytest tests/unit/test_prompts_citations.py -q`
    - _Requirements: 7.4, 7.11, 7.12, 9.1, 9.2_
  - [x] 10.3 Implement the deterministic fallback engine
    - Files: `backend/agents/fallback.py`
    - Outcome: same `AnswerPlanner` interface; extractive templates for summary, discovery, thread, board guidance, and no-match; no randomness
    - Validate: `python -m pytest tests/unit/test_fallback.py -q`
    - _Requirements: 7.5, 8.5, 8.6, 8.7_
  - [ ]* 10.4 Write property test for fallback determinism and grounding
    - **Property 12: Deterministic fallback is grounded and repeatable** (backend half; compares answer, citations, order, not `observedAt`)
    - **Validates: Requirements 8.5, 8.6, 8.7, 8.8, 15.3, 15.5**
  - [x] 10.5 Implement the Strands Bedrock adapter and model verification job
    - Files: `backend/agents/strands_adapter.py`, `backend/services/model_verification.py`
    - Outcome: model ID read only from `BEDROCK_MODEL_ID`; verification writes state to the `AI_VERIFICATION_PARAMETER` port; live is used only when verified and enabled; 8.5 s live deadline
    - Validate: `python -m pytest tests/unit/test_strands_adapter.py -q` with a mocked model; no Bedrock call
    - _Requirements: 8.2, 8.3, 8.4, 8.5_
  - [x] 10.6 Implement the Sysop orchestrator and handler
    - Files: `backend/agents/orchestrator.py`, `backend/handlers/sysop.py`
    - Outcome: live then fallback within 14 s; response `{answer, mode, citations, observedAt, availability}`; total failure returns retryable `SYSOP_UNAVAILABLE`; P0 has no report write path; logs record tool metadata only
    - Validate: `python -m pytest tests/unit/test_orchestrator.py -q`
    - _Requirements: 7.1, 7.6, 7.7, 7.8, 7.9, 8.8, 8.9, 9.7, 18.3_
  - [ ]* 10.7 Write property test for Sysop budgets and advisory-only writes
    - **Property 13: Sysop budgets and advisory writes fail closed**
    - **Validates: Requirements 7.2, 7.10, 7.11, 7.12, 9.3, 9.4, 9.5, 9.6**
  - [ ]* 10.8 Write direct and stored prompt-injection tests
    - Cases from design 11.3; assert side effects (tool registry, writes, logs) show zero unauthorized actions
    - _Requirements: 9.2, 9.8_

- [x] 11. Frontend foundation
  - Rollback: revert `frontend/src/app/`, `lib/api/`, `styles/`
  - [x] 11.1 Implement validated public config, design tokens, router, and not-found route
    - Files: `frontend/src/app/config.ts`, `routes.tsx`, `NotFound.tsx`, `frontend/src/styles/tokens.css`, `tailwind.config.ts`
    - Outcome: schema-parsed `VITE_*` flags with Local_Mode default when no API URL; tokens meeting 4.5:1 and 3:1 contrast; preferred mono font stack; P1/P2 routes absent unless flagged
    - Validate: `npm run typecheck && npm run test:unit:ci -- src/app`
    - _Requirements: 14.1, 14.2, 14.3, 15.1, 15.2, 15.6_
  - [x] 11.2 Implement the typed API client
    - Files: `frontend/src/lib/api/client.ts`, `errors.ts`, `schemas.ts`
    - Outcome: credentialed requests; Safe_Error parsing; response schema checks; Idempotency-Key reuse per intent; AbortController and out-of-order protection; bounded retry for reads only
    - Validate: `npm run test:unit:ci -- src/lib/api`
    - _Requirements: 6.1, 6.4, 8.1, 18.7_
  - [ ]* 11.3 Write unit tests for config validation and API error mapping
    - _Requirements: 15.2, 6.4_

- [x] 12. Command parser and formatter
  - Rollback: revert `frontend/src/lib/commands/`; visible navigation remains the fallback path
  - [x] 12.1 Implement the pure command grammar, parser, and formatter
    - Files: `frontend/src/lib/commands/model.ts`, `parse.ts`, `format.ts`
    - Outcome: grammar from design 13.3; case-insensitive names; `CommandError` with syntax and closest suggestion; empty input not executed
    - Validate: `npm run test:unit:ci -- src/lib/commands`
    - _Requirements: 3.1, 3.2, 3.4_
  - [ ]* 12.2 Write property test for command round trips
    - **Property 1: Command grammar round trips**
    - **Validates: Requirements 3.1, 3.9**

- [x] 13. Local_Mode adapters
  - Rollback: disable `VITE_LOCAL_MODE`; clear the versioned local namespace
  - [x] 13.1 Implement local repository, local search, and TypeScript deterministic fallback
    - Files: `frontend/src/lib/local/repository.ts`, `search.ts`, `fallback.ts`, `reset.ts`
    - Outcome: imports `sample-data/`; persists local posts in a versioned namespace; confirmation-protected reset; same citation and no-match rules as backend fallback; output labeled `fallback` and `local`
    - Validate: `npm run test:unit:ci -- src/lib/local`
    - _Requirements: 15.3, 15.4, 15.5_
  - [ ]* 13.2 Write property test for local fallback determinism
    - **Property 12: Deterministic fallback is grounded and repeatable** (Local_Mode half)
    - **Validates: Requirements 8.7, 15.3, 15.5**

- [x] 14. Accessible terminal shell
  - Rollback: revert `frontend/src/components/terminal/`; CRT effects can be disabled independently
  - [x] 14.1 Implement TerminalWindow, TerminalHeader, TerminalPrompt, CommandHistory, and state contexts
    - Files: `frontend/src/components/terminal/*.tsx`, `frontend/src/lib/state/{session,terminal,feature}.tsx`
    - Outcome: labeled command input; 50-entry history without auto-execute; `CLEAR` clears transcript only; polite live region without focus moves; text-encoded output; skip link; CRT toggle; reduced motion; 44 px targets; persistent visible navigation for every enabled feature
    - Validate: `npm run test:unit:ci -- src/components/terminal`
    - _Requirements: 3.3, 3.5, 3.6, 3.7, 3.8, 3.10, 1.6, 1.7, 14.4, 14.5, 14.7, 14.8, 14.9_
  - [ ]* 14.2 Write property test for text-safe terminal rendering
    - **Property 15: Community text remains data at every rendering boundary** (frontend half)
    - **Validates: Requirements 3.8, 6.8, 9.1, 9.2**
  - [ ]* 14.3 Write unit tests for history recall, input preservation, and live-region focus stability
    - _Requirements: 3.3, 3.4, 3.10_

- [x] 15. Connection screen, entry, and session lifecycle UI
  - Rollback: revert `ConnectionScreen` and entry routes; session API is unchanged
  - [x] 15.1 Implement ConnectionScreen, guest and demo entry, restore, and logout
    - Files: `frontend/src/components/terminal/ConnectionScreen.tsx`, `frontend/src/app/EnterRoute.tsx`, `ProfileRoute.tsx`
    - Outcome: ASCII logo, local clock updated each second, `CHECKING STATUS` to `BBS ONLINE` or `BBS UNAVAILABLE` with retry and local action; Enter BBS skips animation; generated handle; masked non-persisted demo credential field only when enabled; restore on reload; expired session explanation; logout returns to `/`
    - Validate: `npm run test:unit:ci -- src/app/EnterRoute src/components/terminal/ConnectionScreen`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.8, 2.1, 2.10, 2.12, 2.13, 2.14_
  - [ ]* 15.2 Write unit tests for status states, clock updates, and session restore/expiry
    - _Requirements: 1.2, 1.4, 2.12_

- [x] 16. Community UI
  - Rollback: revert `frontend/src/components/community/`; API and local adapters are unchanged
  - [x] 16.1 Implement BoardList, BoardCard, and MessageThread
    - Files: `frontend/src/components/community/BoardList.tsx`, `BoardCard.tsx`, `MessageThread.tsx`
    - Outcome: verified counts or `UNAVAILABLE`; accurate empty state with working compose; UTC `YYYY-MM-DD HH:mm:ss UTC` with full value for assistive tech; cursor pagination; loading, error, retry states
    - Validate: `npm run test:unit:ci -- src/components/community/Board src/components/community/MessageThread`
    - _Requirements: 4.6, 4.7, 5.1, 5.2, 5.16, 5.17_
  - [x] 16.2 Implement MessageComposer for roots and replies
    - Files: `frontend/src/components/community/MessageComposer.tsx`
    - Outcome: field-associated validation; character guidance; idempotent submit; input preserved on error; success state; protected route returns to entry when unauthenticated
    - Validate: `npm run test:unit:ci -- src/components/community/MessageComposer`
    - _Requirements: 5.3, 5.5, 5.8, 5.17, 14.7_
  - [x] 16.3 Implement search and profile views and wire commands to routes
    - Files: `frontend/src/components/community/SearchView.tsx`, `frontend/src/app/commandRouter.ts`
    - Outcome: no-match message with keyword, filter, and path back; partial or truncated disclosure; every command maps to the same route as its visible control
    - Validate: `npm run test:unit:ci -- src/components/community/SearchView src/app/commandRouter`
    - _Requirements: 3.6, 3.7, 5.14, 5.15, 5.17_
  - [ ]* 16.4 Write component tests for empty, error, partial-search, and pagination states
    - _Requirements: 4.6, 5.14, 5.15, 5.17_

- [x] 17. Sysop UI
  - Rollback: revert `frontend/src/components/sysop/`
  - [x] 17.1 Implement SysopPanel and SysopResponse
    - Files: `frontend/src/components/sysop/SysopPanel.tsx`, `SysopResponse.tsx`
    - Outcome: shows mode, availability, observation time, answer as text, working citation links to threads and posts; question preserved with retry on failure; local label in Local_Mode
    - Validate: `npm run test:unit:ci -- src/components/sysop`
    - _Requirements: 7.4, 7.8, 8.1, 8.8, 8.9, 15.5_
  - [ ]* 17.2 Write component tests for live, fallback, no-match, and retry states
    - _Requirements: 7.5, 8.9_

- [x] 18. CDK TypeScript infrastructure (synth only)
  - Rollback: revert `infrastructure/`; nothing is deployed by these tasks
  - [x] 18.1 Implement CDK app config, naming, tags, and data stack
    - Files: `infrastructure/bin/nightline.ts`, `lib/config.ts`, `lib/data-stack.ts`
    - Outcome: `TARGET_ACCOUNT_ID` and `TARGET_REGION` required, no defaults; `nightline-<env>-<purpose>` names; tags `Project`, `Environment`, `Owner=dines`, `ManagedBy=cdk`; on-demand table, `BoardRoots` and `ThreadReplies` GSIs, TTL, PITR, deletion protection, retain policy
    - Validate: `npx cdk synth --strict` with placeholder context, no credentials
    - _Requirements: 16.4, 19.1, 19.3, 19.4, 19.6_
  - [x] 18.2 Implement backend stack
    - Files: `infrastructure/lib/backend-stack.ts`, `lib/lambda-bundling.ts`
    - Outcome: HTTP API routes per design 14.2; per-handler roles with exact actions and table/index ARNs; Bedrock invoke on exact verified ARNs only on Sysop role; generated pepper and cursor secrets; log retention; stage throttle 20/40; no VPC, NAT, load balancer, or OpenSearch
    - Validate: `npx cdk synth --strict`
    - _Requirements: 8.3, 17.2, 17.5, 17.6, 19.1, 19.6_
  - [x] 18.3 Implement frontend Amplify stack
    - Files: `infrastructure/lib/frontend-stack.ts`
    - Outcome: `/api/<*>` proxy rewrite then SPA rewrite; CSP, nosniff, Referrer-Policy headers; public flags only
    - Validate: `npx cdk synth --strict`
    - _Requirements: 15.6, 19.1_
  - [ ]* 18.4 Write CDK assertion tests
    - No wildcard actions or resources, no excluded resource types, required tags, no P1 report index grants in P0 roles
    - Validate: `npm test -- --run` in `infrastructure/`
    - _Requirements: 17.5, 19.4, 19.6_
  - [x] 18.5 Write deployment and teardown runbook scripts without executing them
    - Files: `infrastructure/scripts/preflight.ts` (caller identity vs target account), `scripts/readback.ts` (read-only checks), `docs/deployment.md`
    - Outcome: documented `synth`, `diff`, explicit approval, deploy, read-back, model verification, seed, and teardown choices (preserve, export then remove, delete) with cost notes
    - Validate: inspection of `docs/deployment.md`; `npx tsc --noEmit`
    - _Requirements: 19.2, 19.5, 19.7, 19.8_

- [x] 19. Checkpoint - P0 gate before P1
  - Run `python -m pytest -q` (backend), `npm run lint && npm run typecheck && npm run test:unit:ci && npm run build` (frontend), and `npx cdk synth --strict` (infrastructure), all without AWS credentials. Walk the P0 path in a Local_Mode production build (`npm run build && npx vite preview`): enter, open TECH_TALK, publish, ask Sysop and see citations. Ensure all tests pass, ask the user if questions arise. Record actual results in `docs/evidence/checkpoint-p0.md`, marking unrun checks as unrun.

### P1 gate

- [x] 20. Moderation behind Moderation_Enabled
  - Rollback: set `MODERATION_ENABLED=false`; P0 routes, roles, and data remain unchanged
  - [x] 20.1 Implement ModerationRepository and ModerationService
    - Files: `backend/repositories/dynamo/moderation.py`, `backend/services/moderation.py`
    - Outcome: report create with post condition, 24 h dedupe, idempotency; `ReportsByStatus` queue ascending by `createdAt` and report ID; conditional review on open status and current version, else `REPORT_VERSION_CONFLICT`; post visibility unchanged
    - Validate: `python -m pytest tests/unit/test_moderation.py -q`
    - _Requirements: 10.3, 10.4, 10.5, 10.7, 10.8, 10.10_
  - [ ]* 20.2 Write property test for moderation authorization
    - **Property 10: Moderation authorization and state transitions fail closed**
    - **Validates: Requirements 6.7, 10.1, 10.5, 10.6, 10.7, 10.8, 17.4, 20.6**
  - [x] 20.3 Implement the moderation handler and conditional CDK resources
    - Files: `backend/handlers/moderation.py`, `infrastructure/lib/backend-stack.ts`, `lib/data-stack.ts`
    - Outcome: 404 when disabled; moderator re-authorized on every request; 403 with no data for others; GSI3 and moderation role synthesized only when enabled
    - Validate: `python -m pytest tests/unit/test_moderation_handler.py -q`; `npx cdk synth --strict -c moderationEnabled=true`
    - _Requirements: 6.7, 10.1, 10.2, 10.6, 17.3_
  - [x] 20.4 Implement guarded `flag_post` tool
    - Files: `backend/tools/flag_post.py`, `backend/agents/orchestrator.py`
    - Outcome: registered only when enabled; two-channel explicit-intent check; asks for missing reason; returns report ID and state; retrieved text cannot create intent
    - Validate: `python -m pytest tests/unit/test_flag_post.py -q`
    - _Requirements: 7.3, 7.10, 7.12, 9.6_
  - [x] 20.5 Implement ModerationQueue UI and local reports
    - Files: `frontend/src/components/moderation/ModerationQueue.tsx`, `frontend/src/lib/local/reports.ts`
    - Outcome: distinct `User report`, `AI recommendation - human review required`, `Open`, `Reviewed` states; post content, board, handle, reason, time, root-thread link; confirmation and conflict feedback
    - Validate: `npm run test:unit:ci -- src/components/moderation`
    - _Requirements: 10.9, 10.11, 15.4_
  - [ ]* 20.6 Write moderation contract and UI tests
    - _Requirements: 10.5, 10.6, 10.8, 10.9, 20.3_

- [x] 21. NIGHTLINE CODEBREAKER
  - Rollback: set `VITE_GAME_ENABLED=false`; the game has no backend
  - [x] 21.1 Implement game engine
    - Files: `frontend/src/components/game/engine.ts`
    - Outcome: Web Crypto unbiased `0000`-`9999` secret; repeated digits allowed and disclosed; 10 valid guesses; documented hint rule; invalid guesses keep attempts; secret held in memory only
    - Validate: `npm run test:unit:ci -- src/components/game/engine`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5_
  - [ ]* 21.2 Write property test for game hints and secret handling
    - **Property 14: Game scoring and secret handling preserve game invariants**
    - **Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.6**
  - [x] 21.3 Implement GameWindow
    - Files: `frontend/src/components/game/GameWindow.tsx`
    - Outcome: keyboard and touch input; accessible guess history and hints; win, loss with reveal, restart; route back to terminal
    - Validate: `npm run test:unit:ci -- src/components/game`
    - _Requirements: 11.5, 11.6, 11.7_

- [x] 22. Verified status screen and observability
  - Rollback: set `VITE_STATUS_ENABLED=false`; metrics emission is additive
  - [x] 22.1 Implement StatusPanel and backend metrics
    - Files: `frontend/src/components/status/StatusPanel.tsx`, `backend/shared/metrics.py`
    - Outcome: `UNAVAILABLE` for null metrics; `BACKEND ONLINE` only after success; `LOCAL MODE - SAMPLE DATA` in Local_Mode; live, fallback, unavailable AI states; stale-data label on failed refresh; metrics for requests, errors, latency, throttles, fallback, tool outcomes without content
    - Validate: `npm run test:unit:ci -- src/components/status`; `python -m pytest tests/unit/test_metrics.py -q`
    - _Requirements: 13.1, 13.3, 13.4, 13.5, 18.7, 18.8_
  - [ ]* 22.2 Write status and stale-refresh tests
    - _Requirements: 13.3, 18.7_

- [ ] 23. Full automated test suites
  - Rollback: test-only; revert failing test additions only after recording the failure
  - [ ]* 23.1 Complete API contract suite for all endpoints including P1
    - Validate: `python -m pytest tests/contract -q`
    - _Requirements: 6.1, 20.3_
  - [ ]* 23.2 Write Playwright E2E and axe accessibility suites
    - Files: `frontend/e2e/p0.spec.ts`, `p1-moderation.spec.ts`, `a11y.spec.ts`
    - P0 flow in Local_Mode production preview: entry, visible and command navigation, read, post, reply, search, Sysop citations, logout, 320 px layout, keyboard-only, deep links; P1 report and review when enabled
    - Validate: `npm run test:e2e:ci`
    - _Requirements: 14.3, 14.4, 14.5, 14.6, 15.6, 20.10_
  - [ ]* 23.3 Write security suite and dependency audit scripts
    - XSS, CSRF/Origin, session, demo escalation, IDOR, log and secret scans; `npm audit --omit=dev`, `python -m pip_audit -r requirements.lock`
    - _Requirements: 9.8, 17.8, 20.9_
  - [ ]* 23.4 Write non-gating performance measurement scripts
    - Files: `scripts/perf/lighthouse.mjs`, `scripts/perf/load.py`; results recorded with environment; AWS runs need separate approval; unrun results labeled unrun
    - _Requirements: 18.1, 18.2, 18.4, 18.5, 18.10_

- [x] 24. Kiro steering, hooks, and specialist agent
  - Rollback: delete the added `.kiro` files; application code is unaffected
  - [x] 24.1 Write steering files
    - Files: `.kiro/steering/product.md`, `architecture.md`, `coding-standards.md`, `ui-design.md`, `security.md`
    - Validate: inspection that content is project-specific and matches the design
    - _Requirements: 21.1, 21.2_
  - [x] 24.2 Write Kiro hooks
    - Files: `.kiro/hooks/*.json` for frontend lint and format, typecheck, backend pytest, contract validation, and security-sensitive review
    - Outcome: single-run commands with file triggers; no deploy or destructive commands
    - Validate: inspection of each hook trigger and command
    - _Requirements: 21.3, 21.4_
  - [x] 24.3 Write the specialist agent
    - Files: `.kiro/agents/nightline-specialist.md`
    - Validate: inspection for coverage of the Requirement 21.5 and 21.6 topics
    - _Requirements: 21.5, 21.6_

- [x] 25. Documentation and demo readiness
  - Rollback: revert docs; no runtime effect
  - [x] 25.1 Write README, example env files, LICENSE, and `.gitignore` review
    - Files: `README.md`, `frontend/.env.example`, `backend/.env.example`, `LICENSE`
    - Outcome: setup, versions, permissions, Region and model verification, demo enablement without credential values, local dev, test commands, troubleshooting, teardown; placeholders only
    - Validate: inspection; `git grep` finds no secret-like values
    - _Requirements: 23.1, 23.2, 23.4, 23.6, 23.8_
  - [x] 25.2 Write API, architecture, and sample-data docs
    - Files: `docs/api.md`, `docs/architecture.md`, `sample-data/README.md`
    - Validate: inspection against design 8.2; verified versus planned behavior labeled
    - _Requirements: 23.2, 23.3_
  - [x] 25.3 Write the three-minute demo script and operations runbook
    - Files: `docs/demo-script.md`, `docs/operations.md`
    - Outcome: P0 script with timer, honest fallback presenter notes, optional P1 extension; health checks, log lookup by request ID, failure diagnosis, rollback
    - Validate: inspection
    - _Requirements: 18.9, 23.5, 23.7_

- [x] 26. Checkpoint - P1 gate before P2
  - Run all single-run backend, frontend, contract, E2E, and `cdk synth --strict` commands without AWS credentials, with and without `MODERATION_ENABLED`. Re-verify the P0 path against a Local_Mode production build. Ensure all tests pass, ask the user if questions arise. Record actual results, unrun checks, and known limitations in `docs/evidence/checkpoint-p1.md`.

### P2 gate

- [ ] 27. Optional MCP adapter
  - Rollback: set `MCP_ENABLED=false` or remove `backend/mcp/`; P0 and P1 are unaffected
  - [~] 27.1 Implement MCP adapter over existing services
    - Files: `backend/mcp/server.py`
    - Outcome: `list_boards`, `search_posts`, `get_thread`, `summarize_board`, plus `flag_post` only when moderation is enabled; same validation; structured safe errors; no own data or rules
    - Validate: `python -m pytest tests/unit/test_mcp.py -q`
    - _Requirements: 22.1, 22.2, 22.3, 22.4, 22.5_
  - [ ]* 27.2 Write MCP and HTTP parity and failure-isolation tests
    - _Requirements: 22.2, 22.5_

- [ ] 28. Optional curated file library
  - Rollback: set `VITE_FILE_LIBRARY_ENABLED=false`; the optional library stack is not synthesized
  - [~] 28.1 Create the library manifest, assets, and optional CDK construct
    - Files: `sample-data/library/manifest.json`, `sample-data/library/files/*`, `infrastructure/lib/optional-library-stack.ts`
    - Outcome: allowlisted IDs with byte size and hash; attachment filename, content type, `nosniff`; no upload or write path
    - Validate: `npx cdk synth --strict -c fileLibraryEnabled=true`
    - _Requirements: 12.2, 12.3, 12.4_
  - [~] 28.2 Implement FileLibrary UI
    - Files: `frontend/src/components/library/FileLibrary.tsx`
    - Outcome: metadata list; integrity check; unavailable files have no download action
    - Validate: `npm run test:unit:ci -- src/components/library`
    - _Requirements: 12.1, 12.5_
  - [ ]* 28.3 Write manifest integrity and path-rejection tests
    - _Requirements: 12.2, 12.4, 12.5_

- [~] 29. Final checkpoint
  - Run every single-run suite and build with P2 flags on and off; confirm no P0 or P1 regression, otherwise disable the P2 feature. Ensure all tests pass, ask the user if questions arise. Record actual evidence, unrun measurements, and remaining risks in `docs/evidence/final-report.md` without claiming deployment.

## Notes

- Tasks marked with `*` are optional test sub-tasks and can be skipped for a faster MVP. P1 acceptance under Requirement 20 still requires the test suites before P1 is declared complete.
- P0 tasks (1-19) complete before P1 (20-26), and P1 before P2 (27-29), per Requirement 24.1.
- Property tests use Hypothesis (backend) and fast-check (frontend), at least 100 cases each, tagged `Feature: nightline, Property <n>: <title>`.
- No task deploys, creates AWS resources, or calls Bedrock. Deployment follows `docs/deployment.md` only after explicit user approval of a shown `cdk diff`.
- Local validation uses in-memory fakes, botocore Stubber, or DynamoDB Local; no AWS credentials are needed.
- Performance targets are non-gating; record actual results and label unrun measurements as unrun.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1", "4", "11.1"] },
    { "id": 2, "tasks": ["2.2", "3.1", "11.2", "12.1"] },
    { "id": 3, "tasks": ["2.3", "3.2", "3.3", "5.1", "11.3", "12.2"] },
    { "id": 4, "tasks": ["5.2", "13.1"] },
    { "id": 5, "tasks": ["5.3", "6.1", "13.2"] },
    { "id": 6, "tasks": ["5.4", "5.5", "5.6", "5.7", "6.2", "6.3", "7.1", "14.1"] },
    { "id": 7, "tasks": ["7.2", "7.3", "7.4", "14.2", "14.3", "15.1"] },
    { "id": 8, "tasks": ["7.5", "7.6", "15.2", "16.1"] },
    { "id": 9, "tasks": ["7.7", "8.1", "16.2"] },
    { "id": 10, "tasks": ["8.2", "16.3"] },
    { "id": 11, "tasks": ["8.3", "16.4"] },
    { "id": 12, "tasks": ["9"] },
    { "id": 13, "tasks": ["10.1", "18.1"] },
    { "id": 14, "tasks": ["10.2", "10.3"] },
    { "id": 15, "tasks": ["10.4", "10.5"] },
    { "id": 16, "tasks": ["10.6"] },
    { "id": 17, "tasks": ["10.7", "10.8", "17.1", "18.2"] },
    { "id": 18, "tasks": ["17.2", "18.3"] },
    { "id": 19, "tasks": ["18.4", "18.5"] },
    { "id": 20, "tasks": ["19"] },
    { "id": 21, "tasks": ["20.1", "21.1", "24.1"] },
    { "id": 22, "tasks": ["20.2", "20.3", "21.2", "21.3", "24.2"] },
    { "id": 23, "tasks": ["20.4", "22.1", "24.3"] },
    { "id": 24, "tasks": ["20.5", "22.2"] },
    { "id": 25, "tasks": ["20.6", "23.1", "23.3"] },
    { "id": 26, "tasks": ["23.2", "23.4", "25.1"] },
    { "id": 27, "tasks": ["25.2", "25.3"] },
    { "id": 28, "tasks": ["26"] },
    { "id": 29, "tasks": ["27.1", "28.1"] },
    { "id": 30, "tasks": ["27.2", "28.2"] },
    { "id": 31, "tasks": ["28.3"] },
    { "id": 32, "tasks": ["29"] }
  ]
}
```
