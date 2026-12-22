# The UX charter

The rules this app's interface actually obeys, written as a checklist you can apply to a diff.
Every item below is enforced by a token or a component that ships — not by taste. When a change
violates two rules, the theme wins over the component.

The surfaces themselves are described in [surfaces.md](surfaces.md); copy and naming rules are in
[voice.md](voice.md).

## Colour

- [ ] The chrome is **neutral graphite**: no hue in the ground, the neutral ladder only. The
      surfaces are the four-step ladder in `DESIGN.md` (`bg-surface-backdrop` deepest,
      `bg-surface-page` work, `bg-surface-panel` cards and menus, `bg-zinc-800` controls), and every
      edge is one of two hairlines: `border-hairline` at rest, `border-line` while hovered,
      focused or selected. Depth never comes from a shadow stack or a blur.
- [ ] Colour says **who is speaking**. The market is **emerald** = gain/up and **rose** =
      loss/down, on DATA only (a number, a series, a Long/Short badge), never chrome.
      August is **lavender** (`--color-august`): its mark, its proposed entry, its working
      state. The trader, and every control they press, is ink.
      Warnings and info read in ink (`--color-warn` / `--color-info` are zinc steps).
- [ ] **Zero forbidden hues in the chrome**: amber, cyan, pink, violet, teal, yellow, sky,
      orange. `npm run check:palette` fails the build on any of them, ratcheted at 0.
- [ ] **Zero glassmorphism**: no `backdrop-blur-*`, no `backdrop-filter`, no frosted
      overlay. A floating layer is opaque and rounded, elevated by its hairline.
- [ ] The **accent is the neutral ink scale**, not a hue (`--color-accent` is white):
      a primary action is white ink on the page, and a focus ring is the global
      `:focus-visible` outline. A warning is a neutral word, not a borrowed hue.
- [ ] Exactly **one visual emphasis per view**. If you're adding a second competing
      fill, something else in that view should stop being emphasized.
- [ ] There is **no brand gradient** (deleted 2026-10-27). A hero moment earns size or weight, not a
      hue. Do not re-add one, and do not read a chrome token as a chart colour or a chart colour as
      chrome — that pair of mistakes is what turned a dashboard series white.
- [ ] No gray remappings for a colour family. Neutral utility names (`zinc-*`) are kept
      deliberately so the whole app recolors from the token block.
- [ ] Micro-labels at ≥10px stay on `text-zinc-600`. `zinc-600` is `#858585` — 5.37:1 on the page,
      4.99:1 on a panel, 4.57:1 on a raised surface. The quieter `#6f6f6f` is 3.94:1, which is a
      fill, not text. Any new faint text step ships with the three ratios measured, not eyeballed.
- [ ] **Colour means data.** Green/red on a number or a series; chrome stays neutral.

## Shape and borders

- [ ] `rounded-control` (10px) for inputs and buttons; `rounded-bubble` (18px) for chat bubbles;
      `rounded-card` (12px); `rounded-composer` (16px). (Retuned to the v4 mock's radii,
      2026-11-08 — the four tokens in `src/index.css` are the only radii; this page names them,
      `src/index.css` owns the numbers.) Nothing else invents a radius.
- [ ] Borders are hairlines, and there are exactly **two**: `border-hairline` (the resting step,
      `#242220` — the reference's `--hair`) and `border-line` (`#33312d`, its `--hair-2`), which a
      control wears while hovered, focused or selected. No opacity ladder — the 2026-11-08
      border-token migration replaced 416 raw `border-white/N` utilities with these two, because 18
      opacities were 18 ways to ask for one of two states. No double borders — a panel inside a
      panel does not get a second frame.
- [ ] Elevation is **one shadow, for one kind of thing**: `shadow-elevated`, worn only by a
      FLOATING layer — a menu, a dialog, a drawer, a toast, a popover, a tooltip, a floating
      button. A card, a tab, a composer, a button or a toggle knob is a cut plane separated by
      the hairline, not a raised surface; the 2026-11-08 pass removed 99 stock shadows for this
      reason. A coloured glow on a status indicator (the beacon, the session dot, an outcome
      chip) is STATE, not elevation, and keeps its own shadow.
- [ ] Dividers inside one surface are `border-t border-hairline`, not a boxed sub-card.
      **Settings is the one boxed exception**: its pages are rounded cards with thin dashed
      dividers between rows (`divide-dashed divide-hairline`), composed through
      `src/components/settings/tabs/shared.tsx` › `SettingsGroup` / `SettingsRow`.

## Reuse — do not hand-roll these

| You need | Use |
|---|---|
| a state chip / pill | `StatusPill` (`tone: up \| down \| warn \| info \| neutral`, `kicker` for micro-caps) |
| an empty view | `EmptyState` |
| a tooltip | `Tip` (it carries `shortcut=`; the key hint must be in the accessible name too) |
| a dropdown | `SelectMenu` |
| a destructive confirm | `useConfirmDialog` — it returns the component to mount |
| a segmented control | the pressed-state button pattern; **not** `.seg-thumb` on a container |
| a chat measure | `.chat-column` (920px) for the thread, `.chat-prose` (42rem) for the answer's prose inside it — tables and evidence keep the wide column |
| an empty-state backdrop | `.chat-hero-grid` |
| an expandable panel | `Disclosure` — the one native `<details>` wrapper |
| a full-detail reader | `DetailModal` — view-only, focus-trapped, Escape and backdrop close |
| a way back to the newest row | `JumpToLatestFab` — both conversation homes mount it |
| a model menu | `ModelMenu` — `ModelChip` and `ModelPicker` both mount it |
| a focus indicator | nothing at all — `index.css` outlines every focusable element on `:focus-visible`; editable fields opt out only when they declare their own ring, or when focus did not arrive from the keyboard (`utils/navModality.ts` sets `html[data-nav-modality]`, because a browser matches `:focus-visible` on a text field after a mouse click too) |

`.seg-thumb` is the absolutely-positioned sliding **sibling** in a segmented control. Put it on the
container and it resolves against the nearest positioned ancestor and inflates to fill the surface.

## Type and numbers

- [ ] **Sizes come from the `text-ui-*` ramp, never a `text-[Npx]` literal.** Every step is an
      offset from one dial, `--ui-font-size` (15px at the default), and `src/index.css` owns the
      offsets. Descending: `hero` (+18), `display` (+12), `price` (+8), `xl` (+4), `lg` (+2),
      `lede` (+1), `base` (0), `caption` (−1), `sm` (−2), `dense` (−3), `xs` (−4), `2xs` (−4.5),
      `micro` (−4.5) — 33/27/23/19/17/16/15/14/13/12/11/10.5/10.5px at the default dial. `2xs`
      and `micro` share the floor size but stay separate roles (`micro` carries the 1.4
      line-height), and `price`, `display` and `hero` carry their own tighter leading. Roles, not
      sizes: `text-ui-xs` says "micro-label", `text-[10px]` says nothing and cannot be scaled.
      A pixel literal on any heading tag is banned the same way. Name the role, or add a step
      deliberately.
- [ ] Geist Variable for UI, JetBrains Mono for data. **No serif face ships** (owner ruling,
      2026-10-22). `font-serif` and `font-reading` survive as ROLES, both resolving to the UI stack
      — do not delete them, because Tailwind's own `font-serif` default would then quietly bring
      Georgia back wherever the role is named.
- [ ] **The model's answer is prose, and prose has its own role.** The answer is the one surface in
      the app that is READ rather than operated, so it is set through `AnswerBody` →
      `font-reading`; the trader's own message, the work card, the chips and the composer stay in
      the interface chrome. Code blocks keep their monospace and tables keep tabular figures.
- [ ] Every numeric readout is `font-figure` (tabular numerals in the reading face). A price, P&L or R that changes width every
      tick is a layout shift you can see.
- [ ] Tables over tiles whenever the data is tabular — win rates, skills, the trade log.

## Motion and density

- [ ] **One motion clock for the whole app.** `--motion-fast` (150ms), `--motion-base`
      (200ms), `--motion-slow` (250ms) and `--motion-ease` (= `--ease-snappy`) are declared in
      `src/index.css`; `--default-transition-duration` puts bare `transition-*` utilities on the
      same clock. Page/tab/panel/list/chart/toast motion uses the `motion-*` utilities there.
- [ ] **Animate only `transform` and `opacity`.** No width, height, padding, margin, gap,
      `top`/`left`, grid tracks or `max-height` — those force layout every frame.
- [ ] No `transition-all` — it animates geometry as well as paint. Name the property:
      `transition-colors`, `transition-transform`, `transition-opacity`.
- [ ] `prefers-reduced-motion` and the trader's own `body.motion-reduced` switch collapse every
      duration to 0.01ms. No new `@keyframes` outside the sanctioned motion set in `index.css`.
- [ ] **No layout shift on stream chunks.** Text grows in place; nothing below it jumps.
- [ ] Dashboards default to one-line rows with disclosure, not cards stacked inside cards.

## Structure

- [ ] **A label names the function, never a capability the app lacks.** The routes are Analyze ·
      Agents · Settings, with Journal · Learning · Skills · Memory as Settings sections, for
      exactly this reason ("Trade does not trade"). Paper-lane proposals, tracked rows, and receipts carry an explicit monochrome
      `Simulated` badge and fill-assumptions line (`src/components/trade/panels/TradeProposalCard.tsx` › `TradeProposalLoggedRow`,
      `src/services/tracking/paperExecution.ts` › `formatPaperFillAssumptions`) stating that nothing
      executes on any exchange.
- [ ] **Strict monochrome chrome and dual-view discipline.** The workspace switches cleanly between
      `Desk` (chart + AI dock) and `Chat` (chart-free centered `760px` reading column at all
      viewports, `src/components/trade/TradeView.tsx` › `TradeView`). Surface canvas (`--color-surface-page`),
      panels (`--color-surface-panel`), raised controls (`--color-surface-raised`), and decision cards (`RiskChangeCard`,
      `AiSettingCard`, `SessionPlanCard`, `RuleProposalCard`, `SettlementCorrectionCard`,
      `TradeActionCard`) use neutral monochrome chrome; green (`#22c55e`) and red (`#ef4444`) are
      reserved strictly for candlestick bodies/wicks, price/PnL numeric deltas, and Long/Short
      direction badges.
- [ ] A surface's information architecture follows the thing it models. Skills → Memory → Learning
      is the loop's own order — where it lives, what it reads, whether it's sound — and each is a
      surface of its own (2026-11-08), with the decisions themselves applying automatically.
- [ ] One home per concern. If a component appears in two surfaces, one of them mounts the other's
      component — nobody reimplements a table.
- [ ] No dead-end state. A surface with nothing selected says something true and offers the next
      action; it does not point at another surface.
- [ ] An affordance must do what its label says. "— toggle panel" only on a surface that has a
      panel.
- [ ] Heavy surfaces are `React.lazy` with `SurfaceSkeleton`, never `fallback={null}` — a blank
      screen reads as a crash.

## Verification

- [ ] `npm run lint` — errors are zero, and warnings are capped by a ratchet that binds. The cap
      lives in `package.json`; never raise it to go green.
- [ ] `npm run typecheck && npm run build`.
- [ ] **Look at it in a browser.** No gate here sees an inflated pill, a clipped column, or a layout
      that only breaks at 800px — the narrowest desktop window we design for.
- [ ] New or merged surface ⇒ walk it in `npm run render-probe`, the only gate that can see a
      surface mount.
- [ ] Anything that touches `index.css` focus or theme rules ⇒ `npm run render-probe`. No other
      gate resolves a stylesheet.

See [docs/engineering/gates.md](../../engineering/gates.md) for what every gate proves and what it
does not.
