# AWS re:Invent 2026 integration proposal for NIGHTLINE

Status: proposal only. Nothing in this document has been implemented, deployed, or tested against AWS. It changes no code, no `.kiro/` file, and no AWS resource.

Research date: 2026-12-03 (official AWS pages, unless a source is marked secondary). Kiroween submission deadline: **December 4, 2026, 2:00 pm PT**.

## Baseline: what NIGHTLINE runs today

Sources: `.kiro/steering/architecture.md`, `.kiro/steering/security.md`, `docs/architecture.md`, `docs/evidence/deployment-live.md`.

- Deployed to **us-east-1, dev** (stacks `nightline-dev-data`, `nightline-dev-backend`, `nightline-dev-frontend`). Amplify Hosting (manual zip) proxies `/api/*` to an API Gateway HTTP API.
- The Sysop runs **Strands Agents inside the `nightline-dev-sysop` Lambda**, not on Bedrock AgentCore. The live model is `amazon.nova-lite-v1:0`. `verify-model` reported `live`, and **one** live answer was observed (`deployment-live.md`, second check). The live success rate has not been measured.
- Live planner: `backend/agents/strands_adapter.py` (`LivePlanner`, lines 404-531). Live window 8.5 s (`LIVE_DEADLINE_SECONDS`, line 72), 7 turns (line 81), output cap 800 tokens (`DEFAULT_MAX_OUTPUT_TOKENS`, line 79; the steering file still says 400, the code says 800), one Bedrock model per deployment (`bedrock_model_factory`, lines 176-187).
- Safety controls already in place:
  - Labeled prompt channels (`system`, `tools`, `untrusted_user_question`, `untrusted_community_data`) and a fixed rule set: `backend/agents/prompts.py` lines 33-56.
  - Tool allowlist: five read-only tools in `TOOL_SPECS` (`backend/tools/community_tools.py` lines 189-228), restricted again to `P0_TOOL_NAMES` in the live planner (`strands_adapter.py` lines 87-88).
  - One `ToolBudget` per request (`backend/tools/budget.py`, `BudgetLimits` lines 59-66, deadline line 37).
  - Citation validation against this request's retrieved data (`backend/agents/citations.py` `validate_citations` line 189; `strands_adapter.py` `resolve_citations` line 366).
  - Deterministic fallback in the same request and budget (`backend/agents/orchestrator.py` `answer`, lines 169-213; `backend/agents/fallback.py`).
  - No write tools in P0. `flag_post` (`backend/tools/flag_post.py`) is added only with `MODERATION_ENABLED` and is authorized by an intent parsed from the user question, never by the model (`orchestrator.py` lines 176-185).
- IAM: one role per handler group with exact actions and ARNs (`infrastructure/lib/backend-stack.ts` lines 193-243). Bedrock `InvokeModel` and `InvokeModelWithResponseStream` only on the Sysop role, on the model ARNs and the account's `project/default` ARN (`bedrockStatements`, lines 360-389, `defaultProject` at line 370). `dynamodb:LeadingKeys` conditions are **not** applied (file header, lines 15-16).
- AI health is one DynamoDB record, `SYSTEM#AI_HEALTH` / `STATE`, bound to one model and Region by `model_fingerprint` (`strands_adapter.py` line 533). `ModelVerificationJob` writes it (`backend/services/model_verification.py` line 191). This matters for any multi-model routing.

## Summary

| Service | Purpose | Status | Fits NIGHTLINE today | Recommendation | Effort | Main risk |
|---|---|---|---|---|---|---|
| Amazon Bedrock Guardrails `ApplyGuardrail` (GA, not a 2026 launch) | Content, prompt-attack, and contextual grounding checks callable on any text | GA | **Partial.** Callable from the existing Lambda and Strands code with no runtime change. Needs a guardrail resource, a new IAM action, and code to pass retrieved post text as the grounding source. | Prototype after submission (priority 1) | 2-3 days | Added latency inside the 8.5 s live window; per-text-unit charge not yet priced |
| AWS Greenlight | Automated-reasoning policy drafting and deterministic enforcement on every agent tool call | Preview | **No.** Enforces at Bedrock AgentCore Gateway or Strands Box; the Sysop calls tools in-process inside Lambda. | Defer | Large (needs AgentCore migration) | Preview dependency; requires replatforming the Sysop |
| AWS IAM for agents | Per-agent SPIFFE identity on top of IAM roles, short-lived credentials | Preview | **No.** Listed integrations are EKS, AgentCore Runtime, and AgentCore Gateway. Lambda is not listed. | Defer; keep per-function roles and add `dynamodb:LeadingKeys` now (after submission) | LeadingKeys: 1-2 days | LeadingKeys conditions can break valid calls if a key prefix is missed |
| Amazon Bedrock Gateway and smart routing | Central model access, spend limits, fallback models, request logs; per-request model choice | Gated preview | **Partial.** Could front the Sysop's Bedrock calls, but access is by request, and whether Strands `BedrockModel` can target the gateway is unverified. | Defer; do deterministic in-app routing first (priority 3) | In-app routing: 2-3 days. Gateway: unknown | Gated access; request logs could hold prompt text NIGHTLINE must not log |
| Amazon Ergo | Open-weight model for software engineering and agentic workflows on Bedrock | Available on Bedrock (cross-Region inference only) | **Partial.** Usable through the existing inference-profile support in `infrastructure/lib/config.ts`, but not checked in the account. | Verify in the account, compare cost, then decide | 1 day to verify and price | Unverified availability and pricing; Sysop is Q&A, not coding |
| AWS Context | Context graph over DynamoDB, S3, and other sources, exposed to agents through MCP tools | GA (us-east-1, us-west-2, eu-west-1) | **No.** Would bypass `CommunityTools`, `ToolBudget`, and citation validation, and the main table also holds session hashes, idempotency, and rate items. Guests are not IAM or IdP users. | Defer | Medium | Data exposure and a second retrieval path that skips the services layer |
| New AWS Amplify | Hosting plus PostgreSQL, auth, and autogenerated Data API under one plan | GA | **Partial.** Hosting keeps working; the database, auth, and Data API duplicate DynamoDB, the custom session model, and the request pipeline. | No change; review plan billing after submission | 0.5 day review | Billing change for the existing app is unverified |
| Amazon Athena powered by DuckDB | Faster, cheaper Athena engine with Arrow and ADBC access | Preview | **No.** NIGHTLINE has no S3 data set to query. | Defer | n/a | Preview; no current use case |

## Service details

### Amazon Bedrock Guardrails (`ApplyGuardrail`), GA alternative

- **Purpose.** The `ApplyGuardrail` API evaluates text against a configured guardrail without invoking a model. It can check user input or model output, and it supports contextual grounding checks on output when the request marks content as the grounding source, the query, and the content to guard ([AWS docs](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-use-independent-api.html)). Guardrails is GA and was not a re:Invent 2026 launch.
- **NIGHTLINE use case.** Add one check on the user question before the live agent runs, and one on the final live answer, with the retrieved post text as the grounding source. This sits on top of the existing channels (`prompts.py`), allowlist (`community_tools.py`), budget (`budget.py`), and citation validation (`citations.py`). Citation validation proves the cited IDs were retrieved. A grounding check adds a separate signal that the answer text is supported by what was retrieved.
- **Integration fit.** Good. It is a plain `bedrock-runtime` call, so it runs in the current Lambda through a lazily imported boto3 client (the pattern in `backend/handlers/composition.py`). No AgentCore and no Strands change are needed.
- **Prerequisites.** A guardrail and a published version (CDK `CfnGuardrail` and `CfnGuardrailVersion` in `backend-stack.ts`), `bedrock:ApplyGuardrail` on that exact guardrail ARN for the Sysop role only, and a capture of retrieved post text during the live run. `GroundingEntry` (`citations.py` lines 67-73) holds IDs, title, and handle only, not content.
- **Availability and Regions.** GA. Confirm Guardrails and contextual grounding in us-east-1 on the AWS Regional services page before use (not checked during this research).
- **Cost.** Charged per text unit evaluated. The rates were **not checked**. Check the Bedrock pricing page before approval. Each live request could evaluate up to 24,000 characters of retrieved content (the `ToolBudget` content limit) plus the question and answer.
- **Status.** GA.
- **Effort.** About 2-3 days including tests and CDK assertions.
- **Risks.** Latency inside the 8.5 s live window (the first live check already timed out once on a cold start). False positives push answers to fallback. Grounding only shows the answer matches the sources; it cannot show that community posts are true. Guardrail findings must not be logged as text.
- **Recommendation.** Prototype after submission as the priority 1 path.

### AWS Greenlight

- **Purpose.** An automated-reasoning service, in preview, that drafts rules from documents and agent traces, verifies them, and enforces approved rules outside the agent with deterministic checks on each tool call. Agents start from a safe default with only approved tools and network access. It is offered as a Kiro power and as Claude Code and Codex plugins, and policies deploy to Amazon Bedrock AgentCore Gateway and Strands Box ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/12/aws-greenlight-preview/)).
- **NIGHTLINE use case.** The rules already written in `.kiro/steering/security.md` (read-only tools, `flag_post` only with an explicit user request and reason, 6-call limit) are the kind of policy Greenlight could formalize and enforce at the tool boundary.
- **Integration fit.** Poor today. Enforcement happens at AgentCore Gateway or Strands Box. The Sysop's tools run in-process in Lambda through `CommunityTools.call` (`community_tools.py` line 240) and `_LiveRun` (`strands_adapter.py`). There is no gateway hop to enforce at. What "Strands Box" is and whether it could run inside Lambda was not researched.
- **Prerequisites.** Preview access; moving the Sysop tools behind AgentCore Gateway (or Strands Box); a new IAM and network design for that hop.
- **Availability and Regions.** Preview in us-east-1, us-east-2, us-west-2, eu-central-1, eu-west-1, eu-north-1, ap-southeast-2 ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/12/aws-greenlight-preview/)). us-east-1 is included.
- **Cost.** Not published in the sources seen.
- **Status.** Preview.
- **Effort.** Large. It depends on an AgentCore migration, which is a separate project.
- **Risks.** Preview terms and changes; replatforming risk to a working Sysop; duplicate enforcement layers that disagree.
- **Recommendation.** Defer. Revisit only if the Sysop moves to AgentCore Gateway or Strands Box and preview access is granted. Using the Kiro power offline to draft rules from `security.md` for review is possible without any runtime change, but enforcing nothing gives no security benefit, so it is low priority.

### AWS IAM for agents

- **Purpose.** In preview, gives each agent or workload its own SPIFFE-compliant verifiable identity on top of existing IAM roles. The role still decides what the agent can do; the identity records which agent did it. Identities can be referenced in IAM policies and audited in CloudTrail, with short-lived JWT or X.509 credentials. The launch includes IAM Credential Broker (preview) and Enterprise-Managed Authorization for AWS Sign-In. It works with Amazon EKS, Bedrock AgentCore Runtime, and AgentCore Gateway in all commercial Regions ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/12/aws-iam-agent-workload-identity/)).
- **NIGHTLINE use case.** Separate audit identity for the Sysop agent versus the other handler groups.
- **Integration fit.** Not applicable today. Lambda is not among the listed integrations. NIGHTLINE already has one role per handler group (`backend-stack.ts` lines 193-243), so the Sysop's calls are already attributable to `nightline-<env>-sysop-role` in CloudTrail.
- **Prerequisites.** AgentCore Runtime or Gateway; preview access.
- **Availability and Regions.** All commercial Regions for the listed integrations (source above).
- **Cost.** Not published in the sources seen.
- **Status.** Preview.
- **Effort.** Large (AgentCore migration). The near-term alternative, `dynamodb:LeadingKeys`, is 1-2 days.
- **Risks.** Preview; no Lambda support stated.
- **Recommendation.** Defer. Keep per-function roles and add the missing `dynamodb:LeadingKeys` conditions (priority 2).

### Amazon Bedrock Gateway and smart routing

- **Purpose.** Gated preview, enrollment by request. The gateway lets an organization connect an identity provider (Okta, Entra ID) or IAM, point applications at the gateway, set model access per user or group, set daily, weekly, or monthly dollar limits, configure fallback models, and write per-request logs to S3 with caller, model, and cost, with CloudWatch, OpenTelemetry, and CloudTrail integration. Smart routing sends each request to a best-fit model based on complexity, cache, and cost goals, and a shadow mode previews its choices and savings. AWS states 40-50% lower inference cost compared with always using the most capable model in a family; this is an AWS claim, not a NIGHTLINE measurement ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-bedrock-gateway-smart-routing-gated-preview/)).
- **NIGHTLINE use case.** A hard monthly dollar cap on Sysop inference, a fallback model before the deterministic fallback, and cheaper routing for simple questions.
- **Integration fit.** Partial and unverified. NIGHTLINE guests are not IdP or IAM users, so per-user limits would apply only at the Sysop role level. It is not known whether Strands `BedrockModel` (`strands_adapter.py` lines 176-187) can target a gateway endpoint. Per-request S3 logs would need checking against the NIGHTLINE rule that questions, prompts, and model output are never logged.
- **Prerequisites.** Gated preview enrollment; an encrypted, public-access-blocked S3 bucket for logs; IAM changes for the Sysop role.
- **Availability and Regions.** Not stated in the announcement.
- **Cost.** Not published in the sources seen. The S3 log bucket and CloudWatch add their own charges.
- **Status.** Gated preview.
- **Effort.** Unknown until access and endpoint compatibility are known.
- **Risks.** Access may not be granted; log content; a gateway-level model fallback would conflict with the one-record AI health check unless every routed model is verified.
- **Recommendation.** Defer. Do deterministic in-app routing first (priority 3). Apply for the preview after submission if cost control becomes a real need.

### Amazon Ergo, Bedrock model alternative

- **Purpose.** An open-weight model for software engineering and agentic workflows, available on Amazon Bedrock only through US and Global cross-Region inference. The US profile routes among us-east-1, us-west-2, us-west-1, and us-east-2. AWS provides IP indemnity for its outputs on Bedrock ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/11/amazon-ergo-open-weight-foundation-model-amazon-bedrock/)).
- **NIGHTLINE use case.** The project originally asked to use Ergo; the spec removed it because it could not be verified at the time. A candidate live model for multi-step tool use. The Sysop's job is grounded Q&A with at most 180 words and 5 citations, so a coding-focused model is not an obvious best fit; this needs measurement.
- **Integration fit.** Good on paper. `infrastructure/lib/config.ts` `parseBedrock` (lines 323-377) already accepts `us.`-prefixed inference profiles with `bedrockProfileRegions`, and `bedrockStatements` grants the profile ARN plus each Region's foundation-model ARN. The US profile fits this pattern (`-c bedrockProfileRegions=us-east-1,us-east-2,us-west-1,us-west-2`). The Global profile may need different IAM resources than the regional foundation-model ARNs this code builds; that is unverified, so prefer the US profile.
- **Prerequisites.** Confirm the exact profile ID with `aws bedrock get-inference-profile` in account <account-id> (read-only, needs approval and fresh credentials); model access; `verify-model` returning `live`; a priced cost comparison against Nova Lite (`docs/deployment.md` section 10 steps 1-2).
- **Availability and Regions.** Cross-Region inference only (source above). **Not checked in account <account-id>**; credentials expired during research.
- **Cost.** Secondary sources (dev.to, kingy.ai) report $1 per million input tokens and $3 per million output tokens on the Global profile. **Not verified** against the AWS pricing page; US profile pricing not found.
- **Status.** Available on Bedrock per the announcement; account availability unverified.
- **Effort.** About 1 day to verify, price, and run a measured comparison in dev, with approval.
- **Risks.** Cross-Region routing moves inference outside us-east-1 (within the US); unverified pricing; possible higher latency inside the 8.5 s window.
- **Recommendation.** Verify in the account and compare cost and live success rate before any change. Do not switch the deployed model before the deadline.

### AWS Context

- **Purpose.** GA in us-east-1, us-west-2, and eu-west-1. Connects to data where it lives, including DynamoDB, S3, Glue, Aurora, and Redshift, builds a context graph of terms, calculations, and rules, and exposes it to agents through MCP tools (works with Strands, AgentCore, and Kiro). Curation includes human review and evaluation tests. Agents see only what their users may see, and answers show sources. Creating and storing context graphs has no additional charge for eligible first-party AWS data sources; ontologies and feedback learning are in preview ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/12/aws-context-is-now-generally-available/)).
- **NIGHTLINE use case.** In theory, richer Sysop retrieval over posts.
- **Integration fit.** Poor. NIGHTLINE's retrieval is deliberately bounded: no Scan, at most 6 tool calls, 100 posts, 24,000 characters, and citation checks against what the tools returned. An MCP context source would be a second retrieval path outside `CommunityTools` and `ToolBudget`. The table `nightline-<env>-main` also holds `SESSION#` (credential hashes), `IDEM#`, and `RATE#` items, which must never reach a model. User-scoped visibility depends on IAM or IdP identities; NIGHTLINE guests have neither.
- **Prerequisites.** A curated, post-only data source (for example an export), a permissions model for anonymous guests, and an MCP client in the Sysop.
- **Availability and Regions.** us-east-1 is included (source above).
- **Cost.** Graph creation and storage have no additional charge for eligible sources. Query and usage charges of the underlying services are **not confirmed**.
- **Status.** GA (ontologies and feedback learning in preview).
- **Effort.** Medium, plus a security review.
- **Risks.** Exposure of non-public items; bypass of the services layer and budgets; answers grounded in something other than validated tool results.
- **Recommendation.** Defer. Revisit only for a separate, post-only data set with its own review.

### New AWS Amplify

- **Purpose.** GA. Combines hosting, PostgreSQL, auth, and an autogenerated Data API in one service and one monthly plan. Existing Amplify apps keep running with no code changes. Available in 9 Regions including us-east-1 and ap-south-1, with a free Basic plan (25 apps, 2 backends) ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/11/reintroducing-aws-amplify-for-web-apps/)).
- **NIGHTLINE use case.** Hosting only, which NIGHTLINE already uses (`infrastructure/lib/frontend-stack.ts`).
- **Integration fit.** Hosting: no change needed. Database, auth, and Data API: not wanted. NIGHTLINE stores data in DynamoDB, uses its own `__Host-` session cookie model (`backend/services/identity.py`), and sends every request through the fixed pipeline (`backend/handlers/pipeline.py`). An autogenerated Data API would bypass that pipeline.
- **Prerequisites.** None for the current hosting.
- **Availability and Regions.** us-east-1 included (source above).
- **Cost.** Free Basic plan per AWS. A secondary source reports a flat $20 per month paid plan ([privatedevops.com](https://privatedevops.com/news/aws-reinvent-2026-new-amplify)); **unverified**. Whether the existing app's billing changes is **unverified**.
- **Status.** GA.
- **Effort.** About half a day to review plan and billing impact.
- **Risks.** Unplanned billing change; confusion between the old Hosting resources in CDK and the new plan model.
- **Recommendation.** No change. Review billing after submission.

### Amazon Athena powered by DuckDB

- **Purpose.** Preview. AWS states up to 2x faster and up to 50% lower cost on large data sets than Athena engine v3 (AWS claim). Adds an Arrow streaming API, an ADBC driver, a DuckDB extension for moving from local to Athena, and Iceberg v3. A workgroup is switched to the DuckDB engine ([AWS what's new](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-athena-now-powered-by-duckdb/)).
- **NIGHTLINE use case.** None today. A possible later use is offline analysis of exported, content-free logs (for example Bedrock Gateway request logs) if those ever exist.
- **Integration fit.** None. NIGHTLINE keeps data in DynamoDB and logs in CloudWatch.
- **Prerequisites.** An S3 data set.
- **Availability and Regions.** Preview in us-east-1, us-east-2, us-west-2, eu-west-1, ap-northeast-1 (source above).
- **Cost.** No preview pricing found in the source.
- **Status.** Preview.
- **Effort.** n/a.
- **Risks.** Adds a data lake the project does not need.
- **Recommendation.** Defer.

## Proposal

The three priorities below are ordered by value to the Sysop and by how little they disturb the working deployment. Every one of them is a post-submission task, needs a reviewed change, `cdk diff`, explicit approval, and `npm run readback` per `docs/deployment.md`.

### Priority 1: Sysop safety and policy enforcement

Near-term GA path: Bedrock Guardrails `ApplyGuardrail` on the user question and on the final live answer, with contextual grounding against the posts retrieved in the same request. It is layered on the existing controls; none of them is removed. Greenlight comes later, only if the Sysop moves to AgentCore Gateway or Strands Box and preview access is granted.

```mermaid
flowchart TD
  Q["POST /sysop/chat<br/>pipeline, session, rate sysop"] --> O["SysopOrchestrator.answer<br/>validate, one ToolBudget"]
  O --> LS{"live configured and<br/>AI health fresh?"}
  LS -->|no| FB["FallbackPlanner<br/>(unchanged, extractive)"]
  LS -->|yes| GI["ApplyGuardrail source=INPUT<br/>on the question"]
  GI -->|blocked or error or timeout| FB
  GI -->|pass| LP["LivePlanner: Strands + Bedrock<br/>labeled channels, P0 tools, ToolBudget"]
  LP -->|LiveUnavailable| FB
  LP --> CV["parse_model_output, resolve_citations,<br/>enforce_answer_limits (existing)"]
  CV -->|invalid| FB
  CV --> GO["ApplyGuardrail source=OUTPUT<br/>grounding_source = retrieved post text<br/>query = question, guard_content = answer"]
  GO -->|blocked or below threshold or error| FB
  GO -->|pass| LIVE["200 mode live"]
  FB --> FBR["200 mode fallback, availability degraded + reason"]
```

Design decisions for the owner to confirm:

- A blocked question still gets the deterministic fallback, which only extracts retrieved posts and cannot follow instructions. The alternative is the no-match answer.
- Guardrail errors and timeouts fail closed for live mode only: the request falls back, and the service stays available.
- The guardrail does not run on fallback answers, so fallback behaviour and its Local_Mode twin stay unchanged.

Affected files:

| File | Change |
|---|---|
| `backend/agents/guardrail.py` (new) | `GuardrailChecker` protocol plus a boto3 `bedrock-runtime` adapter, imported lazily; returns only pass/block and a safe category |
| `backend/agents/strands_adapter.py` | Input check before `build_prompt` in `LivePlanner.plan` (line 438 onward); output check after `enforce_answer_limits` (around line 475); two new `LiveUnavailableReason` values (for example `LIVE_AI_GUARDRAIL_INPUT`, `LIVE_AI_GUARDRAIL_OUTPUT`); share the remaining live window with the guardrail calls |
| `backend/agents/strands_adapter.py` `_LiveRun` | Keep the text of retrieved excerpts for the grounding source, bounded by the `ToolBudget` content limit; `GroundingEntry` in `citations.py` has no content field |
| `backend/handlers/sysop.py` (lines 43-49), `backend/handlers/composition.py` | Inject the checker into `LivePlanner` only when a guardrail ID and version are configured |
| `backend/shared/config.py` | `GUARDRAIL_ID`, `GUARDRAIL_VERSION` (identifiers, not secrets); default unset means no guardrail and no behaviour change |
| `infrastructure/lib/backend-stack.ts`, `infrastructure/lib/config.ts` | Optional `CfnGuardrail` and `CfnGuardrailVersion` named `nightline-<env>-sysop-guardrail`; `bedrock:ApplyGuardrail` on that exact ARN in the Sysop role only |
| `frontend/src/components/sysop/SysopResponse.tsx` | Text for the new availability reasons (the map is at lines 26-30) |
| `docs/api.md` (line 376), `docs/operations.md` (reason table near line 203) | Document the new reasons |

Implementation tasks:

1. Price `ApplyGuardrail` text units for the expected volume and record the monthly range before approval.
2. Add the checker protocol, the fake used in tests, and the boto3 adapter.
3. Wire the input and output checks into `LivePlanner.plan`, with the guardrail calls counted against the live window.
4. Capture retrieved post text in `_LiveRun` for the grounding source; never log it.
5. Add the CDK resources and the single IAM statement behind a context flag that defaults off.
6. Add the frontend reason text and docs.
7. With approval: `cdk diff`, deploy to dev, readback, then measure the live success rate and latency before and after over a fixed question set, and record the results in `docs/evidence/`.

Testing requirements:

- Backend unit tests with a scripted checker (no AWS): input block, output block, checker exception, and checker timeout each give `mode: fallback` with the right reason, in the same `ToolBudget`, with valid citations.
- A blocked input makes no live model call (assert the scripted agent factory was never invoked).
- Logs contain only `reasonCategory` and latency, never the question, answer, grounding text, or guardrail findings (extend the log assertions in `test_strands_adapter.py`).
- Extend the direct and stored injection cases in `test_prompts_citations.py`, `test_orchestrator.py`, and `test_tools.py`. The guardrail is an extra layer; the existing tests must pass unchanged with the guardrail off.
- CDK assertions in `infrastructure/test/backend.test.ts`: `bedrock:ApplyGuardrail` appears only on the Sysop role and only on the guardrail ARN; with the flag off, the template is unchanged.
- Frontend: `SysopPanel.test.tsx` covers the new reason strings. Local_Mode and `e2e/p0-local.spec.ts` are unaffected.

### Priority 2: agent identity and least privilege

Keep the per-function roles that are already deployed. Add the missing `dynamodb:LeadingKeys` conditions (design 3.2). IAM for agents comes later, only if the Sysop moves to AgentCore Runtime.

```mermaid
flowchart LR
  subgraph Today["Deployed today"]
    R1["sysop-role<br/>GetItem, Query, BatchGetItem, UpdateItem<br/>on table ARN; Query on 2 GSIs"]
  end
  subgraph Next["Proposed"]
    R2["sysop-role, item actions<br/>Condition ForAllValues:StringLike<br/>dynamodb:LeadingKeys = allowed PK prefixes"]
    R3["sysop-role, UpdateItem<br/>LeadingKeys = RATE# only"]
    R4["sysop-role, GSI Query<br/>(LeadingKeys behaviour on indexes<br/>to be verified)"]
  end
  subgraph Later["Only with AgentCore Runtime"]
    R5["IAM for agents identity<br/>on top of the role"]
  end
  R1 --> R2
  R1 --> R3
  R1 --> R4
  R2 -.-> R5
```

Affected files:

| File | Change |
|---|---|
| `infrastructure/lib/backend-stack.ts` (`ddb` helper near line 127, policies at lines 193-243, header note lines 15-16) | Split statements by action and add `dynamodb:LeadingKeys` conditions per role |
| `backend/repositories/dynamo/table.py` and the other `repositories/dynamo/*.py` adapters | Source of truth for the key prefixes each role touches; no change expected |
| `infrastructure/test/backend.test.ts`, `infrastructure/test/moderation.test.ts` | Assertions for each condition |
| `docs/architecture.md` (Known gaps), `.kiro/steering/security.md` | Remove the known gap after verification (the steering edit belongs to whoever owns `.kiro/`) |

Implementation tasks:

1. For each role, list the partition-key prefixes from the adapter code paths it can reach. For example, the Sysop role writes only `RATE#` with `UpdateItem` and reads `SESSION#`, `USER#`, `BOARD#`, `POST#`, `TERM#`, and `SYSTEM#AI_HEALTH`. Confirm each list against the code; these examples are not verified.
2. Confirm against AWS documentation how `dynamodb:LeadingKeys` applies to `BatchGetItem`, to `ConditionCheckItem` inside `TransactWriteItems`, and to `Query` on a GSI (where the leading key is the index partition key).
3. Get the owner's approval for the `StringLike` prefix patterns. They are condition values, not resource wildcards, but `security.md` asks for approval of any wildcard.
4. Add the conditions, run `cdk synth --strict` and the assertion tests, then with approval `cdk diff`, deploy to dev, readback, and rerun the live smoke walk (`frontend/e2e/live-smoke.spec.ts`) to prove no valid call is denied.

Testing requirements:

- CDK assertions: every DynamoDB statement on the base table carries a `LeadingKeys` condition; no role gains an action; still no `dynamodb:Scan`; the only resource wildcard remains the log-stream `:*`.
- Live smoke walk passes on dev after deploy (guest entry, read, post, reply, Sysop, status, logout), plus a `verify-model` run for the maintenance role. Moderation and demo paths stay unverified until they are enabled.
- CloudTrail or Lambda logs checked for `AccessDenied` after the walk; any denial means a missed prefix.

### Priority 3: cost-aware model routing

Near-term: deterministic in-app routing by Sysop intent between models that are each verified with `verify-model`, with the fallback unchanged. For example, Nova Micro for board guidance and Nova Lite as the default. Bedrock Gateway smart routing comes later, if gated preview access is granted. Ergo is considered only after it is verified in the account and priced against Nova Lite.

```mermaid
flowchart TD
  Q["Validated question + context"] --> C["classify_question (fallback.py)<br/>same fixed intent rules"]
  C -->|board_guidance| M1["route: small model<br/>(for example Nova Micro)"]
  C -->|other intents| M2["route: default model<br/>amazon.nova-lite-v1:0"]
  C -->|moderation| M2
  M1 --> H{"AI health fresh and live<br/>for THIS model and Region?"}
  M2 --> H
  H -->|no| FB["FallbackPlanner (unchanged)"]
  H -->|yes| LP["LivePlanner with the routed model ID"]
  LP -->|LiveUnavailable| FB
  LP --> OK["200 mode live"]
```

Affected files:

| File | Change |
|---|---|
| `backend/agents/strands_adapter.py` | `LivePlanner` takes a routing table (intent to model ID) instead of one `bedrock_model_id`; `live_ai_ready` and `use_live_planner` (lines 541-560) check health for the routed model |
| `backend/agents/fallback.py` | Reuse `classify_question` (line 159) as the single intent source; no change to its rules |
| `backend/repositories/ports.py`, `memory.py`, `dynamo/` status adapter | AI health per model (for example `SYSTEM#AI_HEALTH` / `MODEL#<fingerprint>`) instead of one `STATE` item |
| `backend/services/model_verification.py` | Verify each configured model and write one health record per model |
| `backend/services/status.py` | Report AI status only when every routed model is verified, or list them separately |
| `backend/shared/config.py`, `infrastructure/lib/config.ts`, `infrastructure/lib/backend-stack.ts` (`bedrockStatements`, lines 360-389) | Accept a small, fixed set of model IDs; grant `InvokeModel` on each exact ARN plus `project/default`; grant the verification reads per model |
| `docs/deployment.md` section 10 and section 13 | Verification and pricing per model |

Implementation tasks:

1. Price each candidate model on the Bedrock pricing page for us-east-1 and record the expected monthly range for the current traffic (design 16.4 formula).
2. Confirm each model with `aws bedrock get-foundation-model` (read-only, with approval) and run `verify-model` for each after deploy.
3. Implement per-model health and the routing table; keep the fallback path identical.
4. Measure live success rate, latency, and token use per route on a fixed question set in dev, and record it in `docs/evidence/`. Keep a route only if its success rate is not worse than Nova Lite's.
5. Ergo: verify the US profile in the account, price it, and include it in the same measurement only if the numbers justify it.
6. Gateway smart routing: request preview access; if granted, compare its shadow-mode recommendations with the in-app routes before adopting anything.

Testing requirements:

- Unit tests: every intent maps to exactly one configured model; an unverified routed model gives fallback with `LIVE_AI_NOT_VERIFIED`; health for model A never enables model B (fingerprint binding).
- Property test (`Feature: nightline, Property <n>: routing is deterministic`, at least 100 cases): the same question and context always select the same model.
- Existing orchestrator, fallback, and citation tests pass unchanged; the Local_Mode fallback twin is not affected.
- CDK assertions: `InvokeModel` only on the listed model ARNs and `project/default`, only on the Sysop role; no Region or model wildcard.
- Status screen tests: AI status is never `LIVE` unless every routed model has fresh `live` health.

## Deadline plan

None of these changes should be implemented before the Kiroween deadline (December 4, 2026, 2:00 pm PT). The live MVP works: the P0 walk passed on the deployment and a live answer was observed. Every option here adds billable resources, a preview dependency, or regression risk to a Sysop whose live success rate is not yet measured. For the submission, describe these as planned work and keep the current behaviour.

After submission, in priority order:

1. Measure the current live success rate and latency for Nova Lite on a fixed question set (no code change; needs approval for the dev traffic). Every later decision depends on this baseline.
2. Add `dynamodb:LeadingKeys` conditions (priority 2). It has no new billable resource and closes a documented gap.
3. Prototype Bedrock Guardrails `ApplyGuardrail` with contextual grounding in dev (priority 1), after pricing it.
4. Deterministic in-app model routing with per-model verification (priority 3), after pricing each model.
5. Verify Ergo in account <account-id> and include it in the routing comparison if it is available and priced.
6. Apply for Bedrock Gateway and smart routing preview access if a hard spend cap becomes necessary.
7. Revisit Greenlight and IAM for agents only if the Sysop moves to AgentCore. Revisit AWS Context only for a separate post-only data set. No action on new Amplify beyond a billing review, and none on Athena DuckDB.

## Not verified

- Bedrock Gateway and smart routing: pricing, Regions, whether Strands `BedrockModel` can target the gateway, and whether request logs contain prompt or answer text.
- The 40-50% inference cost reduction for smart routing and the 2x speed and 50% cost figures for Athena DuckDB are AWS claims, not measured for NIGHTLINE.
- Greenlight pricing, and what Strands Box is and whether it runs in Lambda.
- IAM for agents pricing and any Lambda support.
- AWS Context query or usage charges of the underlying services, and how it would treat non-public DynamoDB items.
- New Amplify: the $20 per month paid plan (secondary source only) and whether the existing NIGHTLINE app's billing changes.
- Amazon Ergo: availability in account <account-id>, the exact profile ID, US profile pricing, the $1 / $3 per million tokens Global pricing (secondary sources only), and the IAM resources a Global profile requires.
- Bedrock Guardrails: per-text-unit pricing, us-east-1 availability of contextual grounding, size limits on the grounding source, and added latency.
- `dynamodb:LeadingKeys` behaviour for GSI `Query`, `BatchGetItem`, and `ConditionCheckItem` in transactions, and the per-role key-prefix lists given as examples above.
- Nova Micro availability, pricing, and live quality for board guidance.
- The NIGHTLINE live Sysop success rate and latency distribution (one live answer observed).

Verified during this research, for reference: Bedrock `InvokeModel` requires `bedrock:InvokeModel` on both the inference target and the project, including the account's default project when no project identifier is passed, and denying `InvokeModel` or `InvokeModelWithResponseStream` also denies Converse ([AWS API reference](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModel.html)). This confirms the `project/default` resource granted in `backend-stack.ts` line 370.

Content was rephrased for compliance with licensing restrictions.
