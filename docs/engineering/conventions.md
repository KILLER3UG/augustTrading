# Conventions

Code style and the single-source modules. Read this before adding a second implementation of
something that already exists.

## TypeScript

- `strict: true`; every function has a return type.
- Interfaces for object shapes, unions for simple string constants.
- zod schemas in `schemas/` for AI-boundary validation; lenient coercion and semantic fixups live in
  `schemas/tradeAnalysis.ts`.
- Import types from `types/`; do not redefine a common type locally.

## Imports

```ts
// 1. React & UI libraries
import React, { useState, useEffect } from 'react';

// 2. Internal types
import { Message, TradeAnalysis } from './types';

// 3. Services (alphabetical)
import * as dbService from './services/dbService';

// 4. Components (alphabetical)
import { TradeView } from './components/trade/TradeView';

// 5. Utilities (alphabetical)
import { sanitizeAIResponse } from './utils/sanitizers';
```

App code lives under `src/`. `shared/` stays at the repository root because the Vite dev proxy
(Node `require`) and the bundled renderer both import it.

## Components and state

- Functional components with hooks; `interface ComponentProps { … }`.
- Extract complex logic into hooks (`src/hooks/`) or services.
- `React.memo` only where a render cost is measured, not by habit.
- `useCallback` for handlers passed down, `useMemo` for expensive computation, refs for non-render
  values.

## Persistence

- Preferences (`@capacitor/preferences`, localStorage fallback) for settings and keys.
- SQLite via Capacitor on native; IndexedDB on web, through `SqliteService`.
- Back up before a major data operation (`BackupService`).
- The desktop stores chats and the notebook in files under `userData`, not in the 5 MiB web quota.
  Do not add a new large store to Preferences.

## Errors

- Wrap async work in try/catch and log with context; return a fallback only where the failure is
  genuinely non-critical.
- Provider errors are mapped to user-safe messages in `GenericProviderService`
  (`toFriendlyProviderError`). Never surface a raw API error body.
- Never swallow a notebook write. `MemoryFilesService.getNotebookWriteFailure()` is the one place
  that knows a write never reached disk; every caller that catches-and-logs turns memory loss into
  an invisible state.

## Naming

- Components PascalCase; functions/variables camelCase; constants UPPER_SNAKE_CASE.
- Files: camelCase for services/utils, PascalCase for components.
- A label names the function. Ids and testids are not copy — they stay stable when a label changes.

## Comments

A comment tells the next reader something the code cannot. Most lines need none.

- **Say what is true now**, in plain words and one to three lines. A file header may be longer.
- **Write one for:** a reason that is not obvious, a trap ("flush before settling, or the row stays on
  thinking"), a unit or a range, and what an exported name promises its callers.
- **Leave out history.** No "used to", "previously", "is gone", audit numbers, batch or phase names, or
  dates. Git and `CHANGELOG.md` hold those. A bug that could come back is a rule: state the rule.
- **Do not repeat the code.** If a comment names the next line's action, delete it or rename the variable.
- **Delete a comment with the code it described.**
- **A comment that needs a heading inside a function** usually marks a function to extract.

## Performance

- Lazy-load heavy components with `React.lazy()` + `SurfaceSkeleton`, never `fallback={null}`.
- Virtualize long lists (`react-virtuoso`).
- Monte Carlo runs in a Web Worker with a synchronous fallback (`src/services/analysis/MonteCarloService.ts` › `runSimulationAsync`, `runSimulation`).
- There is no generic AI-response cache. Do not assume one exists.
- Desk-tool results are cached within a run (`TOOL_CACHE_TTL_MS`); the clear lives at the one choke
  point every tool turn passes (`streamChatWithDeskTools`), not at each caller.

## Security

- Never commit API keys. Keys are configured in-app and encrypted at rest on desktop via
  `safeStorage`.
- Sanitize AI responses before rendering (`sanitizeAIResponse`, `sanitizeTradeAnalysis`).
- Validate external data at the boundary with zod.
- The renderer is privileged by its preload bridge: validate the sender frame on IPC handlers.

## Canonical single-source modules

A second implementation is how numbers drift apart. When you need one of these, use the module.

| Module | Owns | Rule |
|---|---|---|
| `services/trade/replyPlausibility.ts` | the check on a PROSE answer's numbers (direction, geometry, distance from the mark, bare confidence) | it judges geometry through `utils/riskReward`, never its own formula; it adds a notice and never edits the answer |
| `services/trade/symbolMark.ts` › `liveMarkForSymbol` | the live mark for ONE symbol: the chart's mark only when the chart shows that symbol, else its fresh stream frame, else null | a card, guard or check about a plan asks by the PLAN's symbol; a null mark makes the check unverified, it never borrows the viewed coin's price. Desk tools ask through `services/analysis/deskTools/internal.ts` › `liveMarkForSymbolOf`; `emit_signal` then tries the coin's own REST mark and otherwise records the reference price as unknown |
| `services/signals/baselineLane.ts` › `resolveLongLane` | the one grading path for a fixed rule lane (the SMA20 baseline, `candidateLanes`) | a new lane supplies entry bars only; the bracket, the resolver and the costs stay here |
| `utils/riskReward.ts` | the **planned** R:R (nearest target ÷ stop) | the realized ratio in `outcomeEngine.ts` (`realizedRFromPrices`) is a different question on purpose |
| `utils/devLog.ts` › `devLog` | the one dev-only trace line: prints under the Vite dev server, folds away in a production build | `eslint.config.js` bans a raw `console.log` in `src/`; `console.warn` / `console.error` stay direct, because a fault must surface in every build |
| `utils/relativeTime.ts` | "how long ago": one subtraction (`ageMinutes`), one ladder, named presets (`agoLabel`, `shortAgeLabel`, `floorAgoLabel`, `floorShortAgeLabel`, `healthLabel`, …) | a surface that needs a new shape adds a preset here; never write a local `Xm ago` — `utils/timezone.ts` owns absolute stamps |
| `utils/formatters.ts` + `utils/riskReward.ts` | display numbers: `fmtPrice`, `fmtPercent`, `formatDist` (signed percent from a reference price), `fmtUsd`, `fmtCompactCount`, `fmtBytes`; R as `fmtRiskReward` / `fmtRMultiple` / `fmtSignedR` | a component that rounds inline is a second implementation; precision is the call site's argument, the shape is the module's |
| `utils/isRecord.ts` + `services/providers/providerWireShapes.ts` | narrowing untyped JSON (`isRecord`, `oneOf`), and the provider wire body / stream-event shapes | lint allows zero `any`: read model output, stored rows and thrown values as `unknown` and narrow through `isRecord`; a provider reader types its JSON with a wire shape, never a local copy of one |
| `utils/runStatus.ts` | the run-status vocabulary: one colour + word per state, error classification, the error-text sanitizer | never hardcode a status colour in a component: emerald/rose reach the chrome only as `TONE` roles, and `check:palette` fails a raw step; a new shade is a new role |
| `utils/turnStatus.ts` + `utils/toolKinds.ts` | what a turn is DOING, and the vocabulary the desk's tools are named in | `parseToolLine` is the ONE reader of the digest grammar; `pairToolRows` is the ONE pairing of a call with its result — one paired row is one call. The map is keyed by the tool's human label; a new tool needs its label in the same change, checked against the desk service's tool list. An unknown tool keeps its own label — never guess a verb. |
| `components/shared/toolKindIcons.tsx` | the one mark per kind | beside the vocabulary it belongs to; a kind with two spellings is two kinds |
| `components/ui/SurfaceTitle.tsx` + `SectionLabel.tsx` + `Button.tsx` | a surface's heading, a section's micro-caps label, and the text button (`primary`/`secondary`/`ghost`/`danger`, `sm`/`md`, both ≥24px) | layout and spacing are the caller's `className`; a new look is a new variant here, never a hand-rolled class string |
| `components/shared/rovingKeys.ts` | the keyboard contract of a composite role (tablist, radiogroup, menu): arrows, Home/End, Enter/Space, contained Escape, one tab stop | a new `role="tablist"`/`radiogroup`/`menu` takes `rovingKeyDown`; a role that handles no key is a promise the app breaks |
| `components/shared/Disclosure.tsx` | the one expandable panel, a native `<details>` | it owns the shape only; summary, body, classes and ref are the caller's |
| `utils/motion.ts` + `hooks/useFlipList.ts` | motion played from script, and the one FLIP for re-ordering lists | `playMotion` is the only way to call the Web Animations API — it checks `prefers-reduced-motion` and `body.motion-reduced` first, which a direct `el.animate` bypasses; a list that re-sorts marks rows with `data-flip-key` and calls `useFlipList`, never a second measure-and-slide |
| `utils/revealPacing.ts` | how fast streamed text appears: base step, eased backlog catch-up, whole-word snap | `useLetterReveal` owns the timer and safety rules, this owns the pace; never re-add a per-component step |
| `components/modals/ImageViewerModal.tsx` | the one full-detail reader: `aria-modal`, Escape, backdrop | view-only on purpose — a reader that also edits is two editors |
| `components/shared/JumpToLatestFab.tsx` | the one way back to the newest row | both conversation homes mount it; `JUMP_AWAY_PX` is the one follow distance; while a turn runs it is an indeterminate ring, never a made-up percentage |
| `components/shared/ModelMenu.tsx` | the one model menu | `ModelChip` and `ModelPicker` mount it; a new picker takes the panel, it does not grow a second flyout |
| `components/shared/effortScale.ts` + `effortDial.ts` | the thinking-tier ladder and the record of whether a dial is on screen | `Ctrl/Cmd+Shift+E` asks `effortDialUp()` before writing; no panel/bot turn renders a dial, so they must not answer the key; the hint printed beside `EFFORT` is the string the handler binds |
| `types/provider.ts` | `ReasoningEffort`, `WireAuditEntry`, the wire vocabulary | `services/providers/reasoningControls.ts` owns the schedule and resolution and re-exports the type; resolve the tier **once** (`resolveComposerEffort`) and carry it out on the outcome |
| `utils/finishReason.ts` | the four providers' stop signals → one `FinishReason` | read the truncation tally with `peekTruncations()`; never re-derive it from a missing regex match |
| `utils/contextWindow.ts` + `services/providers/contextCompact.ts` | the model's window and the compaction that respects it | resolve with `resolveContextWindow()` (override → a provider-stated limit → `/models` → the 1,000,000 default); size history with `compactForWire()`; the transport retries once on a context-length rejection. Do not add a smaller default to "fix" an overflow |
| `shared/providerRequestPolicy.cjs`, `claudeRequestPolicy.cjs`, `anthropicMessages.cjs` | provider URL host policy; which Claude model takes which thinking, effort and temperature; the Anthropic message and tool shape | imported by the renderer and the Vite dev proxy; the desktop's Rust port (`crates/august-core/src/policy.rs`, `anthropic_messages.rs`) mirrors it — one policy, three transports |
| `utils/harnessMarks.ts` | the one voice for text this app withholds from a model: `DATA_UNAVAILABLE`, clipping notes, the spill receipt, the fence legend | never hand-write a marker or describe one in a prompt |
| `utils/composePrompt.ts` + `constants/promptRegistry.ts` | prompt layering | the harness contract appears exactly once |
| `constants/prompts/tradingKernel.ts` | the ONE live kernel (Desk and Chat), its trust order, the app-mark line, the confidence line and the static tool guide | a tag the trust order names must have a producer, and a tool a prompt names must exist and not be a retired alias (`tests/promptStructure.test.ts`); static guidance goes HERE (cached prefix), never into the per-turn context. The turn itself is laid out facts → evidence → directives (`chatTurnRunner`, `chatSurfaceTurn`): a new block joins the tier it belongs to, and a new directive goes last, next to the question. The token caps in `tests/v18Wave1CoreAndPrompts.test.ts` are not raised to fit a line — tighten the wording instead |
| `utils/confidenceLadder.ts` | the probability ladder (High/Medium/Low cut-offs) | the parser, the gate's re-tier, the plan's anchors (`proposedTrade.probabilityForConfidence`) and both prompts read it; a word's anchor must sit inside its own band |
| `services/trade/chartIndicators.ts` | SMA/EMA/RSI/ATR/Bollinger/MACD/TSI/VWAP series — the numbers the chart draws | a consumer wraps it for its own shape (`regimeCore.atrSeries`, `setupScan.rsiSeries`, `taLibrary.emaOf` → `emaFromSeries`); it never re-derives the arithmetic. Every EMA is SMA-seeded. Migrations carry a parity pin before the old copy goes (O-150) |
| `services/trade/tradePlanLevels.ts` › `planValidityMs` | how long a presented plan's entry stays valid | stamped once at arm by `levelWatchService`; a re-arm keeps the deadline. The fill record (`readPlanFills`, `planFillStats`) counts expired no-fills, so a fill rate is never read off triggered plans alone |
| `utils/memoryBudget.ts` | the notebook's soft/trigger/hard caps and the tier classifier | pressure REFUSES growth (new files at the trigger, model notes at the hard cap); it never evicts — do not add an eviction rule without proving which bytes are regenerable |
| `services/learning/SkillFileService.ts` | the one skill store: a folder (`<slug>/SKILL.md` + role dirs), a minimal `name` + `description` frontmatter, and one write path (head **and** support files) | the app never rewrites a skill's prose **on its own** — the one exception is `services/learning/SkillFormatService.ts`, which does it at the trader's explicit request, with a model the trader picked, and still through this write path (so the version token and the duplicate scan apply); `nearDuplicates` runs on creates **and** updates, by containment not Jaccard, and the refusal names the skill to merge; an update needs the `ifVersion` that was read; a merge deletes only what the writer names in `supersedes` and carries the absorbed folder's files to the survivor. Do not add a status, approval or win/loss key back into the file. The store stays permissive on create and update — the format gate lives in the editor (create) and at **load**: `buildSkillsIndexForPrompt` (`services/trade/tradeChatContext.ts`) drops any row carrying `formatIssues` and logs the slug and the missing headings, because a note is not procedure and the next read is not built on one; the desk `skill_index` keeps the row **with** its reasons, since a writer that cannot see a skill cannot repair it, and the dock marks it `out of format`. The SAME gate covers every other path that hands a skill to the model: `rankedMatchedSkills` (recall pushes the top match's **full body**), `scan_setups` (it points the model at skills by keyword), the seat's memory hints (they point the model at skills by task match), and the turn's `injectedSkills` record reads `usableSkillRows` — defined once in `SkillFileService`, next to `skillIndexRows` — so it cannot name a skill the prompt did not carry. A NEW pointer goes through `usableSkillRows` too; a pointer at an out-of-format skill is the bug b194652c existed to close. `skill_view` stays open — it is the repair path — but an out-of-format body arrives with a banner naming the missing headings. A skill's line endings are folded to LF whenever a write stores new bytes (create, update, import) — a textarea hands back CRLF, and endings are not prose; an update that changes nothing rewrites nothing |
| `MemoryFilesService.getNotebookWriteFailure()` | the only record that a notebook write never reached disk | `persist` records, rethrows, and clears on the next success — never add a swallow-and-continue |
| `utils/messageVersions.ts` | the one arithmetic of reverting/versioning a transcript | a conversation has two homes (`StoredChatEntry` and `Message`) that do not share field names; this module owns the counting and list surgery and each host adapts to `TurnSnapshot`. `splitAt` RETURNS the tail — ignoring the second half deletes the trader's turns. A revert changes the transcript and nothing else; say how many side effects a parked tail made |
| `services/learning/caseBook.ts` + `deskRules.ts` + `deskReview.ts` | the graded case (`TradeCase`), the ONE situation key (`caseSituationKey`), recall, the desk's shadow-tested rules and its self-review | every reader of "what happened last time" goes through `readAllCases`; a rule or lesson names a `caseSituationKey` row or it is dropped; adoption and retirement are decided by `gradeDeskRule`, never by the model or a prompt. Not the same store as `candidateRuleLoop`'s trader-confirmed `ActiveTradingRule` — those are trade-review lessons with a TTL |
| `services/learning/featureUsage.ts` | local counters for features judged by use (next-step strip, triggers, tasks, the two commit holds) and the keep/cut lines (`usageReport`) | a new harness feature that the trader uses rather than reads gets a `UsageEvent` and a `usageReport` row with a line declared before any data; counters never leave the device except in the trader's backup |
| `services/learning/harnessBenchCore.ts` + `recallBenchmarkCore.ts` | the pure halves of `bench:harness` and `bench:learning` | a benchmark replays INPUTS through the shipped decision code (`caseSimilarity`, `gradeDeskRule`, `stepTrigger`, `compactMessages`); it never re-implements one. A record is as-of: only cases resolved before the decision |
| `services/trade/triggerCore.ts` + `triggerService.ts` | the trader's standing "whenever X, do Y" rules: the condition vocabulary, edge-only stepping, the 15s clock and the wake | a watch fires once (`watchService`); a standing rule repeats — never a second repeating-watch store. A new condition is a `TriggerCondition` variant with its own `stepTrigger` case and a first-look-records-only test |
| `services/trade/backgroundTasks.ts` | hand-off jobs the background seat checks until done or deadline | each check honours `backgroundCallRefusal`; the result goes back through `chatStore.queueHarnessSignal`, never a direct transcript write |
| `services/trade/nextStepsCore.ts` + `components/trade/panels/NextStepStrip.tsx` | the end-of-turn decision strip (`suggest_next`) | two button kinds only — `reply` and `watch`; a new kind must be deterministic and must not place, size or log a trade |
| `ExportService.RAW_LOCAL_STORAGE_PREFIXES` | the key namespaces whose owners talk to `localStorage` directly | on web that IS the Preferences fallback; on native they are different places. A new raw store must be added or it silently leaves no backup on mobile. Do not widen it "for safety" — the WebView origin quota is shared |
| `services/infrastructure/agentBridgeCore.ts` + `agentBridgeService.ts` | what an external agent may call, and the one path its calls take | the scope is stamped by main from the trader's config, never the agent's; every call goes through `executeDeskTools` with the desk's own holds — a second executor or a bridge-only tool is how an agent gets around a rule the desk enforces. The one exception is `settings_read` / `settings_update` (`services/infrastructure/agentSettings.ts`), bridge-only by owner ruling so August's own seat still cannot raise its paper caps; a real-trade limit goes through `propose_risk_change` there too |

## Two idioms that look like mistakes

**Writing a ref during render is deliberate.** `ref.current = value` on its own line inside a
component body exists because an effect runs too late: a hook called later in the same render, or a
callback that fires before the next effect pass, must already see the new value. Two rules make it
safe: never write a ref from props mid-transition (derived from committed state or `sessionStorage`
only), and two writers to one ref sometimes correct — `App.tsx`'s `activeUsernameRef` is written
twice on purpose, each writer serving a different set of readers.

**A conversation keeps every turn** (owner ruling, 2026-10-27). The 200-message trim, the dock's
60-entry cap and the 4,000-character cut on stored reasoning are gone. What remains is `MAX_SESSIONS`
(a bound on how many chats) and `MAX_STORED_CHARS` (this store IS `localStorage` on web). Do not
re-add a content cap to "fix" save latency.

**An AI row is claimed by identity, never by provider+model.** `Message.botId` is stamped by the
writers that answer as a bot. `deskThread` drops only rows a bot positively owns; `threadForProvider`
falls back to provider+model for pre-stamp history but excludes a different bot's rows. A
model-shaped claim deleted the trader's own answers once — do not reintroduce it.

## Providers

There are no hardcoded provider/model constants. Providers are configured at runtime
(Settings → AI setup), stored in Preferences (`provider_configs_v1`, encrypted at rest on desktop),
and every AI call goes through `GenericProviderService` (chat_completions / messages / responses /
google; retry and timeout built in) or `GenericAnalysisService` (analysis, vision, memory).

- `ProviderConfig.id` is a string; `AIProvider` is only a legacy const of built-in ids.
- Resolve providers through `utils/providerUtils.ts` and `ProviderConfigService.getReadyProviders`.
- Analysis/journal rows carry `modelsUsed: Record<providerId, modelId>`; legacy per-provider fields
  are read-only fallbacks.
