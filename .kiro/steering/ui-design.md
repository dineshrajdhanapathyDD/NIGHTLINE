---
inclusion: fileMatch
fileMatchPattern: "frontend/**"
---

# NIGHTLINE UI design

A custom semantic React terminal (no xterm.js, no canvas). It should feel like a 1990s BBS, but readability and accessibility come before effects.

## Tokens (`src/styles/palette.ts` and `src/styles/tokens.css`)

`palette.ts` is the source of truth; `tokens.css` repeats the values as Tailwind v4 `@theme` variables (there is no `tailwind.config.ts`). `src/app/tokens.test.ts` fails if the two drift.

| Token | Hex | Use |
|---|---|---|
| `bg` | `#0a0f0a` | Page background (near-black) |
| `surface` | `#111a12` | Inputs, panels |
| `primary` | `#33ff66` | Phosphor green headings, links, accents |
| `secondary` | `#ffb000` | Amber accents, current nav item, warnings |
| `text` | `#c8f7d0` | Body text (soft green) |
| `textBright` | `#e8f0e8` | Off-white emphasis, input text |
| `textMuted` | `#8fb89a` | Loading lines, metadata |
| `border` | `#3a8a4f` | Control and panel borders |
| `error` | `#ff6b6b` | Muted red errors |
| `info` | `#5fd7e6` | Cyan informational notices |
| `focus` | `#ffb000` | 3px `:focus-visible` outline |

Use Tailwind classes from these tokens (`text-primary`, `border-border`, `bg-surface`). Do not add raw hex colours in components.

Contrast (WCAG 2.2 AA, enforced by `tokens.test.ts`): every text token is at least 4.5:1 on `bg` and `surface`; `border` and `focus` are at least 3:1. A new token or colour pairing needs a matching test entry.

Font stack: `"JetBrains Mono", "IBM Plex Mono", "Fira Code", ui-monospace, monospace` (no web font is bundled).

## Components

| Area | Location | Components |
|---|---|---|
| Shell | `components/terminal/` | `TerminalLayout` (skip link, header, nav, window, transcript, prompt), `TerminalHeader`, `TerminalNav`, `TerminalWindow`, `TerminalPrompt`, `CommandHistory`, `ConnectionScreen`, `useCommandRunner`, `useReducedMotion`, `terminal.css` |
| Community | `components/community/` | `BoardList`, `BoardCard`, `BoardDetail`, `MessageThread`, `MessageComposer` (root and reply), `SearchView`, `SafeErrorNotice`, `Timestamp`, `useLatestLoad` |
| Sysop | `components/sysop/` | `SysopPanel`, `SysopResponse` |
| P1/P2 | `components/game/`, later `moderation/`, `status/`, `library/` | Gated by flags |

Shared button and link classes are `BUTTON_CLASS` and `LINK_CLASS` in `SafeErrorNotice.tsx`. Reuse them.

## Accessibility rules

- Every control has a visible label or accessible name; field errors are tied to their inputs (`aria-describedby`/`aria-invalid`).
- Async results: the transcript is `role="log" aria-live="polite"`; loading, empty, and confirmation lines use `role="status"`; errors use `role="alert"` (`SafeErrorNotice`). Do not move focus unexpectedly; the composer moves focus to its success confirmation on purpose.
- Visible focus via the 3px amber `:focus-visible` outline. Logical tab order. Skip link "Skip to main content" targets `#main`.
- Touch targets at least 44x44 CSS px: `min-h-11 min-w-11` on buttons, inputs, and nav links (asserted in `Terminal.test.tsx`).
- Layout works from 320 to 1440 px and at 200% zoom with no page-level horizontal scroll. Long tokens use `break-words`/`break-all`.
- Timestamps render as `YYYY-MM-DD HH:mm:ss UTC` through `Timestamp`, with the full value available to assistive tech.
- Motion: `prefers-reduced-motion` disables animation globally (`tokens.css`) and `useReducedMotion` sets `data-motion="reduce"`. CRT effects are pointer-events-none overlays controlled by the header **CRT effects** toggle (`aria-pressed`, persisted). Flicker is one 4 s cycle, far below three flashes per second. Effects never change layout or focus.
- Community content renders as text only. No `dangerouslySetInnerHTML`.

## State patterns

Each data view follows the same sequence (see `BoardDetail`, `MessageThread`, `SearchView`):
- Loading: `aria-busy` on the section and a `role="status"` line such as "Loading board...".
- Error: `SafeErrorNotice` with the safe message, request ID, and a specific retry label ("Retry loading board").
- Empty: an accurate message plus a working next action (for example "No discussions have been posted on this board yet." with a compose link). Never fake activity.
- Success: data from the same verified response. Unverified metrics show `UNAVAILABLE`. Bounded search shows its partial/truncated notice and never shows a total count.
- Pagination: "Load more" buttons with their own loading and retry states.
- Session-dependent screens show "Checking session..." while the session restores.
- Local_Mode: header badge `LOCAL MODE`; Sysop answers show `LOCAL MODE - SAMPLE DATA` and the `FALLBACK` mode badge.

## Navigation and flags

- Every terminal command has a visible equivalent in `TerminalNav` or on the page, and vice versa.
- P1/P2 routes (`/status`, `/game`, `/moderation`, `/library`) are registered in `app/routes.tsx` only when their `VITE_*` flag is true, and nav items come from `navigationItems` (moderation also needs a `moderator` session). Disabled commands are reported as unavailable, not shown as working.
- No inert buttons, placeholder menu items, or "coming soon" screens. Gap: `routes.tsx` still uses a minimal `RoutePage` stub for `/terminal` and for the flagged P1/P2 routes. The flags default to off, so the stubs are hidden in P0 builds, but a feature task must replace its stub before turning its flag on.
