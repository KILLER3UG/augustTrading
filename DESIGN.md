# DESIGN.md — August's neutral-graphite UI system

**This file is the visual law.** Owner ruling, 2026-12-22: August has its own
look. The ground is a neutral graphite with no hue in it. A near-black
terminal, a warm charcoal and a green-tinted slate were each tried and refused,
so do not tint the ground again without a new ruling. The `check:palette` gate
enforces the hue ban; this file states the system the gate cannot fully see.
When a component and this file disagree, this file wins — fix the component, or
change the ruling here first.

## Three voices

Colour says **who is speaking**, and nothing else:

| Voice | Colour | Wears it |
|---|---|---|
| The market | emerald / rose, through `src/utils/runStatus.ts` › `TONE` | Price, direction, risk and reward. Rose also marks a failure |
| August | lavender, `--color-august` (`text-august`, `bg-august`) | Its mark, its proposed entry, its working state |
| The trader | ink | Their messages, every button, the send control |

Something that merely worked (copied, connected, saved, selected) reads in ink
through `src/utils/runStatus.ts` › `DONE`, never green.

Lavender never sits on a control the trader presses and never on market data.
Everything else is a neutral.

The plan ruler (`src/components/analysis/PlanRulerBar.tsx` › `PlanRulerBar`) is
where the three meet: risk and reward drawn to scale, a tick per R, and August's
entry between them. A plan that cannot be drawn honestly shows its figures alone.

## Surface ladder (four steps, no fifth)

| Step | Token | Where |
|---|---|---|
| Backdrop | `bg-surface-backdrop` | The window, the title bar and the navigation rail |
| Page | `bg-surface-page` (= zinc-950) | The work itself, flush to the window's right and bottom edges, and modals |
| Panel | `bg-surface-panel` (= zinc-900) | Cards, menus and the composer, resting on the page |
| Raised | `bg-zinc-800` (= `surface-raised`) | Controls, pills, the trader's own message, hover fills |

The page meets the rail with one hairline and one rounded corner, top left. The ground and the panel are spoken by token,
never by the zinc step they equal today: `check:palette` fails a raw
`bg-zinc-950` / `bg-zinc-900` (any opacity) in the chrome. Depth comes from the
ladder plus a `border-hairline` edge, never from a shadow stack or a blur.
A card does not hold cards: inside one, group with space and a label.
`tests/themeSurfaces.test.ts` holds the ladder's order and every ink's AA
contrast on every step.

## Hairlines and radii — concentric, one scale

- Every edge is a **1px hairline** (`border-hairline`). No 2px borders, no
  double borders between nested surfaces.
- Radii are **concentric**: a child's radius is smaller than its parent's by
  one step, so nested edges stay parallel.

| Container | Radius |
|---|---|
| The composer | `rounded-composer` (18px) |
| Modals, message bubbles | `rounded-bubble` (14px) |
| Cards, menus, popovers | `rounded-card` (12px) |
| The page's one corner | `rounded-sheet` (12px) |
| Buttons, inputs, rows inside a menu | `rounded-control` (8px) |
| Micro-badges, keycaps, status chips, inline code | `rounded-badge` (5px) |

Every menu is one recipe: `rounded-card border border-hairline bg-surface-panel
shadow-elevated`, with `rounded-control` rows. `rounded-full` is for the
composer's round controls, dots and switches. `rounded-lg` and `rounded-xl`
remain legal while older files move over. These are the only radii: `check:palette` fails `rounded-sm`/`-md`/`-2xl` and any
arbitrary `rounded-[Npx]`.

An overlay that floats above the chrome is still rounded — an unrounded float
is an anti-pattern (below).

## Hit targets

Every clickable control is at least **24px** (`h-6 min-w-6` for icon-only
buttons; padded text buttons clear it naturally). A control smaller than 24px
is a defect even when it renders correctly — the render-probe cannot see it.

## Numbers

- Figures are `font-figure`: the reading face with tabular numerals, so columns
  line up without looking like a terminal — prices, sizes, percentages, R:R,
  token counts, clocks. `font-mono` is for code only: JSON, commands, paths,
  slugs, keycaps. Text painted on the chart canvas uses
  `src/utils/themeColors.ts` › `chartFont`.
- Numbers are **rounded to the precision the decision needs** before render:
  a proposal shows `1.91R`, `36.4%`, `0.154` — never `1.9067R` or
  `0.0666667`. Full precision lives in a `title`/expanded drawer, not in the
  scan line. Proposal formatting has one shared formatter module (wired in
  `src/components/trade/panels/TradeProposalCard.tsx` ›
  `TradeProposalCard`); a component that rounds inline is a second
  implementation and will drift.
- Right-align monospace hotkey hints (`Ctrl+\`, `Esc`) in keycap chips.

## Words and emphasis

- Labels are **sentence case**, never micro-capitals and never letter-spaced.
  A dynamic lower-case value takes `first-letter:uppercase`.
- One filled action per surface: ink fill, page-coloured text (`Button`
  › `primary`, the composer's send). Everything else is quiet until hovered.
- The composer is one object: the text on top, and one toolbar row under it that
  holds attach, the market, the model and send. Nothing floats above or below it.
- Navigation rows carry an icon and a word. A status dot appears only while
  something is running.

## Motion law

- Only **GPU-composited properties** animate: `opacity` and `transform`
  (`translate3d`). Never animate `height`, `width`, `top`, `left`, or layout —
  collapse/expand uses the `grid-template-rows` glide in `src/index.css` ›
  `motion-collapse-grid` with its children retained until the glide ends.
- Durations live in the **150–220ms** band: 150ms for state flips, 200–210ms
  for collapse glides, 220ms ceiling for card transitions.
- One narrow exception to "opacity and transform only": a `filter: blur()` of
  **3px or less**, clearing to zero, on text and disclosure bodies as they
  appear (`motion-stream-dissolve`, `motion-disclose`, `motion-value-in`). Never
  on a looping animation, never on a container wider than one body.
- Every motion respects `prefers-reduced-motion` (see the media query at the
  bottom of `src/index.css`). Motion played from script goes through
  `src/utils/motion.ts` › `playMotion`, which checks both that query and
  `body.motion-reduced`; a list that re-sorts slides via
  `src/hooks/useFlipList.ts` › `useFlipList`.
- Streamed text dissolves in by **whole word** (`src/utils/revealPacing.ts` ›
  `nextRevealLength`); a value that replaces another crossfades and never
  counts up — an intermediate number is a price that never existed.
- The one deliberate slow motion is **hold-to-confirm** on irreversible
  actions (`src/components/shared/ConfirmDialog.tsx` › `HOLD_TO_CONFIRM_MS`):
  the fill is the countdown, so it is linear, not eased.
- Streaming text arrives via the frame-coalesced path in
  `src/utils/streamCoalescerCore.ts` › `createDeltaCoalescer` — one paint per
  frame, synchronous flush on tool boundaries, `cancel()` fully resets so a
  stale aborted tail can never concatenate into the next turn.

## Anti-patterns (each one is a refusal, not a style opinion)

1. **No glassmorphism.** Zero `backdrop-blur-*`, zero translucent frosted
   overlays. `check:palette` fails the build for a reason.
2. **No unrounded floats.** Anything that floats above the chrome carries the
   modal/card radius.
3. **No 3-deep stacked modals.** Two layers maximum; a third needs a ruling.
4. **No forbidden hues.** Amber, cyan, pink, violet, teal, yellow, sky, orange
   never appear in the chrome as utilities. Emerald/rose arrive only as
   `src/utils/runStatus.ts` › `TONE` roles, and lavender only as the
   `--color-august` token.
5. **No painted-on-chart exceptions.** The palette gate scans components; the
   chart canvas follows the same law by convention.
6. **No new motion property.** If an effect seems to need `height`, it needs
   the collapse grid instead.
