---
inclusion: always
---

# NIGHTLINE product

NIGHTLINE is a browser resurrection of a dial-up Bulletin Board System for Kiroween 2026 (Resurrection category). It is a terminal-style community with five human-chosen boards, chronological threads, and an AI System Operator (Sysop) that answers only from retrieved NIGHTLINE posts and cites them.

It is **not** a generic forum with green text and **not** a general chatbot. Reject or flag work that adds engagement ranking, likes/karma, feeds, avatars, DMs, open-ended chat, or Sysop answers not grounded in community data.

## Resurrection category

NIGHTLINE brings back how a BBS worked, not only how it looked. The parts that defined a BBS are rebuilt as working features: a small set of boards chosen by people, threads read in posting order, handles instead of profiles, a System Operator who knows what was posted, door games (CODEBREAKER), and a file area (curated library). Each of these is real behavior backed by the API and DynamoDB. The Sysop is the one modern addition: an AI that answers only from the community's own posts and cites them, the way a human sysop pointed callers to the right thread. A change that keeps the green text but drops these mechanics (for example by adding ranking or open-ended chat) turns NIGHTLINE into a retro skin and is out of scope.

Source of truth: `.kiro/specs/nightline/requirements.md`, `design.md`, `tasks.md` (28 of 29 top-level tasks complete; task 23, full automated test suites, is open). Verified state: `docs/evidence/` (local: `checkpoint-p0.md`, `checkpoint-p1.md`, `final-report.md`; deployed: `deployment-live.md`).

## Users

Retro-computing and internet-history fans, developers and tech communities, text-interface users, people who want focused non-algorithmic discussion, and moderators who want help (advisory only).

## Fixed domain

- Boards (stable IDs): `TECH_TALK`, `CLOUD_LAB`, `AI_FRONTIER`, `RETRO_CORNER`, `COMMUNITY`. No board creation.
- Thread = one root post plus flat replies. No reply-to-reply.
- Sessions: guest handle (no password, role always `guest`) or an optional server-configured demo account (disabled by default).
- Terminal commands: `HELP`, `BOARDS`, `READ [BOARD_ID]`, `POST`, `SEARCH [KEYWORD]`, `SYSOP [QUESTION]`, `PROFILE`, `STATUS`, `GAME`, `LOGOUT`, `CLEAR`. Every command also has a visible control.

## Priorities and gates

| Priority | Scope | Gate |
|---|---|---|
| P0 (done, see checkpoint) | Connection screen, guest/demo sessions, boards, threads, posting, replies, bounded search, grounded Sysop with live or deterministic fallback, advisory-only AI moderation text, Local_Mode, CDK synth | Always on |
| P1 (implemented; off in the dev deployment) | Human report/queue/review and Sysop `flag_post` | `MODERATION_ENABLED` / `VITE_MODERATION_ENABLED` |
| P1 (on in the dev deployment) | Verified status screen | `STATUS_ENABLED` / `VITE_STATUS_ENABLED` |
| P1 (on in the dev deployment) | CODEBREAKER door game (frontend only) | `GAME_ENABLED` / `VITE_GAME_ENABLED` |
| P1 (contract, a11y, security, performance suites still open: task 23) | Tests, Kiro steering/hooks/agent, docs | none |
| P2 (optional; library on in the dev deployment, MCP local stdio only) | MCP adapter, curated file library | `MCP_ENABLED`, `FILE_LIBRARY_ENABLED` / `VITE_FILE_LIBRARY_ENABLED` |

Rules:
- All flags default to `false`. With every flag off, P0 must still work unchanged.
- P0 before P1 before P2. A P2 feature that regresses P0 or P1 is disabled or removed, not patched around.
- In P0, AI moderation output is only the label `AI recommendation - human review required` plus rationale. It never changes posts or reports.

## Demo path (P0, under 3 minutes)

1. Open `/`, see `BBS ONLINE` (or `LOCAL MODE`), press **Enter BBS**.
2. Enter as a guest handle.
3. Open TECH_TALK and a thread.
4. Publish a root post (and a reply).
5. Ask the Sysop "What is everyone discussing today?" and open a citation.
6. Brief architecture and Kiro workflow summary.

`frontend/e2e/p0-local.spec.ts` automates this walk against a Local_Mode production build; `frontend/e2e/live-smoke.spec.ts` (`playwright.live.config.ts`, `NIGHTLINE_LIVE_URL`) runs it against the deployed site and writes one marked smoke post and reply. The P1 demo may append flag and moderator review when moderation is enabled; it cannot run on the dev deployment, where moderation and demo access are off.

## Honesty rules

- Never fabricate data. Seeds come only from `sample-data/` (original content). Unverifiable metrics are `null` and listed in `unavailable`, shown as `UNAVAILABLE`, never `0` or "healthy".
- Label modes. Sysop responses carry `mode: live | fallback`. Local_Mode shows `LOCAL MODE` in the header and `LOCAL MODE - SAMPLE DATA` on Sysop answers. A presenter using fallback says so.
- The Sysop says "No matching NIGHTLINE information was found" instead of inventing posts, users, or threads.
- Do not claim results you did not observe. Report each check as passed, failed, or not run, with the command. Deployed state, per `docs/evidence/deployment-live.md`: `dev` in us-east-1 since 2026-12-03 (live AI, status, game, and file library on; moderation and demo access off). One live Sysop answer (`mode: live`, `amazon.nova-lite-v1:0`) has been observed; earlier requests fell back. The live success rate, the cause of the fix, and every performance target are unmeasured. Do not claim more than that file records.
- Performance numbers are targets, not release gates. Record actual results or mark them unrun.
- No feature-shaped placeholders: no inert buttons, "coming soon" items, or mock-only posting in P0.
