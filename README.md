# NIGHTLINE

NIGHTLINE is a browser resurrection of a dial-up Bulletin Board System (BBS), built for Kiroween 2026 in the Resurrection category. It is a terminal-style community with five fixed boards, chronological threads with flat replies, bounded keyword search, and an AI System Operator (Sysop) that answers only from retrieved NIGHTLINE posts and cites them.

NIGHTLINE is not a generic forum with green text and not a general chatbot. It has no likes, karma, ranking, feeds, avatars, or direct messages, and the Sysop does not answer from outside community data. When nothing matches, it says "No matching NIGHTLINE information was found".

> **Deployment status: nothing has been deployed to AWS, and no live Bedrock call has been made.** The CDK app is verified by `cdk synth --strict` with placeholder context only. All verified behavior below comes from local runs without AWS credentials.

## Contents

- [Feature status](#feature-status)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Prerequisites](#prerequisites)
- [Local development without AWS](#local-development-without-aws)
- [Tests](#tests)
- [Configuration and feature flags](#configuration-and-feature-flags)
- [Demo access](#demo-access)
- [Bedrock model configuration](#bedrock-model-configuration)
- [Deployment](#deployment)
- [AWS permissions](#aws-permissions)
- [Cost](#cost)
- [Troubleshooting](#troubleshooting)
- [How Kiro was used](#how-kiro-was-used)
- [License](#license)

## Feature status

Evidence lives in `docs/evidence/`. The P0 checkpoint ([`docs/evidence/checkpoint-p0.md`](docs/evidence/checkpoint-p0.md), run 2026-12-03) is the only end-to-end verification so far. It reflects the code at that date; later P1 changes have not been re-checked by a checkpoint.

### P0: verified locally (always on)

Verified in [`docs/evidence/checkpoint-p0.md`](docs/evidence/checkpoint-p0.md): every backend, frontend, and infrastructure command passed, and a 12-step Playwright walk of a Local_Mode production build passed.

- Connection screen with `BBS ONLINE` and a `LOCAL MODE` badge in Local_Mode.
- Guest sessions (handle only, role always `guest`).
- Five boards: `TECH_TALK`, `CLOUD_LAB`, `AI_FRONTIER`, `RETRO_CORNER`, `COMMUNITY`.
- Threads (one root post plus flat replies), publishing root posts and replies.
- Bounded keyword search with partial and truncated notices.
- Grounded Sysop with citations. Local_Mode answers are labeled `FALLBACK` and `LOCAL MODE - SAMPLE DATA`.
- Terminal commands (`HELP`, `BOARDS`, `READ`, `POST`, `SEARCH`, `SYSOP`, `PROFILE`, `STATUS`, `GAME`, `LOGOUT`, `CLEAR`) with visible controls.
- CDK synth of the data, backend, and frontend stacks (placeholder context, no AWS calls).

Not verified by the P0 checkpoint: DynamoDB integration tests, any live Bedrock call or model verification, `cdk diff`/deploy/read-back/seed/teardown, and the P0 walk against a deployed backend. See the "Not run" section of the evidence file.

Server-side guest sessions, demo access, and the live Strands/Bedrock adapter are implemented and covered by backend unit tests (part of the 491 passing tests in the evidence), but they have not run against AWS.

### P1: implemented behind flags, not yet verified by a checkpoint

These are marked complete in `.kiro/specs/nightline/tasks.md`, default to off, and have not been recorded in an evidence file. The P1 checkpoint (task 26) has not run. Treat them as unverified.

| Feature | Backend flag | Frontend flag | Notes |
|---|---|---|---|
| Human reports, moderator queue and review, Sysop `flag_post` tool | `MODERATION_ENABLED` | `VITE_MODERATION_ENABLED` | CDK switch: `-c moderationEnabled=true`. Review needs a `moderator` session. Local_Mode has no moderator session, so the queue answers 403 there. |
| Verified status screen (`/status`) | `STATUS_ENABLED` | `VITE_STATUS_ENABLED` | Unverifiable metrics show `UNAVAILABLE`. |
| NIGHTLINE CODEBREAKER door game (`/game`) | `GAME_ENABLED` | `VITE_GAME_ENABLED` | Frontend only. |

The deployed stacks currently set `STATUS_ENABLED`, `GAME_ENABLED`, and the matching Amplify `VITE_*` build variables to `false` with no context switch, so turning those on in AWS needs a reviewed CDK change.

### P2: not built

| Feature | Flags | State |
|---|---|---|
| MCP adapter | `MCP_ENABLED` | Not implemented. The flag is parsed but nothing uses it. |
| Curated file library | `FILE_LIBRARY_ENABLED`, `VITE_FILE_LIBRARY_ENABLED` | Not implemented. The `/library` route is a placeholder page; keep the flag off. |

## Architecture

Single-Region serverless app. A React terminal client is hosted on Amplify Hosting, which proxies `/api/*` same-origin to an API Gateway HTTP API. The API routes to Python 3.13 Lambda handler groups that share one DynamoDB table. The Sysop uses Strands Agents with Amazon Bedrock and falls back to a deterministic, extractive answer planner on any live failure, in the same request.

```mermaid
flowchart LR
  browser["Browser<br/>React terminal"] --> amplify["Amplify Hosting<br/>SPA + /api/* proxy"]
  amplify --> api["API Gateway HTTP API<br/>$default stage, 20 rps, burst 40"]
  api --> session["Lambda: session"]
  api --> read["Lambda: community-read"]
  api --> write["Lambda: community-write"]
  api --> sysop["Lambda: sysop"]
  api -. "moderationEnabled only" .-> moderation["Lambda: moderation (P1)"]
  maint["Lambda: maintenance<br/>no public route"]
  session --> ddb[("DynamoDB<br/>nightline-env-main")]
  read --> ddb
  write --> ddb
  sysop --> ddb
  moderation -.-> ddb
  maint --> ddb
  sysop -->|"Strands, only when verified live"| bedrock["Amazon Bedrock"]
  sysop -->|"any live failure"| fallback["Deterministic fallback<br/>same request, real posts"]
```

Key points (details in `.kiro/steering/architecture.md` and `.kiro/specs/nightline/design.md`):

- Handlers parse and authorize through one ordered pipeline (`backend/handlers/pipeline.py`), then call one service. Services depend on repository ports, never on boto3.
- One DynamoDB table with GSIs `BoardRoots` and `ThreadReplies` (plus `ReportsByStatus` only when moderation is enabled). No Scan anywhere; search is a bounded token index, not OpenSearch.
- The Sysop has read-only tools (`list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, `summarize_board`) under a per-request budget of 6 tool calls. Citations are validated against retrieved data. `flag_post` exists only with moderation enabled and can only create a report.
- Local_Mode is a browser-only `ApiClient` that mirrors the backend contracts, limits, and fallback rules, using the shared `sample-data/` files.

## Repository layout

```text
.
├── backend/                 Python 3.13 Lambda code (stdlib first; runtime deps boto3, strands-agents)
│   ├── handlers/            Lambda transport: pipeline.py, composition.py, session, community_read,
│   │                        community_write, sysop, moderation (P1), maintenance
│   ├── services/            Use cases: identity, boards, threads, posts, search, tokenize, rate_limit,
│   │                        status, moderation (P1), maintenance, model_verification
│   ├── repositories/        ports.py, memory.py (in-memory adapter), dynamo/ (DynamoDB adapter)
│   ├── models/              entities.py, validation.py, public.py (allowlisted serializers)
│   ├── agents/              orchestrator, planner, strands_adapter, fallback, prompts, citations
│   ├── tools/               community_tools.py, budget.py, flag_post.py (P1)
│   ├── shared/              errors, config, clock, ids, cursors, logging, metrics, secrets, request_context
│   ├── tests/unit/          pytest + Hypothesis
│   ├── requirements.in      direct pins
│   └── requirements.lock    hash-locked (generated with uv)
├── frontend/                React 19 + Vite + Tailwind terminal client
│   ├── src/app/             App, routes, config.ts (VITE_* parsing), command router
│   ├── src/components/      terminal/, community/, sysop/ (P0); moderation/, status/, game/ (P1, flagged)
│   ├── src/lib/             api/ (HTTP client), commands/, local/ (Local_Mode), state/
│   └── e2e/                 Playwright (p0-local.spec.ts)
├── infrastructure/          AWS CDK (TypeScript): data, backend, frontend stacks; scripts/ preflight,
│                            readback, build-lambda-assets; test/
├── sample-data/             boards.json, discussions.json (shared by backend seed and Local_Mode)
├── docs/                    deployment.md runbook, evidence/ checkpoint records
├── .kiro/                   specs/nightline, steering/, hooks/, agents/
├── README.md
├── LICENSE
└── .gitignore
```

## Prerequisites

Versions come from the repository. The P0 checkpoint ran with the versions in [`docs/evidence/checkpoint-p0.md`](docs/evidence/checkpoint-p0.md) (Node.js v22.23.2, npm 12.2.0, Python 3.13.15, Windows 11 PowerShell).

| Tool | Required version | Source |
|---|---|---|
| Python | 3.13 | `backend/pyproject.toml` (`requires-python = ">=3.13"`), Lambda runtime |
| Node.js | `>=22.22.0` for `frontend/`, `>=22.12.0` for `infrastructure/` | `engines` in each `package.json` |
| npm | Any npm that supports `npm ci` with the committed lockfiles | `package-lock.json` files |
| uv | Only to regenerate `backend/requirements.lock` | `backend/requirements.in` header |
| Playwright Chromium | For E2E only (`@playwright/test` 1.65.2) | `frontend/package.json` |
| AWS CLI v2 | Only for deployment | `docs/deployment.md` section 1 |

Pinned libraries include TypeScript 5.9.3, Vite 8.4.1, Vitest 5.1.2, React 19.3.1, `aws-cdk-lib` 2.278.0, CDK CLI `aws-cdk` 2.1149.0, pytest 9.2.0, Hypothesis 6.170.27, boto3 1.44.18, and `strands-agents` 1.69.0.

## Local development without AWS

No AWS account or credentials are needed for local development, tests, or synth.

### Backend

The backend has no local HTTP server. It runs as Lambda handlers in AWS and as unit tests locally, against `InMemoryRepository` and `FakeSecretProvider`. From `backend/` (Windows PowerShell):

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --require-hashes -r requirements.lock
.\.venv\Scripts\python.exe -m pytest -q
```

After editing `requirements.in`, regenerate the lock with:

```powershell
uv pip compile requirements.in --generate-hashes --universal --python-version 3.13 -o requirements.lock
```

`backend/.env.example` lists every variable the backend reads. Nothing loads it automatically; it is a reference.

### Frontend in Local_Mode

From `frontend/`:

```powershell
npm ci
npm run dev
```

With no `VITE_API_BASE_URL`, the app runs in Local_Mode. Open the URL Vite prints. What works locally:

- Connection screen, guest entry, boards, threads, posting and replies, search, and the Sysop with the deterministic fallback. All data comes from `sample-data/` plus your own posts.
- Local posts persist in this browser profile under the `nightline:local:v1` localStorage key.
- P1 screens when you set their `VITE_*` flag (for example `VITE_GAME_ENABLED=true` in `frontend/.env.local`). Moderation review cannot be completed locally because Local_Mode refuses demo access and has no moderator session.

What needs AWS: real shared persistence in DynamoDB, server sessions and cookies, demo accounts, live Bedrock answers, CloudWatch metrics, and the deployed status data.

`frontend/.env.example` lists the public `VITE_*` variables.

## Tests

All commands run without AWS credentials. Commands from `.kiro/steering/coding-standards.md`; P0 results in [`docs/evidence/checkpoint-p0.md`](docs/evidence/checkpoint-p0.md).

| Package (working dir) | Command | Last recorded result |
|---|---|---|
| `backend/` | `.\.venv\Scripts\python.exe -m pytest -q` | Pass, 491 tests (P0 checkpoint) |
| `frontend/` | `npm run lint` | Pass |
| | `npm run typecheck` | Pass |
| | `npm run test:unit:ci` | Pass, 261 tests in 25 files |
| | `npm run build` | Pass |
| | `npm run test:e2e -- e2e/p0-local.spec.ts` (no `VITE_*` set) | Pass, 1 test (12 steps) |
| `infrastructure/` | `npm run build` | Pass |
| | `npm run test:unit:ci` | Pass, 38 tests in 3 files |
| | `npm run build:lambda` (needs PyPI network access) | Pass |
| | `npx cdk synth --strict -c targetAccount=111111111111 -c targetRegion=us-east-1 -c env=dev -c frontendOrigin=https://example.com` | Pass (placeholder context, synth only) |

These results are from 2026-12-03 and predate later P1 changes; rerun them before relying on them. Set `HYPOTHESIS_PROFILE=dev` for a faster local backend run. Dependency audits (`npm audit --omit=dev`, `pip-audit -r requirements.lock`) have not been run yet.

## Configuration and feature flags

Every feature flag defaults to `false`. With every flag off, P0 works unchanged. Hiding UI is not authorization: a disabled backend route returns 404, and the server checks every P1 call.

| Feature | Priority | Backend env | Frontend env | CDK context |
|---|---|---|---|---|
| Moderation (reports, queue, review, `flag_post`) | P1 | `MODERATION_ENABLED` | `VITE_MODERATION_ENABLED` | `moderationEnabled` |
| Status screen | P1 | `STATUS_ENABLED` | `VITE_STATUS_ENABLED` | none (stack sets `false`) |
| CODEBREAKER game | P1 | `GAME_ENABLED` | `VITE_GAME_ENABLED` | none (stack sets `false`) |
| File library | P2, not built | `FILE_LIBRARY_ENABLED` | `VITE_FILE_LIBRARY_ENABLED` | none |
| MCP adapter | P2, not built | `MCP_ENABLED` | - | none |
| Live AI | P0 option | `LIVE_AI_ENABLED` | - | `liveAiEnabled` |
| Demo access | P0 option | `DEMO_AUTH_ENABLED` + mode switches | - | none (stack sets `false`) |

Other variables:

- Backend core: `NIGHTLINE_ENV`, `FRONTEND_ORIGIN`, `TABLE_NAME`, `SESSION_HASH_PEPPER_PARAMETER`, `CURSOR_SIGNING_KEY_PARAMETER`, `SESSION_TTL_SECONDS` (default 43,200, max 86,400), `BEDROCK_MODEL_ID`, `AI_VERIFICATION_PARAMETER`, `NIGHTLINE_VERSION`, `NIGHTLINE_METRICS_ENABLED` (metrics are on unless set to `false`). See `backend/.env.example` and `backend/shared/config.py`.
- Frontend: `VITE_API_BASE_URL` and `VITE_LOCAL_MODE`. See `frontend/.env.example` and `frontend/src/app/config.ts`. Only public values belong in `VITE_*`.
- CDK: `targetAccount`, `targetRegion`, `env`, `frontendOrigin` (required), plus the optional keys in `docs/deployment.md` section 1. Context wins over the matching environment variable. There is no default account or Region.

## Demo access

Demo accounts are optional and disabled by default. Every demo failure returns the same 403 `DEMO_ACCESS_DENIED` with a fixed message, so responses do not reveal valid handles, roles, or which check failed. Guest sessions always get role `guest` and cannot receive a privileged role; the server ignores any client-sent `role`, `userId`, or `claims`.

Demo access requires all of the following server-side settings:

1. `DEMO_AUTH_ENABLED=true` (master switch).
2. A mode switch: `DEMO_NON_PRIVILEGED_ENABLED=true` for the `member` role, and/or `DEMO_PRIVILEGED_ENABLED=true` for the `moderator` role.
3. `DEMO_HANDLE_ALLOWLIST`: comma-separated handles allowed to use demo access.
4. `DEMO_HANDLE_ROLE_MAP`: a JSON object mapping each allowlisted handle to `member` or `moderator`. Roles come only from this map.
5. For the privileged mode only, `DEMO_CREDENTIAL_PARAMETER`: the name or ARN of an SSM SecureString parameter or Secrets Manager secret holding the demo access credential. The server compares the submitted credential in constant time. The credential value never goes into `VITE_*` variables, example env files, docs, or logs.

If any of this configuration is missing or invalid, demo access stays disabled. Current limits:

- One session per demo handle.
- The backend stack sets `DEMO_AUTH_ENABLED`, `DEMO_NON_PRIVILEGED_ENABLED`, and `DEMO_PRIVILEGED_ENABLED` to `false` and has no context for the allowlist, role map, or credential parameter.
- The frontend demo entry form (masked, non-persisted credential field) is not shown in any build because there is no public demo flag yet.
- Local_Mode always refuses demo access.

So enabling demo access in AWS needs a reviewed CDK and frontend change, plus an operator-created secret. That has not been done.

## Bedrock model configuration

This project does not choose or name a default model. Live AI is used only when all of these hold:

- `LIVE_AI_ENABLED=true`.
- `BEDROCK_MODEL_ID` is set to an exact model or inference-profile identifier that the account owner verified in the target account and Region.
- A stored `live` AI health record (DynamoDB `SYSTEM#AI_HEALTH`) exists for that identifier and Region and is younger than 7 days.

Otherwise the Sysop answers with the deterministic fallback, labeled `mode: fallback`. Do not substitute a similarly named model if the exact identifier is unavailable.

The verification procedure is in [`docs/deployment.md` section 10](docs/deployment.md#10-bedrock-model-verification-live-ai-only): confirm the identifier with `aws bedrock get-foundation-model` or `get-inference-profile`, price it, deploy with `-c liveAiEnabled=true -c bedrockModelId=<exact id>` (profiles also need `bedrockProfileRegions`), then run the verification job. The job (`backend/services/model_verification.py`) is not wired to any Lambda yet, so it runs manually from an operator workstation, with approval, and must be rerun at least weekly. It has never been run.

## Deployment

Nothing has been deployed. The full runbook is [`docs/deployment.md`](docs/deployment.md). Every step that creates, modifies, or deletes AWS resources needs explicit approval from the account owner. In summary, from `infrastructure/`:

1. Set `TARGET_ACCOUNT_ID`, `TARGET_REGION`, `AWS_REGION`, `NIGHTLINE_ENV`, and `FRONTEND_ORIGIN` (confirm the account and Region with the owner; never assume a Region).
2. `npm ci`, then `npm run preflight` to check the caller's account and Region.
3. `npm run build:lambda`, then `npx cdk synth --strict`.
4. `npx cdk diff --all`, then stop and get approval for the diff and the cost estimate.
5. Bootstrap once if needed (approval), then `npx cdk deploy --all --require-approval broadening`.
6. `npm run readback` to verify the deployed state read-only. Report `unverified` items as unverified.
7. Set the real `FRONTEND_ORIGIN` from the Amplify branch URL and redeploy (section 8), publish the frontend (section 9), optionally verify a Bedrock model (section 10), and seed the boards with the maintenance function (section 11).
8. Teardown: `cdk destroy` with a recorded data choice (preserve, export then remove, or delete), per section 14.

Use short-term credentials (SSO or `aws login`), never long-term access keys.

## AWS permissions

Operator permissions per activity are listed in `docs/deployment.md` section 1: bootstrap (usually an administrator, once per account and Region), assume the CDK bootstrap roles for diff/deploy/destroy, read-only Describe/Get/List calls for read-back, `lambda:InvokeFunction` on the maintenance function for seeding, and `bedrock:GetFoundationModel`, `bedrock:GetInferenceProfile`, and `dynamodb:PutItem` for model verification. Scope them to `nightline-<env>-*` resources.

Runtime roles (`infrastructure/lib/backend-stack.ts`):

- One IAM role per Lambda handler group, with exact DynamoDB actions on the table and index ARNs it needs. No `dynamodb:Scan`.
- `secretsmanager:GetSecretValue` only on the two generated secrets (`session-pepper`, `cursor-signing-key`).
- `bedrock:InvokeModel` only on the Sysop role and only for the configured model or profile ARNs. No Bedrock permission without a model ID.
- The `ReportsByStatus` index is granted only to the moderation role, which exists only with `moderationEnabled`.
- The only wildcard is the `:*` log-stream suffix on each function's own log group.
- Known gap: `dynamodb:LeadingKeys` conditions from the design are not applied yet.

## Cost

Planning estimate from design section 16 and `docs/deployment.md` section 13, not a quote or billing observation. The illustrative rates are us-east-1 public prices, not an assumed Region; replace them with the target Region's prices before approval.

| Scenario | Expected monthly range (USD) |
|---|---:|
| Local_Mode | $0 (creates no AWS resources) |
| Fallback-only P0 (no Bedrock) | about $1-$33 |
| Typical live-AI scenario | about $2-$66 |
| High bounded Bedrock scenario | Bedrock alone may add up to about $75 |

The largest variable is Amplify Hosting, then CloudWatch, DynamoDB (on-demand, storage, PITR), and Secrets Manager (two secrets, about $0.80). Live Bedrock cost depends on the verified model's prices. The design has no hourly charges: no NAT gateway, load balancer, provisioned database, or OpenSearch domain. A $25/month AWS Budgets alert is proposed but not created.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Frontend shows a configuration error page | A `VITE_*` value is invalid, or `VITE_LOCAL_MODE=false` is set without `VITE_API_BASE_URL`. Check `frontend/.env.local` against `frontend/.env.example`. |
| App stays in Local_Mode with an API URL set | `VITE_LOCAL_MODE=true` overrides the URL. Leave it empty or set `false`. |
| `/moderation` answers 403 in Local_Mode | Expected. Local_Mode has no moderator session. |
| Sysop always answers in `fallback` | Expected in Local_Mode and when `LIVE_AI_ENABLED=false`. Otherwise the AI health record is missing, stale (older than 7 days), or for another identifier or Region. See `docs/deployment.md` section 10. |
| Backend `pip install` fails with hash errors | Install from `requirements.lock` with `--require-hashes` on Python 3.13, and regenerate the lock with the uv command above after changing `requirements.in`. |
| Backend tests are slow | Set `HYPOTHESIS_PROFILE=dev` for a local run; the default `ci` profile uses 100 examples per property. |
| E2E fails to start a browser | Install Chromium for Playwright with `npx playwright install chromium` in `frontend/`. |
| E2E fails on port 4173 | Another process holds the port. The Playwright config serves the production preview on 4173 with `--strictPort`. |
| `npm run build:lambda` fails | It needs network access to PyPI and Python 3.13 with pip (`NIGHTLINE_PYTHON`, else `backend/.venv`). |
| Synth fails with `NIGHTLINE CDK configuration error` | A required context value is missing or invalid; the message lists each one. |
| Synth cannot find a Lambda asset | Run `npm run build:lambda` first. |

Deployment problems (preflight exit codes, CORS and Origin errors, bootstrap, seeding, teardown) are covered in `docs/deployment.md` section 15.

## How Kiro was used

- **Specs.** `.kiro/specs/nightline/` holds `requirements.md`, `design.md`, and `tasks.md`. Work ran task by task in priority order (P0, then P1, then P2), each task with its files, outcome, validation command, and rollback path.
- **Checkpoints and evidence.** Checkpoint tasks run the full suites without AWS credentials and record actual results, unrun checks, and known limitations in `docs/evidence/` (`checkpoint-backend.md`, `checkpoint-p0.md`).
- **Steering.** `.kiro/steering/` has `product.md` (scope and honesty rules), `architecture.md`, `coding-standards.md`, `ui-design.md`, and `security.md`, applied to every change.
- **Hooks.** `.kiro/hooks/` runs single-run checks on save and guards writes: backend pytest, frontend ESLint (report only), frontend and infrastructure typecheck, an API contract check, an advisory security review of sensitive files, and a guard that blocks agent writes to `.env`/`.env.*` (except `.env.example`), `*.pem`, `*.key`, and `cdk.context.json`. No hook deploys or runs destructive commands.
- **Specialist agent.** `.kiro/agents/nightline-specialist.md` keeps work on the existing services and ports, flags generic-forum features, ungrounded chatbot behavior, and unverified claims, and asks before any `cdk`, `aws`, preflight, or read-back command.

## License

MIT License, copyright (c) 2026 Dineshraj Dhanapathy. See [LICENSE](LICENSE).
