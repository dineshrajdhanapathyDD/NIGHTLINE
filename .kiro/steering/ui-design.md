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
| `bg` | `#050907` | Page background (near-black, green cast) |
| `surface` | `#0a120d` | Inputs, panels |
| `primary` | `#39ff78` | Phosphor green headings, links, current nav item, accents |
| `secondary` | `#83c99a` | Soft green secondary accents (same value as `text`) |
| `text` | `#83c99a` | Body text |
| `textBright` | `#e6f2ea` | Off-white emphasis, input text |
| `textMuted` | `#789782` | Loading lines, metadata |
| `warning` | `#ffbf47` | Amber accents, handles, roles, warnings, UNAVAILABLE |
| `border` | `#3a8f57` | Control and meaningful panel borders |
| `error` | `#ff6b6b` | Muted red errors |
| `info` | `#5fd7e6` | Cyan informational notices |
| `focus` | `#ffbf47` | 3px `:focus-visible` outline |

Decorative tokens (`decorative` in `palette.ts`, translucent, no contrast requirement): `border-subtle`, `glow`, `glow-soft`, `glow-warning`, `grid`. Use them only for non-essential panel edges, glows, and the CRT grid. A control's boundary must always use `border` (or another ≥3:1 token), never a decorative token; `tokens.test.ts` checks that decorative values are translucent and that `BUTTON_CLASS`/`FIELD_CLASS` use `border-border`.

Use Tailwind classes from these tokens (`text-primary`, `border-border`, `bg-surface`, `text-warning`). Do not add raw hex colours in components. Amber used to be `secondary`; it is now `warning`.

Contrast (WCAG 2.2 AA, enforced by `tokens.test.ts`): every text token is at least 4.5:1 on `bg` and `surface`; `border` and `focus` are at least 3:1. A new token or colour pairing needs a matching test entry.

Font stack: `"JetBrains Mono", "IBM Plex Mono", "Fira Code", ui-monospace, monospace` (no web font is bundled).

## Components

| Area | Location | Components |
|---|---|---|
| Shell | `components/terminal/` | `TerminalLayout` (CRT shell root, skip link, header, nav, window, page transition, transcript, prompt), `TerminalHeader`, `TerminalNav`, `TerminalWindow`, `TerminalPrompt`, `CommandHistory`, `ConnectionScreen`, `useCommandRunner`, `useReducedMotion`, `terminal.css` |
| Community | `components/community/` | `BoardList`, `BoardCard`, `BoardDetail`, `MessageThread`, `MessageComposer` (root and reply), `SearchView`, `SafeErrorNotice`, `Timestamp`, `useLatestLoad` |
| Sysop | `components/sysop/` | `SysopPanel`, `SysopResponse` |
| Motion (fx) | `components/fx/` (barrel `index.ts`) | `TypingText`, `BlinkingCursor`, `BootSequence`, `ProgressBar`, `TerminalToast`, `PageTransition`, `usePrefersReducedMotion`, `fx.css` |
| P1/P2 | `components/game/`, `moderation/`, `status/` (P1), `library/` (P2) | Gated by flags |

Shared classes in `SafeErrorNotice.tsx`: `BUTTON_CLASS`, `LINK_CLASS`, `FIELD_CLASS` (text inputs/textareas), `CARD_CLASS` (hover-lift panels). Reuse them. Their hover/focus effects live in `src/styles/interactions.css` (`nl-btn`, `nl-link`, `nl-field`, `nl-card`, plus the `pulse-new` utility for new activity). All transitions are at most 200 ms; card lift and `pulse-new` are off under reduced motion.

Motion primitives: `TypingText` gives assistive tech the full text at once and reserves its final size (no layout jump); `BootSequence` finishes within 1.5 s and has a Skip control; `ProgressBar` is ASCII `[#####.....]` with `role="progressbar"`; `TerminalToast` uses `role="alert"` for errors and `role="status"` otherwise and never auto-dismisses; `PageTransition` (180 ms, never remounts children) wraps routed pages in `TerminalLayout`. Every primitive renders its final state at once under reduced motion. Avoid `TypingText` in always-mounted shell components: its timers would delay every page test.

## Accessibility rules

- Every control has a visible label or accessible name; field errors are tied to their inputs (`aria-describedby`/`aria-invalid`).
- Async results: the transcript is `role="log" aria-live="polite"`; loading, empty, and confirmation lines use `role="status"`; errors use `role="alert"` (`SafeErrorNotice`). Do not move focus unexpectedly; the composer moves focus to its success confirmation on purpose.
- Visible focus via the 3px amber `:focus-visible` outline. Logical tab order. Skip link "Skip to main content" targets `#main`.
- Touch targets at least 44x44 CSS px: `min-h-11 min-w-11` on buttons, inputs, and nav links (asserted in `Terminal.test.tsx`).
- Layout works from 320 to 1440 px and at 200% zoom with no page-level horizontal scroll. Long tokens use `break-words`/`break-all`.
- Timestamps render as `YYYY-MM-DD HH:mm:ss UTC` through `Timestamp`, with the full value available to assistive tech.
- Motion: `prefers-reduced-motion` disables animation globally (`tokens.css`) and `useReducedMotion` sets `data-motion="reduce"`. CRT effects (`terminal.css`, `.nl-crt` on the `TerminalLayout` root, so they cover header and nav too) are controlled by the header **CRT effects** toggle (`aria-pressed`, persisted): a faint grid/noise background, one fixed pointer-events-none overlay with scanlines and a light vignette, and a small phosphor text-shadow on headings and primary text. Flicker (overlay opacity drift, one 4 s cycle) and cursor blink run only when CRT is on and motion is not reduced; reduced motion keeps only static decoration. Effects never change layout or focus.
- Mobile navigation: below `md` the Primary nav list collapses behind a **Menu** disclosure button (`aria-expanded`, `aria-controls`). Escape closes it and returns focus to the button; choosing a link closes it. From `md` up the list is always visible. The current nav item is primary green with a glow and full underline.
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
- No inert buttons, placeholder menu items, or "coming soon" screens. The `RoutePage` stub is gone: `/terminal` renders `TerminalHome` and every flagged route renders its real screen.
