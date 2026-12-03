# How Kiro was used on NIGHTLINE

This file lists every Kiro feature used in this repository, where it lives, and what evidence exists for it. Status values: **verified** (observed by a command or inspection recorded here or in `docs/evidence/`), **reported** (stated by the owner, no recorded log), **not verified**, **not created**.

Checks in this file ran on 2026-12-03 on Windows (PowerShell 5.1, Node.js v22.23.2, git 2.55.0, uv/uvx 0.7.21). No AWS command was run for this file.

## Inventory

| Feature | Existing or added | Path | Evidence | Status |
|---|---|---|---|---|
| Spec (requirements-first) | Existing | `.kiro/specs/nightline/` (`requirements.md`, `design.md`, `tasks.md`, `tasks.meta.json`, `.config.kiro`) | `tasks.md` has 29 top-level tasks; 28 are checked, task 23 (full automated test suites) is open. Checkpoint tasks 19, 26, 29 produced `docs/evidence/checkpoint-p0.md`, `checkpoint-p1.md`, `final-report.md` (the task 9 backend checkpoint is superseded by `checkpoint-p0.md`) | Verified (inspection) |
| Steering: product, architecture, coding standards, security (always included) | Existing; factual corrections added in this change | `.kiro/steering/product.md`, `architecture.md`, `coding-standards.md`, `security.md` | See [Steering corrections](#steering-corrections) | Verified (inspection against code and `deployment-live.md`) |
| Steering: UI design (`fileMatch` `frontend/**`) | Existing; one correction | `.kiro/steering/ui-design.md` | Component folders `game/`, `moderation/`, `status/`, `library/` exist under `frontend/src/components/` | Verified (inspection) |
| Hook: backend pytest on save | Existing | `.kiro/hooks/backend-pytest.json`, `scripts/backend-pytest.mjs` | Script run once: 624 passed, exit 0 | Verified (script run directly) |
| Hook: frontend ESLint on save | Existing | `.kiro/hooks/frontend-lint.json` | Hook command run once on `frontend/src/app/config.ts`: exit 0 | Verified (command run directly) |
| Hook: frontend and infrastructure typecheck on save | Existing | `.kiro/hooks/typecheck.json` | JSON valid; commands not run in this change | Not verified here |
| Hook: API contract check on save | Existing | `.kiro/hooks/api-contract.json` | Backend half run once (`backend-pytest.mjs` with 3 test files): 50 passed, exit 0. Frontend half not run | Partly verified |
| Hook: security review (agent prompt on save of auth, session, secret, logging, Sysop, IAM/CDK files) | Existing | `.kiro/hooks/security-review.json` | README states it fired during development on those files; no log of those runs is stored in the repo | Reported |
| Hook: guard protected writes (PreToolUse, matcher `write`) | Existing | `.kiro/hooks/guard-protected-writes.json`, `scripts/guard-protected-writes.mjs` | Script run with sample payloads, see [Hook execution evidence](#hook-execution-evidence) | Verified (script run directly) |
| Hook: secret scan before agent `git commit`/`git push` (PreToolUse, matcher `shell`) | **Added** | `.kiro/hooks/secret-scan-staged.json`, `scripts/secret-scan-staged.mjs` | Script run with sample payloads in a temp git repo and in this repo | Verified (script run directly); firing inside the Kiro IDE not observed |
| Custom agent: implementer | Existing; one factual correction | `.kiro/agents/nightline-specialist.md` | Front matter parses as YAML; all 5 `file://` resources exist | Verified (parse) |
| Custom agent: QA and security reviewer | **Added** | `.kiro/agents/nightline-qa-security-reviewer.md` | Front matter parses as YAML (`tools: read, shell`; 5 permission rules); all 4 `file://` resources exist | Verified (parse); not yet used for a review |
| MCP: AWS Documentation MCP server (workspace config) | **Not created** | `.kiro/settings/mcp.json` | The agent's file write to `.kiro/settings/` was denied by Kiro's own permission policy (`kiro-scope`). The server itself was started and listed its tools, see [MCP evidence](#mcp-evidence) | Server verified; config file must be added by the owner |
| MCP: AWS MCP Server (`aws-mcp`, user-level) | Existing (user-level, not in the repo) | User Kiro settings | Used earlier in the project to confirm that Bedrock `InvokeModel` needs permission on the default project, see [MCP evidence](#mcp-evidence) | Reported (no transcript stored) |
| Property-based tests | Existing | `backend/tests/unit/` (Hypothesis, `@given` in 10 places), `frontend/src/**` (fast-check imported by 5 test files) | Full backend run above includes them | Verified (backend run); frontend not run here |
| Kiro IDE | Existing | Whole workflow | Specs, steering, hooks, and agents are IDE 1.x formats | Verified (formats) |

Not used: Kiro powers, Kiro CLI, Kiro Web, and Crew.

## Steering corrections

Only factual corrections were made; no steering file was added.

| File | Correction | Source |
|---|---|---|
| `product.md` | Added a "Resurrection category" paragraph. P1/P2 rows now show implemented state and dev deployment state (moderation off; status, game, library on; MCP local only; task 23 open). The honesty rule no longer says nothing is deployed: it records the us-east-1 `dev` deployment and the single observed live answer (`amazon.nova-lite-v1:0`), and keeps the success rate and performance unmeasured. Verified-state pointer now lists `deployment-live.md`. Live smoke spec added to the demo path. | `docs/evidence/deployment-live.md`, `tasks.md`, `README.md` |
| `architecture.md` | "Nothing is deployed" replaced with the dev deployment. `ReportsByStatus` is added by `data-stack.ts` when `moderationEnabled` (it was described as absent). `model_verification.py` runs through the maintenance `verify-model` action (it was described as not wired). Moderation Lambda and the Bedrock `project/default` grant noted. Layout lists `handlers/moderation.py`, `services/moderation.py`, `tools/flag_post.py`, `shared/metrics.py`, `backend/mcp/`, all E2E specs. Amplify headers need the non-monorepo format for a manual zip. | `infrastructure/lib/data-stack.ts:77`, `backend/handlers/maintenance.py:25`, `infrastructure/lib/backend-stack.ts:370`, `deployment-live.md` |
| `security.md` | `PATCH` is already added only with `moderationEnabled` (was "will need"). `flag_post` lives in `tools/flag_post.py` outside `TOOL_SPECS` by design (was "not yet in"). Note that the dev deployment is live and the account ID never goes into the repo. Hook enforcement listed. | `backend-stack.ts` `corsMethods`, `backend/tools/flag_post.py` |
| `coding-standards.md` | Direct `mcp==2.3.0` pin for the P2 adapter added to the dependency rule. | `backend/requirements.in` |
| `ui-design.md` | P1/P2 component folders exist (was "later"). | `frontend/src/components/` |
| `agents/nightline-specialist.md` | "Nothing is deployed" replaced with the dev deployment and one observed live answer. | `deployment-live.md` |

Already correct and left unchanged: the dependency audit line in `security.md` (2026-12-03, no known vulnerabilities, `docs/evidence/dependency-audit.md`) and the removed `/terminal` stub in `ui-design.md`.

## Secret scan hook

Kiro hooks cannot attach to `git commit` itself, so the hook runs on the agent's shell tool. The matcher is `shell`, the built-in category that the [Kiro hook trigger docs](https://kiro.dev/docs/hooks/types/) list for Pre Tool Use ("all built-in shell command-related tools"). The [built-in tools page](https://kiro.dev/docs/tools/) maps `shell` to `execute_bash`, or `execute_pwsh` on Windows. The script reads `tool_input.command` and does nothing unless the command contains `git commit` or `git push`. It then runs `git diff --cached --name-only --diff-filter=ACMR`, `git ls-files -s`, and one `git cat-file --batch`. It scans the staged (index) content of each file, skipping binaries and files over 1 MiB, for:

- AWS access key IDs (`AKIA` or `ASIA` followed by 16 characters);
- private key headers;
- `aws_secret_access_key` set to a quoted literal or an unquoted key-like token, other than `testing` or a placeholder (`<...>`, `${...}`, `{{...}}`);
- 12-digit numbers (account IDs) in non-test files, except the placeholders `111111111111` (any repeated digit) and `123456789012`.

On a finding it exits 2 and prints `file:line: <rule> (value masked)`. It never prints the matched value. If git is missing or the directory is not a repository, it prints a note and exits 0.

Limits: commits made outside the agent's shell tool (terminal, IDE source control) are not checked. For `git push`, it scans the index, not the commits being pushed.

## Hook execution evidence

All runs pipe a sample PreToolUse JSON payload into the script, the way Kiro does. The test harness and the temp repository were under `%TEMP%\nightline-hook-test\`, outside the workspace, and were deleted afterwards. Fake values are assembled at runtime, so no key-shaped literal is stored in any file.

`secret-scan-staged.mjs`:

| Case | Exit | Output |
|---|---|---|
| `git commit -m "add config"` in a temp repo with `config.py` staged (fake `AKIA` key on line 2, fake ARN account ID on line 3) plus `tests/test_ok.py` (same account ID, `aws_secret_access_key='testing'`) | **2** | `config.py:2: AWS access key ID (value masked)`, `config.py:3: 12-digit AWS account ID (value masked)`. Neither the fake key nor the account ID appears in the output (checked by substring). The test file was not reported. |
| `git -C . push origin main` in the same repo | 2 | same findings |
| `npm run lint` | 0 | none |
| `git status --short` | 0 | none |
| `git commit -m x` in a non-repository folder | 0 | `secret-scan-staged: git unavailable or not a repository (error: unknown option 'cached'); staged-file scan skipped.` |
| `git commit -m x` with git removed from `PATH` | 0 | `... (spawnSync git ENOENT); staged-file scan skipped.` |
| Payload that is not JSON | 0 | `secret-scan-staged: hook payload was not JSON; staged-file scan skipped.` |
| Only clean files staged in the temp repo | 0 | none |
| `git commit -m "x"` in this repository, current staged state (nothing staged) | 0 | none; 150 ms including PowerShell overhead |

Rule unit checks (`scanText` imported directly): 9 of 9 cases passed. They covered a private key header, an INI secret, the `testing` literal (allowed), a short literal in a test file (flagged), `os.environ[...]` (allowed), the placeholder account IDs (allowed), a 13-digit timestamp (allowed), an account ID in a `*.test.ts` file (allowed), and an `ASIA` key ID (flagged).

False-positive survey over all 272 tracked files (about 200 ms): 1 finding, `backend/tests/unit/test_status_maintenance.py:435`, where a boto3 test client passes the one-character dummy literal `x` as its secret access key. The hook would block a commit that stages that file. Changing the literal to `"testing"` (the convention in the other tests) clears it. That file is outside this change's scope and was not edited.

`guard-protected-writes.mjs` (existing):

| Payload `tool_input.path` | Exit | Output |
|---|---|---|
| `backend/.env` (`fs_write`) | 2 | `Blocked write to .env: environment files (.env, .env.*) may hold secrets; ...` |
| `backend/.env.example` | 0 | none |
| `infrastructure/cdk.context.json` (`str_replace`) | 2 | `Blocked write to cdk.context.json: ...` |
| `frontend/src/app/App.tsx` | 0 | none |

`backend-pytest.mjs` (existing): with no arguments, `624 passed in 7.39s`, exit 0. With the API-contract arguments (`tests/unit/test_handlers.py tests/unit/test_moderation_handler.py tests/unit/test_community_services.py`), `50 passed in 1.28s`, exit 0.

Frontend lint hook command (`npm --prefix frontend exec --no eslint frontend/src/app/config.ts`): exit 0, no findings.

JSON and front matter: all 8 JSON files under `.kiro/` parse (7 hook files, all `version: v1` with valid triggers and action fields, every `PostFileSave` matcher compiles as a regex; `tasks.meta.json`). Both agent files have YAML front matter that parses with PyYAML 6.0.4.

`.kiro/` secret scan: the scanner above was run over all 22 files under `.kiro/` (including untracked new files). 0 findings. A text search of `.kiro/` for password, secret, and token assignments and for the owner's account ID also found nothing.

Not observed: any of these hooks firing inside a Kiro IDE session during this change. The scripts were run directly with the payload shape the Kiro docs describe.

## MCP evidence

### AWS Documentation MCP server (awslabs)

Source: the [server's install page](https://awslabs.github.io/mcp/servers/aws-documentation-mcp-server). For Kiro it gives a `uvx awslabs.aws-documentation-mcp-server@latest` configuration and a separate Windows configuration. No credentials or secrets are involved.

| Check | Result |
|---|---|
| `uvx` on PATH | Yes: `C:\Users\dines\.local\bin\uvx.exe`, uvx 0.7.21 |
| Kiro-tab config (`command: uvx`, `args: ["awslabs.aws-documentation-mcp-server@latest"]`, env `FASTMCP_LOG_LEVEL=ERROR`, `AWS_DOCUMENTATION_PARTITION=aws`, `MCP_USER_AGENT`) | **Failed on this Windows machine.** uv installed 47 packages, then `error: Failed to spawn: awslabs.aws-documentation-mcp-server - Caused by: program not found`. This is the Windows launcher-name problem that the page's Windows variant addresses. Not tested on macOS or Linux. |
| Windows config from the same page (`command: uv`, `args: ["tool", "run", "--from", "awslabs.aws-documentation-mcp-server@latest", "awslabs.aws-documentation-mcp-server.exe"]`, `type: stdio`, `timeout: 60`, same two env values) | **Started.** A one-off Node probe (in `%TEMP%`, not kept in the repo) sent `initialize` (protocol `2025-06-18`), `notifications/initialized`, and `tools/list` over stdio. `initialize` returned ok after 21.5 s (first run includes the package install) with `serverInfo.name = awslabs.aws-documentation-mcp-server`. `tools/list` returned 5 tools: `read_documentation`, `read_sections`, `search_table`, `search_documentation`, `recommend`. |
| `.kiro/settings/mcp.json` written | **No.** Kiro's permission policy denies agent file writes under `.kiro/settings/`. The owner needs to add the file. |

Content to put in `.kiro/settings/mcp.json` on Windows (the configuration that was verified above, copied from the install page):

```json
{
  "mcpServers": {
    "awslabs.aws-documentation-mcp-server": {
      "disabled": false,
      "timeout": 60,
      "type": "stdio",
      "command": "uv",
      "args": [
        "tool",
        "run",
        "--from",
        "awslabs.aws-documentation-mcp-server@latest",
        "awslabs.aws-documentation-mcp-server.exe"
      ],
      "env": {
        "FASTMCP_LOG_LEVEL": "ERROR",
        "AWS_DOCUMENTATION_PARTITION": "aws"
      }
    }
  }
}
```

On macOS or Linux, use the page's `uvx` configuration instead (not tested here).

### AWS MCP Server (`aws-mcp`, user-level)

The user-level AWS MCP Server (`aws-mcp`) is connected in the owner's Kiro and was used during the project to check the Bedrock `InvokeModel` permission model. The [InvokeModel API reference](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModel.html) says the call needs `bedrock:InvokeModel` permission on both the inference target and the project, which means the account's default project when no project is named. That confirmed the `project/default` resource in the Sysop role's invoke statement (`infrastructure/lib/backend-stack.ts:369-376`, `bedrockStatements`), which an earlier task had added but could not confirm. The AWS documentation statement was fetched again for this file. The original `aws-mcp` session is reported by the owner; no transcript is stored in the repo.

## Devpost summary

NIGHTLINE was built in the Kiro IDE with spec-driven development. One requirements-first spec (`.kiro/specs/nightline/`) defines the requirements, the design, and 29 tasks in priority order (P0, P1, P2). Four checkpoint tasks ran every test suite and recorded passed, failed, and unrun checks in `docs/evidence/`. Five steering files keep each change on scope: product and honesty rules, architecture, coding standards, UI design, and security. Hooks run pytest, ESLint, and typechecks on save, plus an API contract check. They block agent writes to secret files and scan staged files for credentials before an agent commit. A security-review agent hook fired during development whenever session, auth, Sysop, or IAM code was saved. Two custom agents split the work: `nightline-specialist` implements, and `nightline-qa-security-reviewer` reviews authorization, DynamoDB access, citations, and prompt injection without editing code. The AWS MCP Server, checked against the AWS documentation, confirmed that the Sysop needs Bedrock invoke permission on the default project. Property-based tests use Hypothesis (backend) and fast-check (frontend).
