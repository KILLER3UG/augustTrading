# Open items

The only working list. Each row is a measurement: the evidence column cites the code that proves
the row is still open, and the claim column says what is missing.

**Rules for this file.** A row closes by being deleted — git history is the record of what landed
and why (`git log --oneline -- docs/plan/open-items.md`), so a closed row here is a lie about the
present. An open question that needs the owner rides as its own row with both honest answers
sketched, not as a separate decision log. Paths are under `src/`; the line numbers inside the
`O-nn` text are the measurement at the commit the row was last re-measured, not a live claim —
re-measure before building from a row.

**Tracks (ruled 2026-12-15).** Every open row belongs to one of four tracks; a row is deleted when its
track lands it. Track 1 — agent-friendly code: split `src/App.tsx` (O-105), mount skeletons for the lazy
surfaces (O-71), delete the unwired `runValidationGate` (O-10). Track 2 — UI contract and design tokens:
keyboard contracts, empty states, dead controls, the analysis step ladder, review states and the token
sweep (O-67…O-89). Track 3 — one indicator module (O-164). Track 4 — backup and migration tests (O-101,
O-112). Rows closed by that ruling are in `git log -- docs/plan/open-items.md`.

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
| O-10 | **The full validation gate is NOT wired** — `runValidationGate` has zero production importers. **Re-verified 2026-10-23**: `grep 'runValidationGate\|TradeValidationGate'` over every non-test file returns **only the definition and comments in other files** (`src/services/analysis/EntryTimingService.ts:588`, `src/services/backtesting/StopLossOptimizerService.ts:336`, `src/types/analysis.ts:115`, `src/services/trade/proposalGate.ts:142`). Only the narrower `GateKeeperService` (confidence cap + family pre-filter) is live, via `src/services/trade/proposalGate.ts`. | **Track 1 — agent-friendly code (ruled 2026-12-15).** `06-independent-review` §2.6 | **OPEN — was OPEN-VERIFY** | `src/services/validation/TradeValidationGate.ts:495`; the four comments above | **E-02a / E-02b** (wire it, or retire it) |
### 1.2 Risk, cost and size

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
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
| O-67 | **The composite roles advertise keyboard contracts they do not have** — four tablists, a radiogroup, five menus. | `flow-ui-audit` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | the good pattern exists at `src/components/journal/Journal.tsx:170-183,264-297` | a11y doc |
| O-68 | **Four pickers/menus are unusable without sight** — `ModelPicker`, `SymbolPicker`, `SelectMenu`. | `flow-ui-audit` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN — both model menus are fixed; two menus remain (2026-10-21)** | the model control the trader uses most has the whole keyboard contract: arrow keys move the active row, Home/End jump, Enter/Space pick, Right opens the provider panel and Left backs out, Escape clears a search before it closes the panel and is *contained* so it never reaches the app-level handler that cancels a running analysis, focus enters the panel on open and returns to the trigger on close, and the tier is a real `role="slider"` exposing `aria-valuetext` (`src/components/shared/ModelMenu.tsx`, pinned by `tests/modelMenu.test.tsx`). Since Phase 3 that is also the contract of **`ModelPicker`**, because it mounts the same panel and its trigger now carries `aria-haspopup`/`aria-expanded` and an accessible name that reads the pick. Still bare: `SymbolPicker`, and the ~20 `SelectMenu` call sites. (The audit's title says four and names three — the fourth was the composer's `EffortChip` radio menu, deleted with the merge.) | a11y doc |
| O-69 | **No `EmptyState` offers a next action** — 17 call sites, 0 pass `action=`. | `ui-redesign-deep-dive` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN (re-measured 2026-10-20: 14 call sites, 1 of them actionable)** | `grep -rn "<EmptyState" src/components/ src/App.tsx \| wc -l` = 14 today (the register's 17 predates this week's surface deletions). THREE pass `action=` now: the journal's "Nothing is classified yet" → "Show all trades" (`src/components/journal/TradeLog.tsx`), and the skills catalog's two filter empty states — a non-matching search offers "Clear search" and an empty collection offers "Show all collections" (`src/components/learn/SkillsCatalog.tsx`, 2026-11-05; the catalog's copy also stopped naming the deleted Approvals inbox). The prop exists and renders (`src/components/ui/EmptyState.tsx:14`, `:93-101`), so nothing is missing except the trader deciding, per empty state, what the next action actually is. That makes this a feature-shape list, not a sweep | a11y doc |
| O-70 | **Buttons and a switch that never render** — `onAddSkill`/`onOpenSkillsSettings` never passed; the global-memory switch never rendered. | `ui-redesign-deep-dive` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | — | a11y doc |
| O-71 | **Lazy surfaces without a skeleton** — 20 `fallback={null}`. | `ui-redesign-deep-dive` | **Track 1 — agent-friendly code (ruled 2026-12-15).** **OPEN (re-measured 2026-10-20: 17)** | `grep -rn "fallback={null}" --include=*.tsx` over the tracked tree = 17 today. `src/App.tsx` carries a `SurfaceSkeleton` for the three workspace routes and the Settings sections, so the blank-on-tap population is the lazy modals and panels — a cold chunk flashes an empty frame rather than a shape. Mechanical, but it is 17 individual judgement calls about what each surface looks like filling in, and the surfaces are the trader's own screens | a11y doc |
| O-72 | **The flagship run is a black box** — the step ladder is muted for the dock's "Full analysis". | `flow-ui-audit` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN, and worse than recorded (2026-10-20)** | the register's evidence said the ladder is "imported but not mounted". It is not imported at all: `AnalysisProgress.tsx` and `ThinkingModal.tsx` both have **zero** production importers (grep over the tracked tree returns only their own definitions, plus `LiveMarket`'s unrelated local `analysisProgress` string state). So the long-run homes show the answer row and a Stop, and nothing about the work in between. **Corrected 2026-10-23, one deletion behind:** `AnalysisProgress.tsx` is **deleted**, and `ThinkingModal.tsx` is now `src/components/shared/DetailModal.tsx`, mounted by `src/components/agents/AgentsView.tsx` — see **O-129**. The black box itself is unchanged: a long dock run still shows the answer row and a Stop with no step readout, so the trader's decision (mount a readout into the live turn, or leave it out deliberately) still stands | a11y doc |
| O-77 | **The Journal never says what a trade taught the app.** | `flow-ui-audit` L-b | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | — | N-13 |
| O-78 | **Two homes called "Skills"; the catalog gear's reason is false.** | `flow-ui-audit` L-c | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | — | a11y doc |
| O-79 | **The weekly/monthly review cards return `null`** — "pending", "failed" and "never ran" are indistinguishable. | `flow-ui-audit` L-d | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | `src/services/learning/weeklyReview.ts:135` (`MIN_CLOSED_TRADES_FOR_REVIEW = 3`) | N-15 |
| O-80 | **The forged-tool queue count has no destination.** | `flow-ui-audit` L-e | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | — | a11y doc |
| O-81 | **Agents shows `N lessons · N skills · N evidence` that cannot be opened.** | `flow-ui-audit` L-f | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | `src/components/agents/AgentsView.tsx:1065` | a11y doc |
| O-82 | **One fact, several homes** — Skills in Learn *and* Settings; approvals at four addresses; one number formatted four ways; the same event in local time in five panels and PHT elsewhere. | `flow-ui-audit` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **PARTLY OWNER-SUPERSEDED 2026-11-06** — skill approval homes removed; unrelated duplication/formatting work remains OPEN. | `src/utils/timezone.ts`; 7 duplicate "Xm ago" implementations | Report 4 §2.8 |
| O-84 | **Nine semantic aliases are declared and unused** — the app speaks `zinc-900` and `border-white/10`. | `flow-ui-audit` T3-1 | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **PARTLY DONE 2026-11-08** — the two border aliases are gone: `border-white/10` **0** (was 195), `border-white/5` **0** (was 123), and `border-hairline` is now the most-used border in the app (361). `bg-surface-raised` 3 (was 1), `text-ink-*` 0, `text-trade-up/down` 0. Still open: the app speaks raw `bg-zinc-900` 174 and `bg-zinc-950` 93 where the surface tokens exist. | `bg-zinc-900` 174; `bg-zinc-950` 93 | a11y doc |
| O-85 | **`SurfaceTitle`, `SectionLabel`, `Button` primitives do not exist.** | `flow-ui-audit` T3-2/T3-3 | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN** | 0 hits for `SurfaceTitle` and `SectionLabel` | a11y doc |
| O-86 | **Radius tokens are not gated** — "no test gates it at all". | `ui-redesign-deep-dive`, `redesign-plan` | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN — MORE OPEN THAN WHEN LOGGED** | it said one test read the redesign plan while the token sweep stayed ungated; that test went with the suite on 2026-10-23, so **nothing** reaches the radius ramp now | a11y doc |
| O-89 | **The status-colour doctrine is a proposal, not a contract** — `src/utils/runStatus.ts` owns the vocabulary (`RUN_STATUS_PRESENTATION`, `READING_TONE`, `sanitizeErrorText`) and `docs/engineering/conventions.md` says *"never hardcode a status colour in a component"*, and since 2026-12-13 it also owns the canonical `TONE` scale that `StatusPill` and the migrated component files read; the raw `rose`/`emerald` uses that remain are prefixed or off-scale variants. | `06-independent-review` / a11y | **Track 2 — UI contract and design tokens (ruled 2026-12-15).** **OPEN — much reduced (2026-12-13)** | `src/utils/runStatus.ts` › `RUN_STATUS_PRESENTATION`; consumers: `src/components/dashboards/learning/` `LessonsSection`, `TraderProfileCards`, `HarnessSection` (`readingToneClass`), `src/hooks/useTradeJournalActions.ts`, `src/services/trade/chatTurnRunner.ts` (`sanitizeErrorText`). Remaining raw palette: 120 occurrences in 40 component files (was 359 in 73), all prefixed variants (`hover:text-rose-400`), other opacity steps (`bg-rose-500/20`, `border-rose-500/40`) or chart-canvas `chartColor` tokens; the bare `TONE` utilities were migrated in 72 files, and `npm run render-probe` passes with zero pageerrors | a11y doc |
### 1.7 Data, stores and infrastructure

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
| O-101 | **The legacy `userData` rename is untested**; `migrateLocalStorageToPreferences` is mocked, not exercised. | `06-independent-review` | **Track 4 — backup and migration tests (ruled 2026-12-15).** **OPEN** | `src-tauri/src/lib.rs` (`migrate_electron_store_if_empty`); `tests/dbServiceImageGc.test.ts:43` | **E-24** |
| O-105 | **`src/App.tsx` is ~2,822 lines.** | `docs-audit` | **Track 1 — agent-friendly code (ruled 2026-12-15).** **OPEN (low)** | `src/App.tsx` | **E-25** |
### 1.10 Four items the first pass of this register missed

A keyword-coverage check of the register against the 60 gap themes named by the plan corpus found
four that were not represented. They are added here rather than left out.

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
| O-112 | **Nothing exercises the real Settings → Data restore of a chat backup with an image-bearing session.** The web round trip is tested; **the native path — where every §2.1/§2.2 store defect lives — is not.** | `workstream1-stepB-gap-audit` | **Track 4 — backup and migration tests (ruled 2026-12-15).** **OPEN** | `tests/infrastructure/backupImportRoundTrip.test.tsx` covers the web path only; `PreferencesService.ts:68-74` and `:226-241` are the native split | **E-14**, **E-24** |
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
| O-164 | **The indicator migration is half done: `chartIndicators` is the one module for the CHART only, and ~20 competing series implementations are still live.** The audit's D1 and D4 are fixed (2026-11-10: `smcStructure.atr14` reads Wilder from `chartIndicators.atrSeries`; `setupScan`'s "EMA20" now IS an EMA20), but the prompt path still does not read the module: `TechnicalAnalysisService` calls `technicalindicators` directly, `taLibrary` serves `DeskToolsService` its own primitives, and `setupScan`'s remaining locals (rsi/bollinger/smaSeries), `regimeCore.atrSeries`, `regime.ema`, `screener.ema`, `playbooksCore.emaSeries` and the rest of the audit appendix (rows `design/chart-okx-audit-2026-11-09.md:185-232`) each keep a copy. Until the prompt path consumes the module, "the model sees the same numbers the chart shows" (audit §6.1) is not delivered — the chart is internally consistent and the desk is not. | `design/chart-okx-audit-2026-11-09.md` §3 + appendix; the D2 (EMA seeding), D5 (VWAP windows), D6 (CVD estimate vs taker), D7 (profile bins), D8 (pivot anchor) and D9 (swing definition) rows are all still open | **Track 3 — one indicator module (ruled 2026-12-15).** **OPEN — migrate by consumer, one commit each, contracts pinning the values moved.** 2026-12-03: `screener`, `market/playbooksCore` and `market/volRegimeCore` now read `chartIndicators.emaSeries` (value-identical; pinned in family 45). `taLibrary.emaOf` stays: its first-value seed feeds chained studies (DEMA/TEMA/Schaff) and moving it IS the D2 ruling. 2026-12-04: the PROMPT PATH now reads the module — `TechnicalAnalysisService.calculateIndicators` (RSI 6/12/14/24, MACD, EMA 5–200, SMA 5–200, Bollinger, ATR; the market packet the model reads) plus its ADX-ATR and divergence series, `market/divergenceCore.rsiSeries` and `market/regimeCore.atrSeries`. Value-identical to what they replaced (library RSI differed by under 0.1 pt: it rounded); pinned in `tests/accuracyPins.test.ts`. 2026-12-06: `TechnicalAnalysisService.calculateCVD` reads `orderFlowCore.deltaSeries` (taker-buy, never a close-position estimate) and `calculateADX` reads `regimeCore.adxRead` — the packet and `get_regime` now share one arithmetic; D6 closed. D2 closed 2026-12-04 (owner delegated): `priceProjection` reads `chartIndicators` › `emaSeries`, and `taLibrary.emaOf` delegates to `chartIndicators` › `emaFromSeries` (SMA-seeded, chain-safe, so DEMA/TEMA/TSI warm up after their inner pass and read 0, never NaN, while warming); pinned value-for-value in `tests/emaSeeding.test.ts`. Still on its own copy: the library Stochastic (the chart has none). | The next consumer to migrate is whichever desk tool the trader reads next to the chart (get_key_levels or the scanner's remaining primitives); each migration carries a parity pin in `scripts/check-contracts.cjs` family 45/46 before the old copy is deleted | **—** |
