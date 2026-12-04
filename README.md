# NIGHTLINE

NIGHTLINE is a browser resurrection of a dial-up Bulletin Board System (BBS), built for Kiroween 2026 in the Resurrection category. It is a terminal-style community with five fixed boards, chronological threads with flat replies, bounded keyword search, and an AI System Operator (Sysop) that answers only from retrieved NIGHTLINE posts and cites them.

NIGHTLINE is not a generic forum with green text and not a general chatbot. It has no likes, karma, ranking, feeds, avatars, or direct messages, and the Sysop does not answer from outside community data. When nothing matches, it says "No matching NIGHTLINE information was found".

> **Deployment status: deployed to AWS us-east-1 (`dev`) on 2026-12-03.** Live URL: **https://main.d27nhzl56ov4vd.amplifyapp.com**. A real-browser walk of the deployed site passed. **Live AI was observed working on the deployment on 2026-12-03** (`amazon.nova-lite-v1:0`, us-east-1: a `LIVE AI` answer with 5 citations); the deterministic fallback remains the safety net for any live failure. Evidence: [`docs/evidence/deployment-live.md`](docs/evidence/deployment-live.md).

Demo video: [`docs/media/nightline-demo.mp4`](docs/media/nightline-demo.mp4) (2:45, recorded from the live site with the redesigned frontend on 2026-12-04, captions in [`nightline-demo.srt`](docs/media/nightline-demo.srt)). YouTube: https://youtu.be/KbhVosdG-io

## Contents

- [Try it live](#try-it-live)
- [Screenshots](#screenshots)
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
- [Third-party notices](#third-party-notices)
- [License](#license)

## Try it live

No account or credentials are needed.

1. Open https://main.d27nhzl56ov4vd.amplifyapp.com. The connection screen shows `BBS ONLINE` (no `LOCAL MODE` badge, because this is the real backend).
2. Press **Enter BBS** and enter any guest handle: 3-20 characters, letters, digits, `_` or `-`, starting with a letter or digit. Pick one nobody else is using.
3. Open **Tech Talk**, read a thread, start a discussion, and reply. Posts are stored in DynamoDB and are visible to everyone.
4. Open **Sysop** and ask "What is everyone discussing today?". Each answer carries a mode badge (`LIVE AI` or `FALLBACK`) and links to the cited threads.
5. **Status**, **Game** (CODEBREAKER), and **Library** are enabled in this deployment. **Log out** ends the session.

Guest sessions always have the `guest` role. Moderation review and demo accounts are turned off in this deployment.

To repeat the automated walk from `frontend/` (it writes one post and one reply marked `Smoke test <timestamp>`):

```powershell
$env:NIGHTLINE_LIVE_URL = "https://main.d27nhzl56ov4vd.amplifyapp.com"
npx playwright test -c playwright.live.config.ts --reporter=list
```

## Screenshots

Taken from the live deployment on 2026-12-04 by the demo recording (`frontend/scripts/media/`). All ten images, the video, and how to regenerate them are listed in [`docs/media/README.md`](docs/media/README.md).

| Connection screen | Tech Talk thread |
|---|---|
| ![Connection screen showing BBS ONLINE](docs/media/01-connection.png) | ![A TECH_TALK thread with flat replies](docs/media/03-thread.png) |
| **Sysop answer (`LIVE AI`, 5 sources)** | **Terminal commands (`BOARDS`, `SEARCH serverless`)** |
| ![Sysop answer with the LIVE AI badge and citations](docs/media/05-sysop-answer.png) | ![Search results and the command transcript](docs/media/06-terminal-commands.png) |

## Feature status

Evidence lives in `docs/evidence/`: local checkpoints ([`checkpoint-p0.md`](docs/evidence/checkpoint-p0.md), [`checkpoint-p1.md`](docs/evidence/checkpoint-p1.md), [`final-report.md`](docs/evidence/final-report.md)), the [dependency audit](docs/evidence/dependency-audit.md), and the [live deployment check](docs/evidence/deployment-live.md). "Verified live" below means observed on the deployed dev site on 2026-12-03.

### P0 (always on)

Verified locally by every checkpoint, and verified live by the browser walk in `deployment-live.md`:

- Connection screen with `BBS ONLINE` (and a `LOCAL MODE` badge only in Local_Mode).
- Server-side guest sessions (handle only, role always `guest`, `__Host-` cookie); logout ends the session (401 afterwards).
- Five boards: `TECH_TALK`, `CLOUD_LAB`, `AI_FRONTIER`, `RETRO_CORNER`, `COMMUNITY`.
- Threads (one root post plus flat replies); root posts and replies persist in DynamoDB across a full page reload.
- Grounded Sysop with validated citations that open real threads. On 2026-12-03 the deployment returned a `LIVE AI` answer (`amazon.nova-lite-v1:0`, 5 citations, cited thread opened); earlier requests that day fell back to `FALLBACK`, which stays the safety net. See [Bedrock model configuration](#bedrock-model-configuration).
- Terminal commands (`HELP`, `BOARDS`, `READ`, `POST`, `SEARCH`, `SYSOP`, `PROFILE`, `STATUS`, `GAME`, `LOGOUT`, `CLEAR`) with visible controls.
- CDK stacks deployed to us-east-1 `dev`.

Verified locally only: bounded keyword search (not exercised in the live walk), and demo access (off in the deployment).

### P1 (behind flags)

| Feature | Backend flag | Frontend flag | CDK context | State |
|---|---|---|---|---|
| Verified status screen (`/status`) | `STATUS_ENABLED` | `VITE_STATUS_ENABLED` | `statusEnabled` | On in the deployment. Verified live: 5 boards, real thread and message counts, AI `LIVE` (from the stored verification record), backend online, version `UNAVAILABLE`. |
| NIGHTLINE CODEBREAKER door game (`/game`) | `GAME_ENABLED` | `VITE_GAME_ENABLED` | `gameEnabled` | On in the deployment. Verified live (loads with 10 attempts); full game E2E in Local_Mode. |
| Human reports, moderator queue and review, Sysop `flag_post` tool | `MODERATION_ENABLED` | `VITE_MODERATION_ENABLED` | `moderationEnabled` | **Off in the deployment**, because no moderator session can be created there (demo access is off). Report creation is verified locally; the moderator queue and review have component and handler tests only. |

### P2 (optional, behind flags)

| Feature | Flags | State |
|---|---|---|
| Curated file library (`/library`) | `FILE_LIBRARY_ENABLED`, `VITE_FILE_LIBRARY_ENABLED`, CDK `fileLibraryEnabled` | On in the deployment. Verified live: 5 files shown `AVAILABLE` after their size and SHA-256 checks, and since the fix deploy of 2026-12-03 the download headers are served (`Content-Type: text/plain; charset=utf-8`, `Content-Disposition: attachment`, `nosniff`); see `deployment-live.md`. |
| MCP adapter (`backend/mcp/server.py`) | `MCP_ENABLED` | Built and unit-tested (`tests/unit/test_mcp.py`); refuses to start unless `MCP_ENABLED=true`. Local stdio only, not deployed, never connected to a real MCP client. |

### Known gaps on the deployment

- One live AI answer has been observed (after the fix deploy); the live success rate has not been measured, and which change fixed it is not established. The three requests before the fix fell back (`LIVE_AI_TIMEOUT` cold, `LIVE_AI_PROVIDER_ERROR` warm) and the fallback answered with real posts.
- Fixed on 2026-12-03: the Amplify custom headers (CSP, HSTS, `X-Frame-Options`, `Referrer-Policy`, `nosniff`, `Permissions-Policy`, library download headers) were not served until the rules were rewritten in the non-monorepo format; they are now served on `/` and the library file. The API's own `no-store`, `nosniff`, and `X-Request-Id` headers were served throughout.
- Remaining items from `final-report.md` still apply (for example `dynamodb:LeadingKeys` conditions, stale search-entry cleanup, no contract/a11y/performance suites).

## Architecture

Single-Region serverless app. A React terminal client is hosted on Amplify Hosting, which proxies `/api/*` same-origin to an API Gateway HTTP API. The API routes to Python 3.13 Lambda handler groups that share one DynamoDB table. The Sysop uses Strands Agents with Amazon Bedrock and falls back to a deterministic, extractive answer planner on any live failure, in the same request.

A draw.io diagram of the deployed `dev` stacks, with the Kiro dev-time lane, is in [`docs/architecture.drawio`](docs/architecture.drawio) (open it in diagrams.net or the draw.io desktop app).

![NIGHTLINE architecture](docs/architecture.png)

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
│   ├── mcp/                 optional MCP stdio adapter (P2, MCP_ENABLED; not deployed)
│   ├── tests/unit/          pytest + Hypothesis
│   ├── requirements.in      direct pins
│   └── requirements.lock    hash-locked (generated with uv)
├── frontend/                React 19 + Vite + Tailwind terminal client
│   ├── src/app/             App, routes, config.ts (VITE_* parsing), command router
│   ├── src/components/      terminal/, community/, sysop/ (P0); moderation/, status/, game/ (P1),
│   │                        library/ (P2), all flagged
│   ├── src/lib/             api/ (HTTP client), commands/, local/ (Local_Mode), state/
│   └── e2e/                 Playwright: p0/p1/p2-local (Local_Mode), live-smoke (deployed site)
├── infrastructure/          AWS CDK (TypeScript): data, backend, frontend stacks; scripts/ preflight,
│                            readback, build-lambda-assets; test/
├── sample-data/             boards.json, discussions.json (shared by backend seed and Local_Mode), library/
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

All commands run without AWS credentials. Commands from `.kiro/steering/coding-standards.md`; latest results in [`docs/evidence/final-report.md`](docs/evidence/final-report.md).

| Package (working dir) | Command | Last recorded result |
|---|---|---|
| `backend/` | `.\.venv\Scripts\python.exe -m pytest -q` | Pass, 600 tests |
| `frontend/` | `npm run lint` | Pass |
| | `npm run typecheck` | Pass |
| | `npm run test:unit:ci` | Pass, 371 tests in 33 files |
| | `npm run build` | Pass |
| | `npm run test:e2e -- e2e/p0-local.spec.ts` (no `VITE_*` set) | Pass, 1 test (12 steps); p1/p2 walks pass with their flags on |
| | `npx playwright test -c playwright.live.config.ts` with `NIGHTLINE_LIVE_URL` set (deployed site, no web server) | Pass, 1 test (12 steps), 2026-12-03, see `deployment-live.md` |
| `infrastructure/` | `npm run build` | Pass |
| | `npm run test:unit:ci` | Pass, 57 tests in 5 files |
| | `npm run build:lambda` (needs PyPI network access) | Pass |
| | `npx cdk synth --strict -c targetAccount=111111111111 -c targetRegion=us-east-1 -c env=dev -c frontendOrigin=https://example.com` | Pass (placeholder context, synth only) |

These results are from 2026-12-03; rerun them before relying on them. Set `HYPOTHESIS_PROFILE=dev` for a faster local backend run. Dependency audits (`npm audit --omit=dev` in `frontend/` and `infrastructure/`, `pip-audit -r requirements.lock` in `backend/`) ran on 2026-12-03 with no known vulnerabilities ([`docs/evidence/dependency-audit.md`](docs/evidence/dependency-audit.md)).

## Configuration and feature flags

Every feature flag defaults to `false`. With every flag off, P0 works unchanged. Hiding UI is not authorization: a disabled backend route returns 404, and the server checks every P1 call.

| Feature | Priority | Backend env | Frontend env | CDK context |
|---|---|---|---|---|
| Moderation (reports, queue, review, `flag_post`) | P1 | `MODERATION_ENABLED` | `VITE_MODERATION_ENABLED` | `moderationEnabled` |
| Status screen | P1 | `STATUS_ENABLED` | `VITE_STATUS_ENABLED` | `statusEnabled` |
| CODEBREAKER game | P1 | `GAME_ENABLED` | `VITE_GAME_ENABLED` | `gameEnabled` |
| File library | P2 | `FILE_LIBRARY_ENABLED` | `VITE_FILE_LIBRARY_ENABLED` | `fileLibraryEnabled` |
| MCP adapter | P2 (local stdio only) | `MCP_ENABLED` | - | none (not deployed) |
| Live AI | P0 option | `LIVE_AI_ENABLED` | - | `liveAiEnabled` |
| Demo access | P0 option | `DEMO_AUTH_ENABLED` + mode switches | `VITE_DEMO_ENABLED` | `demoAuthEnabled` + `demoNonPrivilegedEnabled` / `demoPrivilegedEnabled`, allowlist, role map, credential parameter |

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
- In CDK, demo access is off unless `-c demoAuthEnabled=true` is given together with a mode switch, `demoHandleAllowlist`, `demoHandleRoleMap`, and (for `moderator`) `demoCredentialParameter`. Only then does the frontend build get `VITE_DEMO_ENABLED=true`, which shows the demo entry form (masked, non-persisted credential field).
- Local_Mode always refuses demo access.

**Demo access is off in the dev deployment**, so no `member` or `moderator` session can be created there. That is also why moderation is off: the queue would be unreachable. Turning it on needs an operator-created secret, a reviewed `cdk diff`, and approval.

## Bedrock model configuration

This project does not choose or name a default model. Live AI is used only when all of these hold:

- `LIVE_AI_ENABLED=true`.
- `BEDROCK_MODEL_ID` is set to an exact model or inference-profile identifier that the account owner verified in the target account and Region.
- A stored `live` AI health record (DynamoDB `SYSTEM#AI_HEALTH`) exists for that identifier and Region and is younger than 7 days.

Otherwise the Sysop answers with the deterministic fallback, labeled `mode: fallback`. Do not substitute a similarly named model if the exact identifier is unavailable.

The verification procedure is in [`docs/deployment.md` section 10](docs/deployment.md#10-bedrock-model-verification-live-ai-only): confirm the identifier with `aws bedrock get-foundation-model` or `get-inference-profile`, price it, deploy with `-c liveAiEnabled=true -c bedrockModelId=<exact id>` (profiles also need `bedrockProfileRegions`), then run the verification job. The job (`backend/services/model_verification.py`) runs through the maintenance function's `verify-model` action, with approval, and must be rerun at least weekly. It checks the model through the Bedrock control plane only; it does not generate text.

**Observed on the dev deployment (2026-12-03):** `verify-model` returned `live` for `amazon.nova-lite-v1:0` at 17:57:05 UTC, so the Sysop attempts live answers. **Live AI was observed working at about 18:25-18:35 UTC**, after a fix deploy (Lambda code update, sysop memory 512 → 1024 MB): the live smoke walk got a `LIVE AI` answer (40 words, 5 citations, availability "Live AI is available.") and the cited thread opened. This is the first observed live Bedrock answer. The three requests before the fix fell back, with real posts and citations: the first (cold Lambda) with `LIVE_AI_TIMEOUT` after the 8.5 s live window, two warm ones with `LIVE_AI_PROVIDER_ERROR` (likely the 400-token output cap; inferred, not confirmed). The deterministic fallback remains the safety net for any live failure. Which change fixed live answers, and how often they succeed, has not been measured. Details: [`docs/evidence/deployment-live.md`](docs/evidence/deployment-live.md).

## Deployment

**Current deployment:** account owner's account, us-east-1, `env=dev`, deployed on 2026-12-03 with `liveAiEnabled=true`, `bedrockModelId=amazon.nova-lite-v1:0`, `statusEnabled=true`, `gameEnabled=true`, `fileLibraryEnabled=true`, moderation and demo off. Stacks `nightline-dev-data`, `nightline-dev-backend`, `nightline-dev-frontend` (outputs in [`docs/evidence/cdk-outputs.json`](docs/evidence/cdk-outputs.json)); seeded with 5 boards and 29 posts; frontend published as a manual Amplify zip (job 2, after job 1's backslash-path zip failed to serve assets). A fix deploy later that day (approved `cdk diff` in [`docs/evidence/cdk-diff-fix1.txt`](docs/evidence/cdk-diff-fix1.txt): Lambda code, sysop memory 512 → 1024 MB, non-monorepo Amplify headers; no IAM changes or replacements) was followed by Amplify job 4 (job 3's `./`-prefixed zip returned 404). See [`docs/evidence/deployment-live.md`](docs/evidence/deployment-live.md).

The full runbook is [`docs/deployment.md`](docs/deployment.md). Every step that creates, modifies, or deletes AWS resources needs explicit approval from the account owner. In summary, from `infrastructure/`:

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
| Sysop always answers in `fallback` | Expected in Local_Mode and when `LIVE_AI_ENABLED=false`. Otherwise the AI health record is missing, stale (older than 7 days), or for another identifier or Region (`docs/deployment.md` section 10). With a fresh record, read the `reasonCategory` of `sysop.request` entries in the `/aws/lambda/nightline-<env>-sysop` log group; on the dev deployment, before the 2026-12-03 fix deploy, it was `LIVE_AI_TIMEOUT` (cold) and `LIVE_AI_PROVIDER_ERROR` (warm). |
| Amplify serves `index.html` but not `/assets/*`, or returns 404 for `/`, after a manual upload | The zip has backslash paths (Windows `Compress-Archive`) or `./`-prefixed entries (`tar ... -C frontend\dist .`). Build it from inside `frontend\dist`: `Push-Location frontend\dist; tar -a -c -f $zip *; Pop-Location`, then check `tar -tf $zip` shows no `./` prefix and no backslashes (`docs/deployment.md` section 9). |
| Security or download headers missing on Amplify | Seen on the first dev manual deployment, when the rules were in the monorepo format; served after they were rewritten in the non-monorepo format. Check with `curl.exe -s -D - -o NUL <url>`. See `docs/evidence/deployment-live.md`. |
| `cdk` fails writing under `%USERPROFILE%\.cdk` | Set `CDK_HOME` to a writable directory (`docs/deployment.md` section 1). |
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
- **Checkpoints and evidence.** Checkpoint tasks ran the full suites without AWS credentials and recorded actual results, unrun checks, and known limitations in `docs/evidence/` (`checkpoint-p0.md`, `checkpoint-p1.md`, `final-report.md`, `dependency-audit.md`). The deployment added `cdk-diff-fix1.txt`, `cdk-outputs.json`, and `deployment-live.md`.
- **Steering.** `.kiro/steering/` has `product.md` (scope and honesty rules), `architecture.md`, `coding-standards.md`, `ui-design.md` (loaded for `frontend/**`), and `security.md`, applied to every change.
- **Hooks.** `.kiro/hooks/` runs single-run checks on save and guards writes: backend pytest, frontend ESLint (report only), frontend and infrastructure typecheck, an API contract check, a guard that blocks agent writes to `.env`/`.env.*` (except `.env.example`), `*.pem`, `*.key`, and `cdk.context.json`, and `security-review.json`. That hook fires after a save to a session, auth, secret, logging, Sysop agent/tool, or IAM/CDK file and asks the agent to review the change against `security.md`; it fired during development on those files. It is advisory and cannot block. `secret-scan-staged.json` (PreToolUse on the `shell` tool category) scans the staged files before an agent `git commit` or `git push`. It blocks AWS access key IDs, private key headers, `aws_secret_access_key` literals other than `testing`, and 12-digit account IDs outside tests, and prints only `file:line` with the value masked. Commits made outside the agent's shell are not checked. No hook deploys or runs destructive commands. Sample-payload runs of each hook script are recorded in [`docs/kiro-usage.md`](docs/kiro-usage.md#hook-execution-evidence).
- **Custom agents.** `.kiro/agents/nightline-specialist.md` implements. It keeps work on the existing services and ports, flags generic-forum features, ungrounded chatbot behavior, and unverified claims, and asks before any `cdk`, `aws`, preflight, or read-back command. `.kiro/agents/nightline-qa-security-reviewer.md` reviews with read and shell tools only. It covers API authorization, DynamoDB access patterns, Sysop citations against the source posts, prompt-injection defenses, and frontend/backend twin drift. It reports findings with evidence and does not edit code unless asked. It cannot deploy, run `aws` write verbs, or read secrets.
- **MCP servers in Kiro.** The user-level AWS MCP Server (`aws-mcp`) was used to confirm that Bedrock `InvokeModel` needs permission on the default project, which backs the `project/default` grant in `infrastructure/lib/backend-stack.ts`. The awslabs AWS Documentation MCP server was started on this Windows machine and listed its 5 tools. Its workspace config `.kiro/settings/mcp.json` still has to be added by the owner, because Kiro does not let the agent write under `.kiro/settings/`. Details and the config are in [`docs/kiro-usage.md`](docs/kiro-usage.md#mcp-evidence).
- **MCP adapter.** `backend/mcp/server.py` exposes the same read-only community services over MCP stdio (P2, `MCP_ENABLED`). It calls the Application_Services rather than duplicating logic, and refuses to start when the flag is off. It is not deployed.
- **Property-based tests.** Backend properties use Hypothesis (tagged `Feature: nightline, Property <n>`, at least 100 cases, `ci` profile in `backend/tests/conftest.py`); frontend properties use fast-check (for example the command parser/formatter round trip).

The full inventory (each feature, whether it is verified, and the evidence) and a short Devpost summary are in [`docs/kiro-usage.md`](docs/kiro-usage.md). Kiro powers, Kiro CLI, Kiro Web, and Crew were not used.

## Third-party notices

NIGHTLINE depends on these main open-source libraries. Versions and licenses come from the installed package metadata (`package.json` `license`, Python `License` / `License-Expression`). Each library's own license file applies; transitive dependencies are not listed.

| Library | Version | License | Used in |
|---|---|---|---|
| React, React DOM | 19.3.1 | MIT | frontend runtime |
| React Router | 8.5.3 | MIT | frontend runtime |
| Vite | 8.4.1 | MIT | frontend build |
| Tailwind CSS | 4.3.5 | MIT | frontend build |
| Vitest | 5.1.2 | MIT | frontend tests |
| fast-check | 4.11.0 | MIT | frontend property tests |
| Playwright (`@playwright/test`) | 1.65.2 | Apache-2.0 | E2E tests |
| aws-cdk-lib | 2.278.0 | Apache-2.0 | infrastructure |
| AWS CDK CLI (`aws-cdk`) | 2.1149.0 | Apache-2.0 | infrastructure tooling |
| boto3 | 1.44.18 | Apache-2.0 | backend runtime |
| strands-agents | 1.69.0 | Apache-2.0 | Sysop live adapter |
| mcp | 2.3.0 | MIT | optional MCP adapter |
| pytest | 9.2.0 | MIT | backend tests |
| Hypothesis | 6.170.27 | MPL-2.0 | backend property tests |
## License

MIT License, copyright (c) 2026 Dineshraj Dhanapathy. See [LICENSE](LICENSE).
