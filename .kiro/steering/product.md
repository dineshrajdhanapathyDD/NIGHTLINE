---
inclusion: always
---

# NIGHTLINE product

NIGHTLINE is a browser resurrection of a dial-up Bulletin Board System for Kiroween 2026 (Resurrection category). It is a terminal-style community with five human-chosen boards, chronological threads, and an AI System Operator (Sysop) that answers only from retrieved NIGHTLINE posts and cites them.

It is **not** a generic forum with green text and **not** a general chatbot. Reject or flag work that adds engagement ranking, likes/karma, feeds, avatars, DMs, open-ended chat, or Sysop answers not grounded in community data.

Source of truth: `.kiro/specs/nightline/requirements.md`, `design.md`, `tasks.md`. Verified state: `docs/evidence/checkpoint-p0.md`.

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
| P1 (in progress) | Human report/queue/review and Sysop `flag_post` | `MODERATION_ENABLED` / `VITE_MODERATION_ENABLED` |
| P1 | Verified status screen | `STATUS_ENABLED` / `VITE_STATUS_ENABLED` |
| P1 | CODEBREAKER door game (frontend only) | `GAME_ENABLED` / `VITE_GAME_ENABLED` |
| P1 | Tests, Kiro steering/hooks/agent, docs | none |
| P2 (optional) | MCP adapter, curated file library | `MCP_ENABLED`, `FILE_LIBRARY_ENABLED` / `VITE_FILE_LIBRARY_ENABLED` |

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

`frontend/e2e/p0-local.spec.ts` automates this walk against a Local_Mode production build. The P1 demo may append flag and moderator review when moderation is enabled.

## Honesty rules

- Never fabricate data. Seeds come only from `sample-data/` (original content). Unverifiable metrics are `null` and listed in `unavailable`, shown as `UNAVAILABLE`, never `0` or "healthy".
- Label modes. Sysop responses carry `mode: live | fallback`. Local_Mode shows `LOCAL MODE` in the header and `LOCAL MODE - SAMPLE DATA` on Sysop answers. A presenter using fallback says so.
- The Sysop says "No matching NIGHTLINE information was found" instead of inventing posts, users, or threads.
- Do not claim results you did not observe. Report each check as passed, failed, or not run, with the command. Nothing has been deployed to AWS and no live Bedrock call has been made; do not state otherwise until there is evidence in `docs/evidence/`.
- Performance numbers are targets, not release gates. Record actual results or mark them unrun.
- No feature-shaped placeholders: no inert buttons, "coming soon" items, or mock-only posting in P0.
