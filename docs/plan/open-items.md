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
Track 3 — one indicator module (O-164, O-168: strict `findSwings` for structure and named `equalLevelExtremes` for liquidity pools); Track 4 — backup and migration tests (O-101, O-112). Rows closed by that ruling are in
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
| O-171 | **One analyze call reads one timeframe.** `august-cli analyze` and the `august_analyze` tool take a single `interval`, so an agent that wants 4h, 1h and 15m makes three calls and lines them up itself. Wanted: several timeframes in one call, e.g. `--tf 4h,1h,15m`. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Analysis.** OPEN | `crates/august-cli/src/workflows.rs` › `run_analyze` takes one interval | **—** |
| O-172 | **No watchlist scan from the shell.** Checking several symbols means one `analyze` per symbol. Wanted: `august-cli scan` over a list of symbols, one summary row each. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Signals.** OPEN | `crates/august-cli/src/bin/august_cli.rs` › `USAGE` names no `scan` | **—** |
| O-173 | **With August closed, derivatives stop at funding.** The headless market read returns mark, index, last funding and the next funding time. Open interest, long/short ratios and other exchanges are missing. A feed that fails must read as unknown, never as zero. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Analysis.** OPEN | `crates/august-runtime/src/market_fetch.rs` › `fetch_public_market_async` | **—** |
| O-174 | **Only part of the structure module runs without the app.** The Rust replay ports `detectEqualLevels`, `detectSweepReversals` and `atr14`. The rest of `src/utils/smcStructure.ts` has no Rust version, so an offline read cannot give the desk's full structure. Wanted: the port in `august-core`, pinned to the TypeScript by shared cases. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Analysis.** OPEN | `crates/august-core/src/replay.rs`, the `smcStructure` section | **—** |
| O-175 | **No way to wait on a level from the shell.** Wanted: `august-cli watch`, which reports when a condition is met. It places no order. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Signals.** OPEN | `crates/august-cli/src/bin/august_cli.rs` › `USAGE` names no `watch` | **—** |
### 1.6 UX, accessibility and the design system

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
### 1.7 Data, stores and infrastructure

| # | item | source | status | evidence at HEAD | covered by |
|---|---|---|---|---|---|
| O-176 | **The largest files are still large.** The plan was 150–400 lines each. Lines on 2026-12-24: `TradingChart.tsx` 3,970, `GenericProviderService.ts` 2,843, `TradeChatPanel.tsx` 2,417, `deskTools/executor.ts` 2,144, `MemoryFilesService.ts` 1,831, `chatTurnRunner.ts` 1,721, `chatSurfaceTurn.ts` 1,248. Tool handlers already moved to `deskTools/handlers/`. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Structure.** OPEN — no user-visible gain by itself | the listed ceilings in `scripts/check-boundaries.cjs` | **—** |
| O-177 | **Two service folders are flat and import each other.** `services/trade` holds 98 files and `services/learning` 74, with no subfolders; 16 trade files import from learning and 7 learning files import from trade. Wanted: group each by domain, and have `check:boundaries` hold a one-way order between them. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Structure.** OPEN | `src/services/trade/`, `src/services/learning/` | **—** |
| O-178 | **The two biggest checks are single files.** `check-contracts.cjs` is 9,015 lines and `render-probe.cjs` 5,255, and `system-map.md` is 1,327. Wanted: split the checks by area without dropping one, and shorten the map. | `HANDOFF.md` (2026-12-21) backlog, deleted 2026-12-24 with its main work done | **Tooling.** OPEN | `scripts/check-contracts.cjs`, `scripts/render-probe.cjs` | **—** |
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
