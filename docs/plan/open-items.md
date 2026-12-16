# Open items

The only working list. Each row is a measurement: the evidence column cites the code that proves
the row is still open, and the claim column says what is missing.

**Rules for this file.** A row closes by being deleted — git history is the record of what landed
and why (`git log --oneline -- docs/plan/open-items.md`), so a closed row here is a lie about the
present. An open question that needs the owner rides as its own row with both honest answers
sketched, not as a separate decision log. Paths are under `src/`; the line numbers inside the
`O-nn` text are the measurement at the commit the row was last re-measured, not a live claim —
re-measure before building from a row. **An `O-nn` id is never reused**: a deleted row's id
still names it in commits, code comments and the changelog. A new row takes the next id never
used, found with `git log --all -p -- docs/plan/open-items.md | grep -o "^[-+]| O-[0-9]*" | sort -uV | tail -1`.

**Tracks (ruled 2026-12-15).** Every open row belonged to one of four build tracks; a row was deleted when its
track landed it. All four have landed (2026-12-15): Track 1 — agent-friendly code (O-10, O-71, O-105); Track 2 —
UI contract and design tokens (O-67…O-89), with `check:palette` now holding the surface, radius and tone tokens;
Track 3 — one indicator module (O-164), whose series are done and whose one definition per structure level
is done except one owner decision, O-168 (renumbered: O-165 to O-167 were already taken); Track 4 — backup and migration tests (O-101, O-112). Rows closed by that ruling are in
`git log -- docs/plan/open-items.md`.

**Ids are provenance, not links.** `E-57 §3`, `QW5`, `06-independent-review`, `M-4`, `L-7`, `F-9`,
`stage3-status` and the rest name findings in the audit and research corpus, deleted on
2026-11-06. They say why a row exists. The code the evidence column cites is the live witness —
if it no longer says what the row claims, the row is stale: re-measure it or delete it.

**Superseded, 2026-11-06.** Skills are document folders and context only: `skills/<slug>/SKILL.md`
plus optional `references/ templates/ scripts/ assets/`, written by the model's `skill_write` or the
trader's library. The lifecycle, the approval queue, the win/loss ledger, the tentative channel, the
automatic writers, the evaluator and skill predicates/vetoes/confidence caps are not requirements.
Current behaviour and its limits: [the learning loop](../architecture/learning-loop.md) and
`src/services/learning/SkillFileService.ts` › `writeSkillFile`.

## The register

Each section is one part of the harness. The evidence column is the row's claim
to still be true; it is the thing to read first.

### 1.1 Signal, plan and gate

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
| O-169 | **An unfilled plan's entry window ignores its timeframe on two paths.** `planValidityMs` sizes the window as 24 bars of the timeframe (2 h–7 d, 24 h when the timeframe is unknown). The autopilot calls `entryWindowEndsAt` with no interval, because `TradeAnalysis` carries no chart timeframe: a 15m setup waits 24 h, not 6 h, before ENTRY_NOT_HIT is written, which delays and skews the graded signal record. The level watch also arms with a bare `planValidityMs()`, while `TradeView` passes the interval, so the two can quote different deadlines for one plan. Fix: stamp the chart interval on the analysis (or its registration) and pass it at both sites. | `HANDOFF.md` known issues (2026-12-12, deleted 2026-12-16 with its tasks done) | **Signals — grading timing.** OPEN | `src/services/ui/OutcomeAutopilotService.ts` › `entryWindowEndsAt` call (no interval); `src/services/trade/levelWatchService.ts` › `planValidityMs()` (two bare calls) | **—** |

### 1.2 Risk, cost and size

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
| O-170 | **Two implementations of "risk ÷ stop distance".** The `present_trade` receipt the model reads (`tradeMathCore` › `computeTradeMath`) sizes against the PAPER account's equity and risk %, while the card sizes from the trader's settings and `riskAmountUsd`; the card prefers the receipt's `proposal.math` when present, so the model's "risk $X → qty Y" and the card's size can differ. Paper tickets on the card also ignore `riskAmountUsd` (`paperTicket ? 0 : …`). Sizing is accounting, not the product line under the current focus: record, do not prioritise. | `HANDOFF.md` known issues (2026-12-12) | **Size.** OPEN — low priority (focus.md) | `src/components/trade/panels/TradeProposalCard.tsx` › `proposedTicketSize` call; `src/services/market/tradeMathCore.ts` › `computeTradeMath` | **—** |
### 1.3 The learning loop, the skills and the evidence

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.4 Evaluation, replay and the journal's record

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.5 Prompt surface and tools

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.6 UX, accessibility and the design system

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.7 Data, stores and infrastructure

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.10 Four items the first pass of this register missed

A keyword-coverage check of the register against the 60 gap themes named by the plan corpus found
four that were not represented. They are added here rather than left out.

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.10b Six more open items the register's first pass left in the reports only

A second coverage pass found six themes that the reports carried but the register's table did not.
Since the register is meant to be **the** list of what is not implemented, they belong here.

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.12 One item added after the register was written

Added 2026-10-20, after the register was written. It is not from the plan corpus — it is
the owner's own request, recorded here so it has an id and a place like everything else.

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
| O-168 | **Equal highs/lows still use their own swing rule, and switching it is a trade-off the owner decides.** D7 (volume profile) and D8 (pivots) landed 2026-12-16: the packet's profile reads `volumeProfileCore` › `profileGrid`, and `get_indicators`' pivots read `taLibrary` › `pivotSession` (previous UTC day). D9 landed for the chart data: `NumericChartService` reads `swingStructureCore` › `findSwings` (strict k=2). **What is left:** `smcStructure` › `detectEqualLevels` uses a HALF-strict 2-bar fractal (ties allowed if one neighbour each side is strictly lower). Measured 2026-12-16 on 300 tick-rounded windows: the strict rule changes 253 reads and drops equal-level pools 27% (1,348 → 984), because a top whose neighbour ties it stops being a swing. `detectEqualLevels` feeds `setup_replay` base rates. **Option A:** switch to `findSwings` (one definition; fewer, cleaner pools; base rates move, re-run `bench:harness`). **Option B:** keep the half-strict rule, rename it `equalLevelExtremes` and label it as the liquidity-pool rule, a second named study like the Williams fractal. | `design/chart-okx-audit-2026-11-09.md` appendix (Swings row) | **Track 3 — one indicator module.** **OPEN — owner decision (A or B)** | `src/utils/smcStructure.ts` › `detectEqualLevels`; measurement in `scripts/check-contracts.cjs` family 45d | **—** |
