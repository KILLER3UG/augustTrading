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
remains as O-168 (renumbered: O-165 to O-167 were already taken); Track 4 — backup and migration tests (O-101, O-112). Rows closed by that ruling are in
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
| O-168 | **Three structure reads still have two or more definitions, so an agent's level can differ from the chart's.** The indicator SERIES are one module now (O-164 closed 2026-12-15: every EMA/SMA/RSI/ATR/MACD/Bollinger/VWAP/true-range/deviation reads `chartIndicators`). What is left is not arithmetic drift but three different DEFINITIONS of a level. **D7 volume profile:** `TechnicalAnalysisService` › `calculateVolumeProfile` splits each bar's volume EVENLY over 50 buckets, while `market/volumeProfileCore` › `buildVolumeProfile` (the `volume_profile` tool) weights 48 bins by price OVERLAP. **D8 pivots:** `TechnicalAnalysisService` › `calculatePivotPoints` anchors on the previous UTC day, while `taLibrary` › `pivotPoints` (`get_indicators`) anchors on the previous BAR. **D9 swings:** `NumericChartService` uses a 1-bar strict fractal, `utils/smcStructure` a 2-bar fractal, `market/swingStructureCore` a strict k=2 fractal, and `taLibrary` › `williamsFractal` a 5-bar one. **Decision (2026-12-15, the owner asked for decisions rather than questions):** D7 — `volumeProfileCore` is canonical (overlap weighting is the correct one), and the packet's profile reads it. D8 — the previous-UTC-day anchor is canonical, because that is what traders quote. `taLibrary.pivotPoints` either reads it or is renamed `barPivots` and labelled bar-anchored. D9 — `swingStructureCore` (strict k=2) is canonical for 'the swing'. `smcStructure` and `NumericChartService` read it, and the 5-bar Williams fractal stays as a separately named study. | `design/chart-okx-audit-2026-11-09.md` appendix (Volume profile, Pivots and Swings rows) | **Track 3 — one indicator module (ruled 2026-12-15).** **OPEN — decided, not built** | Migrate one consumer per commit, as O-164 did: switch it to the canonical definition, pin the moved levels in `scripts/check-contracts.cjs` family 45c against an inline copy of the old definition, and record every level that moves in the commit and the contract | **—** |
