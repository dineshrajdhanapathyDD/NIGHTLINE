---
inclusion: always
---

# NIGHTLINE coding standards

Follow the patterns already in the package you touch. Run the validation commands below and report each as passed, failed, or not run.

## Python (`backend/`)

- Python 3.13. Virtual environment: `backend\.venv` (run `.\.venv\Scripts\python.exe` on Windows). No linter or formatter is configured; match the surrounding style (type hints, `from __future__ import annotations`, frozen dataclasses, `StrEnum`).
- Standard library first. Runtime deps are only `boto3` and `strands-agents` (Sysop asset only), plus a direct `mcp==2.3.0` pin for the optional local MCP adapter (`backend/mcp/server.py`; the same version `strands-agents` pulls in; not in any Lambda asset). Do not add a package unless the stdlib cannot do the job, and say why.
- Import boto3 lazily inside factories (see `handlers/composition.py`). Nothing touches AWS at import time.
- Errors: every client-visible failure is a `shared.errors.SafeError` with a catalog `ErrorCode`. Do not invent codes outside `CATALOG`; add an entry there if needed. Anything else is mapped to a generic 503 by `to_safe_error`. Never put exception text, keys, table names, or stack traces in a message.
- Validation limits live in `models/validation.py` (title 3-120, content 1-5,000, question 1-1,000, keyword 2-100, report reason 10-500, page limits). Reuse them; do not repeat literals.
- Persistence: GetItem, bounded Query, or BatchGet only. **No Scan** (ports have no scan method). Every state change uses a conditional write or a transaction (`attribute_not_exists`, version checks); map condition failures to `ConditionReason`. Count work in `WorkCounters` when adding repository methods.
- Determinism: inject `Clock` (`shared/clock.py`, `FixedClock` in tests) and ID factories (`new_id=` / `random_bytes=`). Do not call `datetime.now()`, `uuid4()`, or `random` in services.
- Logging: `shared.logging.StructuredLogger` only. It drops fields outside `ALLOWED_FIELDS`; do not add bodies, questions, prompts, cookies, or secrets to that set.
- Public output only through `models/public.py` serializers.

### Tests

- pytest + Hypothesis in `backend/tests/unit/`. `tests/conftest.py` loads the `ci` profile by default (100 examples, derandomized, no deadline); set `HYPOTHESIS_PROFILE=dev` for faster local runs.
- Property tests are tagged `Feature: nightline, Property <n>: <title>` and use at least 100 cases.
- Tests run without AWS credentials against `InMemoryRepository` and `FakeSecretProvider`. Do not call AWS or Bedrock in tests; use scripted agents (`sysop_agent_factory`).

### Dependencies

`requirements.in` holds direct pins; `requirements.lock` is hash-locked. After changing `requirements.in`, from `backend/`:

```powershell
uv pip compile requirements.in --generate-hashes --universal --python-version 3.13 -o requirements.lock
```

Then rebuild Lambda assets (`npm run build:lambda` in `infrastructure/`), which installs from the lock with `--require-hashes`.

## TypeScript (`frontend/`, `infrastructure/`)

- TypeScript 5.9, `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals/Parameters`. No `any` without a reason. Node `>=22.22` (frontend) / `>=22.12` (infrastructure).
- Frontend runtime deps are only `react`, `react-dom`, `react-router`. Do not add dependencies (UI kits, state libraries, xterm.js, markdown renderers) without a stated need.
- Render user and community content as React text children only. No `dangerouslySetInnerHTML`, no HTML parsing of posts.
- Public config only through `app/config.ts` (`VITE_*`). Never read secrets or account IDs in the frontend.
- Vitest single run (`vitest run`, `watch: false`). Default environment is `node`; component tests add `// @vitest-environment jsdom` as the first line. Tests sit next to sources as `*.test.ts(x)`; property tests use fast-check (`*.property.test.ts` or inside the unit file).
- Playwright E2E lives in `frontend/e2e/`; its config builds and serves a production preview on port 4173 in Local_Mode.

## CDK (`infrastructure/`)

- No hardcoded account or Region. Both come from context/env via `lib/config.ts`; synth makes no AWS calls.
- Names via `resourceName(env, purpose)` -> `nightline-<env>-<purpose>`. Tags applied at the app (`Project`, `Environment`, `Owner=dines`, `ManagedBy=cdk`).
- Exact IAM actions and resource ARNs per handler role. No `dynamodb:Scan`. The only allowed wildcard is the `:*` log-stream suffix on a function's own log group.
- Default work is synth and assertion tests only. `cdk diff`, `deploy`, `bootstrap`, `destroy`, seed, and verification need explicit approval (see `security.md`).

## Keep the twins in sync

Local_Mode reimplements some backend rules. Change both sides together and update both tests:

| Rule | Backend | Frontend |
|---|---|---|
| Stop words and tokenizer | `services/tokenize.py` (`STOP_WORDS_TEXT`) | `lib/local/search.ts` (`STOP_WORDS`) |
| Fallback intents, templates, caps (180 words, 5 citations), no-match text | `agents/fallback.py` | `lib/local/fallback.ts` |
| Validation limits and error codes | `models/validation.py`, `shared/errors.py` | `lib/local/validation.ts`, `lib/local/errors.ts` |
| Public schemas | `models/public.py` | `lib/api/schemas.ts` |
| Sample data | `sample-data/*.json` (shared, do not fork) | same files |

No test compares the two stop-word lists across languages; compare them by hand. The comment in `lib/local/search.ts` points at `backend/repositories/memory.py`, but the set lives in `backend/services/tokenize.py`. Known deliberate fallback differences are listed in the `agents/fallback.py` docstring.

## Validation commands

All without AWS credentials. Working directory in parentheses.

| Package | Command |
|---|---|
| Backend (`backend/`) | `.\.venv\Scripts\python.exe -m pytest -q` |
| Frontend (`frontend/`) | `npm run lint` |
| | `npm run typecheck` |
| | `npm run test:unit:ci` |
| | `npm run build` |
| | `npm run test:e2e -- e2e/p0-local.spec.ts` (no `VITE_*` set) |
| Infrastructure (`infrastructure/`) | `npm run build` |
| | `npm run test:unit:ci` |
| | `npm run build:lambda` (needs PyPI network access) |
| | `npx cdk synth --strict -c targetAccount=111111111111 -c targetRegion=us-east-1 -c env=dev -c frontendOrigin=https://example.com` (placeholder context, synth only) |
