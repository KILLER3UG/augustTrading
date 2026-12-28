# The learning loop

> **Current focus (2026-10-29).** This page describes the **trade-settled** loop. Under the owner's
> current focus it is **infrastructure, not the primary learning loop**: August cannot execute, so
> P&L and settlement are not the product line. The accuracy loop is **signal → price outcome**; see
> [focus.md](../product/focus.md).

How a closed trade becomes a written record, and how a written record becomes context the next read
sees. Every stage is cited by symbol; `npm run check:docs` verifies the citations still exist. The
product reason for the loop is in [the goal](../product/goal.md).

**Owner refactor, documented 2026-11-06.** A skill is a **document used as context**, not a
candidate/confirmed/retired record. Automatic skill writers, tentative injection, approval,
skill outcomes/evaluation and the supervisor are removed. Skills no longer supply predicates,
vetoes or confidence caps. The model writes through `skill_write`; the trader writes or imports
through the library. Other notebook writers remain. See [the conventions](../engineering/conventions.md).

## The loop as it runs

### 1. A trade settles

`src/services/tracking/settlementLearning.ts` › `syncClosedTradeToNotebook` handles notebook work for a closed
trade, without writing a skill:

- `appendDiaryEntry` (`src/services/learning/notebook/tradeDiary.ts`) and `syncRecurringMistakes` (`src/services/learning/notebook/tradeLessons.ts`) —
  the trader's diary, and the note that names a mistake once it repeats;
- `expireSelfChanges` (`src/services/selfMod/SelfModificationService.ts`) —
  the harness's own change ledger, whose config-tier changes revert themselves when their
  window closes. There was also `settleSelfChanges`, which graded a shadow prompt edit
  against closed trades; it is deleted with its tier (O-148) — the A/B it compared against
  never changed what a run was sent (O-140).

### 2. The settlement reflection

`src/services/learning/tradeReflection/reflectOnTrade.ts` › `reflectOnClosedTrade` makes a bounded model
call for eligible non-tracker settlements. It preserves an existing post-mortem of at least 40
trimmed characters, leaves the row unchanged on failure or decline, and guards repeat attempts
with a bounded per-user/trade session set. Its packet uses the stored row and any supplied injected
skill names; missing values stay explicit.

Tracker settlements skip that call. `src/services/tracking/postMortemDiagnosis.ts` ›
`runDiagnosisPass` supplies a structured diagnosis; the journal bridge in
`src/hooks/useTradeLogging.ts` › `useTradeLogging` writes its post-mortem and syncs the notebook.
The diary, pattern synthesis, journal detail and exports can read post-mortems, but none of these
paths drafts a skill.

`src/services/tracking/diagnosisBrief.ts` › `diagnosisBriefBlock` carries the last non-refused
instrument diagnosis into subsequent reads as reference only. `buildDecisionReflectionContext`
(`src/services/learning/DecisionReflectionService.ts`) remains a read over closed trades, not a store.

### 3. How a skill comes to exist

`src/services/learning/skills/` owns logical folders:
`skills/<slug>/SKILL.md` plus optional `references/`, `templates/`, `scripts/` and `assets/`.
Bundled scripts are stored, not executed.

- `writeSkillFile` serves the model's `skill_write` tool and
  `src/components/skills/SkillLibrary.tsx` › `SkillLibrary`. Creates compose `name` + `description`
  frontmatter and a markdown body; updates preserve other author frontmatter.
- **Body shape is guidance, not a gate:** the suggested headings
  (`src/utils/skillFrontmatter.ts` › `SKILL_BODY_SECTIONS`) are named by the `skill_write` body
  description and hinted live in the library editor
  (`src/utils/skillFrontmatter.ts` › `missingSkillSections`); a save that skips one is never
  refused — the containment duplicate scan stays the one deterministic refusal.
- **Version checks:** `if_version` remains optional in the tool schema because creates need none.
  The current `writeSkillFile` requires a matching `ifVersion` for an existing target; omission or
  mismatch refuses that update. Library edits supply the token. This is a check on that write path,
  not a universal concurrency guarantee for all notebook operations.
- **Lexical duplicate check:** `nearDuplicates` runs on **creates and updates** (excluding the
  target itself and the named merge sources). Description and body are scored by **containment**
  (`shared / min(|a|,|b|)`, `overlap`) and the name by Jaccard; the boilerplate words
  `use/use/using/skill/skills/note/notes` are stopwords so a library of "Use this skill whenever…"
  does not look mutually similar. Jaccard's union was the flaw: a reworded subset of an existing
  trigger scored 0.242 against a 0.5 floor and passed, which is the exact duplicate the rule claims
  to stop. Qualifying matches refuse the write. This proves neither semantic uniqueness nor
  thoughtful review. `skillWriteRejection` returns the library index on duplicates and current bytes
  on version conflicts.
- **Merge:** `supersedes` names the absorbed skills. The service refuses conflicting bundled paths,
  writes and checks the survivor and copied support files, then deletes the named source files.
  Cleanup failures are returned in `mergeFailures`; deletion is not all-or-nothing.
- **Import:** `importSkillToLibrary`, reached through `importSkillFiles` and the library, also
  checks lexical duplicates but stores the imported head verbatim with supported sibling files.
  Imported author metadata is not restricted to two frontmatter keys.

`src/services/analysis/DeskToolsService.ts` exposes `skill_index` (index, versions and each skill's
bundled paths), `skill_view` (body, version and bundled-file listing; or one support file) and
`skill_write`, which also writes support files (`files: [{path, content}]`) under the four role
folders — paths are validated, traversal and a `SKILL.md` entry are refused, and each write is read
back before the receipt says it landed. Model writes require a current index receipt and
body-read receipts for existing targets and merge sources through `SkillWriteReview`. The receipt is
seeded from `skillReviewFromTranscript`, so a read earned on an earlier turn of the same
conversation counts — the library fingerprint and `ifVersion` still decide whether it is current,
which is what makes carrying it safe rather than merely cheaper. These receipts establish tool
reads, not semantic review of the library.

### 4. Retrieval and injection

`src/services/trade/chatSurface/surfacePrompt.ts` › `surfacePromptWith` assembles a window-budgeted skill
index for desk turns; `skill_view` is the explicit body read. Listing a skill is not evidence that
the model read its body or followed it.

The setup-aware helper `src/services/learning/recall/matchSkills.ts` › `rankedMatchedSkills`
lexically ranks enabled skills by description and body, without lifecycle or approval gates.
`getMemoryFilesContext` has ONE depth now: the best match arrives as an index
line, and the body is pulled with `skill_view` or the `recall` tool. The rebuttal slice was assembled
on every send and read by nobody, and the verdict depth belonged to a moderator that no longer
exists, so both are deleted — one budget (`notebookSliceChars`), one retrieval per send. The budget
can still clip a block; the helper reports the elided characters instead of trimming silently.

`src/hooks/analysisPipeline/memoryContext.ts` › `assemblePipelineMemoryContext` builds notebook
slices without opting into injection recording. Assembly alone does not prove delivery. The verdict
"evidence pack" and run-contract panels that once claimed to show what a moderator was
shown are deleted (2026-11-06): no path ever wrote the fields they read.

### 5. What a decision actually saw

`src/services/learning/MemoryInjectionService.ts` › `recordMemoryInjection` keeps bounded,
per-user telemetry with optional `runId`. Retrieval records only when `recordInjections: true`:
`src/services/agents/botLearning.ts` › `buildBotSharedMemoryContext` opts in, and
`recordBotTurnInjection` records the bot's own memory. The shared-context caller can trim again
after retrieval records its sources, so this is not an exact final-wire transcript.

Retained consumers:

- `src/components/chat/MemoryProvenanceStrip.tsx` › `MemoryProvenanceStrip` reads records by the
  answer's timestamp window, **not** by an exact `sourceRunId` join. It groups paths and can flag a
  skill via `recordHarnessLesson`; this does not change the skill document.
- `src/services/infrastructure/export/exportPreferences.ts` › `exportPreferencesData` sweeps Preferences;
  `RESTORABLE_PREFERENCE_KEY_PREFIXES` retains `memory_injections_v1_` for restore.

`src/utils/reportExport.ts` exports stored `sourceRunId` and `Message.injectedSkills` fields in
training/reasoning exports; it does not read this ledger. Skill credit, outcome grading and
evaluation consumers are removed; the retained telemetry does not certify a skill's effectiveness.

### 6. The scheduled passes

`src/hooks/useLearningHeartbeat.ts` › `useLearningHeartbeat` has two distinct paths:

- **Boot/profile activation:** `settleDueSignals`, `settleRefusedSignals` and `migrateSkillLibrary`.
  The two settle passes also run in the 15-minute sweep; migration does not. It adds missing logical
  paths and strips retired content only from heads carrying `# august:skill-ledger`; it is not a
  universal format validator (`src/services/learning/skills/migrateSkills.ts` › `migrateSkillLibrary`).
- **Every 15 minutes and on return to a visible tab:** `runWeeklyReviewIfDue`,
  `runMonthlyReportIfDue` and `runMemoryHygieneIfDue`, each with its own due-check. Their boot calls
  live separately in `src/hooks/useUserProfileLoader.ts` › `useUserProfileLoader`.

`src/services/learning/memoryHygiene.ts` › `runMemoryHygiene` selects a ready provider and calls
`src/services/learning/MemoryReviewService.ts` › `runNotebookReview`. That model review has its
own index-change/cooldown gate and writes human-facing, retrieval-disabled
`profile/suggestions.md`. Hygiene also logs size pressure; it does not prune, merge or demote
skills. Its retired lifecycle counters are deleted, not zeroed. Skill PROCEDURE bodies
are still written by exactly one pen — `src/services/learning/skills/writeSkill.ts`
› `writeSkillFile` — and the Wave-2 autonomy loops add gated writers beside the
heartbeat: the idle maintenance pass revises ONE **losing** skill per run through that same
pen (duplicate scan + index/version gates still apply) — only when its calibration bucket has
`SKILL_REVISE_MIN_FILLS`+ fills and a negative average result, from its graded failures, and the
model may answer `NO_CHANGE` (`src/services/learning/skillRefinement.ts` › `refineOneSkill`); a skill
with no losing record is never rewritten. The Skills bench flags
losing calibration buckets as tighten/retire evidence (never an autonomous
delete), and the post-mortem bridge writes memory candidates, never skill
bodies. See [app-flow.md](../architecture/app-flow.md) § Memory & Skills lifecycle.

### 7. The indexed memory topology (Meta-RAM)

LOAD reads crisp index files; the verbose detail stays behind pointers. Three
layers, one notebook:

- **MARKET_SCHEMA** — `market-schema/<coin>.md`, one compact index per coin:
  tick/lot units (`src/services/analysis/MarketDataService.ts` › `fetchSymbolUnits`),
  the funding schedule (measured from settlement spacing, the labelled 8h
  convention otherwise), session overlaps, the regime conventions
  (`src/services/market/regimeCore.ts` › `regimeRead` defaults) and the learned
  entry-knowable traps. Built by `src/services/learning/MarketSchemaService.ts` ›
  `buildMarketSchemaContent`, written by `syncMarketSchema`, read by
  `readMarketSchema`. The folder is harness-owned: `writeModelNote` refuses it.
  Unmeasurable facts print as "unverified"/"convention", never as numbers.
- **REGISTRY** — `rules/recurring-mistakes.md`, symptom → pointer rows
  (`src/services/learning/notebook/tradeLessons.ts` › `buildRecurringMistakesContent`);
  the post-mortems stay in the journal rows behind `get_trade_log`.
- **Detail pointers** — the per-coin diary recency window (O-149) and the
  journal rows themselves.

The LOAD seam injects the schema bounded and ahead of the diary:
`src/services/learning/recall/memoryBlocks.ts` › `marketSchemaBlock` (kind
`schema` in `listRetrievedMemorySources`); `recall` pulls it too.

**OFFLOAD** keeps the indexes current without a model call
(`src/services/learning/memoryOffload.ts`):

- **Trade resolution** — `offloadOnTradeResolution` rides the settlement sync
  (`src/services/tracking/settlementLearning.ts` › `syncClosedTradeToNotebook`): the coin's
  schema refreshes its facts and re-derives its traps
  (`src/services/learning/MarketSchemaService.ts` › `learnedSchemaTraps`).
- **Signal resolution + session close** — `runMemoryOffloadIfDue` on the
  heartbeat folds ledger resolutions newer than its stamp into the same
  refresh, and when the UTC session date rolls over it writes ONE bounded
  session-digest diary entry per coin that resolved real trades
  (`src/services/learning/notebook/tradeDiary.ts` › `appendDiaryNote`, deduped
  by a stable id) and refreshes the registry. A fresh thread reads last
  session's structure through the diary window.

**Isolation.** Every real-market write filters `simulated !== true`: the
registry, the profile win rate, Top Lessons, the schema traps and the session
tally are real-only; a paper diary entry is marked `[SIMULATED]` by
`buildDiaryEntry` and never writes a real trap.

### 8. The harness-optimization pass (O-150, Meta-RAM upgrade)

`src/services/selfMod/harnessOptimization.ts` › `runHarnessOptimizationPass`
consolidates evidence in three deterministic map-reduce steps —
`summarizeResolutions` (per trade), `diagnoseSessions` (per UTC session),
`consolidateDiagnoses` (cross-session) — and stages AT MOST ONE trader-gated
proposal at the N ≥ 2 floor. Beyond the placement kinds it can indict the
memory policy itself: `regime-trap`, `schema-gap` (the pass backfills the
missing schemas as notebook maintenance) and `recipe-blindspot` (a LOAD recipe
hitting materially below the window base rate, from the E-5 attribution).
Every revision is one appended rule to `analysis.risk_rules`, and the desk
seat resolves that block through the override store
(`src/services/trade/chatSurface/surfacePrompt.ts` › `surfacePromptWith`), so an approved
revision steers the live turn.

Every approved revision enters a **ranked parent pool** with its measured
holdout delta; `rankParents` orders by delta and `rollbackToParent` is the
trader's one tap back to the best prior parent — ledgered with the previous
text, actor `owner`. The card (`src/components/journal/HarnessOptimizationCard.tsx`)
prints the diagnosis strip, the evidence and the pool. `check:contracts` pins
the floors, the one-writer gate, the rollback rail and the runtime loop.

### 9. Graded cases, the desk review and shadow rules

The desk learns from **every decision it makes**, not only from logged trades — the trader never
has to log anything for the loop to run.

- **Record.** Three stores feed one case book: signals the resolver settled, skips
  (`decline_trade`, stamped with regime, session and the skill read) and the scheduled scanner's
  picks. `src/services/learning/caseBook/gradedCases.ts` › `readAllCases` folds them into `TradeCase`s, each
  with a situation (`caseSituationKey`: `dir · regime · session[ · playbook]`).
- **Grade.** In code, on the heartbeat. A skip is graded 12h later on the tape
  (`src/services/learning/declineGrading.ts` › `gradeDueDeclines`): bracketed skips through the
  same `resolveSignal` as real calls, level-less skips on the directional move. A skipped winner
  is a cost.
- **Recall.** The first `emit_signal` / `present_trade` per coin+direction in a turn is HELD when
  3+ similar graded cases or an adopted desk rule exist
  (`src/services/analysis/DeskToolsService.ts` › `recallHoldFor`); the seat reads its record and
  re-issues the call, revises it, or declines.
- **Review.** `src/services/learning/deskReview/runDeskLearning.ts` › `runDeskLearningPass` runs a model review
  daily (20h + 3 new graded cases) and weekly (6.5 days + 8 cases), on the autonomy budget. The
  model reads the situation table and new cases and returns a note, up to 3 lessons and 1–2 rules.
  Code drops any lesson or rule whose situation is not a table row and takes counts from the
  table, never from the reply. `deskKnowledgeBlock` rides every desk turn's context.
- **Shadow test.** A proposed rule starts in shadow and is graded **forward**
  (`src/services/learning/deskReview/gradeDeskRules.ts` › `gradeDeskRule`). When the cases carry an R, a skip
  rule is adopted when the 95% t-bound on mean R is below 0 over 8+ cases and a take rule when it
  is above 0 (`meanRBounds`) — expectancy, so a 40% hitter at +2R is not switched off. Cases
  without an R fall back to the Wilson hit-rate bound (skip under 0.45, take over 0.55). A rule
  is retired when refuted, untested in 30 days, inconclusive at 60, or when the post-adoption
  evidence flips. The trader retires one in chat through `desk_rules`. Adopted rules
  are context, never a veto.

**Measuring it.** `npm run bench:learning` replays the recall hold and the review's lessons on
past data with the model's own graded record, as-of each decision
(`src/services/learning/recallBenchmarkCore.ts` › `recordAsOf`, `planHold`); the hold threshold,
message head and review prompt are the ones the desk ships (`src/services/learning/caseBook/recallHold.ts` ›
`RECALL_HOLD_MIN_CASES`, `recallHoldHead`; `src/services/learning/deskReview/reviewPacket.ts` ›
`REVIEW_SYSTEM`). `npm run bench:harness` measures the record's information and the shadow test
without a key. Every line is in [benchmarks.md](../engineering/benchmarks.md).

The memory this leaves has three layers: **about you** (profile memory rows and `USER.md`),
**market knowledge** (lessons and rules from graded cases — `MEMORY.md` no longer carries market
lessons), and **procedures** (skills, revised only on a losing record).

## What is closed, and what is not

| leg | state |
|---|---|
| settle → notebook writes | closed |
| settlement → post-mortem | separate reflection and tracker-diagnosis paths; neither drafts skills |
| skill → library | document writes/imports, lexical duplicate refusals and named merge deletions; limits above |
| retrieval → injection ledger | opt-in bot telemetry, not universal send coverage |
| provenance (what a decision saw) | retained time-window UI and backups; no skill-credit arithmetic |
| **tracked position → diagnosis** | signals and tracked journal plans have tape outcomes and structured diagnosis; no human click is required to mint evidence, and no skill is minted |
| **the loop's evidence base** | price outcomes, not exchange fills; the app places no trades |
| **insight consolidation** | **deleted with the frozen store** — the top-level `insightKnowledgeBase` is gone; its entries migrated into the notebook's `distilled/` folder, which has its own distill path |
| **cheap-to-expensive retrieval** | index and explicit body reads exist; delivery and final-wire coverage must be assessed per caller |
| **indexed memory (Meta-RAM)** | MARKET_SCHEMA + REGISTRY + detail pointers; OFFLOAD on trade resolution and session close; simulated isolation across every real-market write |
| **decision → graded case → review → rule** | every signal, skip and scanner pick is graded in code; a model review writes lessons and shadow rules; adoption and retirement are by forward evidence |
| **harness optimization** | 3-step map-reduce, one trader-gated proposal per pass, holdout grading + ranked parent-pool rollback; the revised block reaches the desk seat |

The current learning priority is signal accuracy and diagnosis, not removing a human settlement
click or restoring skill lifecycle machinery. See [focus.md](../product/focus.md).
