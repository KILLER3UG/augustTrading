# The system map

**The complete flow of the running app: boot → shell → a message → the analysis turn → the
learning loop → persistence.** Every node is cited by symbol (`path` › `symbol`), and
`npm run check:docs` verifies each one still exists. Line numbers are deliberately absent — they
rot on the next edit.

Companion docs: [learning-loop.md](learning-loop.md) (the memory loop in depth),
[../product/ux/surfaces.md](../product/ux/surfaces.md) (what each surface is), and
[../engineering/conventions.md](../engineering/conventions.md) (the modules these nodes name).

**How to read it:** sections A–H are the map. The mermaid diagrams show the shape; the prose
carries the invariants. A dotted node exists in the code but is never mounted by the running app.

---

## A · Boot → shell → a surface

```mermaid
flowchart TD
    H["index.html"] --> I["index.tsx — error handlers first"]
    I --> S["StrictMode › ErrorBoundary › ToastProvider › App (src/index.tsx)"]
    S --> SP["splash leaves #root src/index.tsx — scripts/boot-probe.cjs waits for it gone"]
    SP --> APP["src/App.tsx — surfaces render from App's return down"]
    APP --> AW["App only wires: each concern is a hook in src/hooks/ (useActiveModelConfigs, useDeskNavigation, useCommandBar, useRunAnalysisFromChat, useAppEventRoutes …) or beside its shell piece in src/components/shell/ (useNavRail, useAppShortcuts, useGroupRooms, AppOverlays, SearchDrawer) and src/components/settings/useSettingsModalRoute.ts"]
    APP --> US["useSurface src/hooks/useSurface.ts key, valid set"]
    US --> UR["useSurfaceRouter src/hooks/useSurfaceRouter.ts openJournal, hash read, serialize"]
    UR --> HASH["src/utils/appHash.ts — hash and state stay equal"]
    APP --> HD["Header content bar — rendered by SurfaceOutlet for the workspace routes src/components/shell/SurfaceOutlet.tsx"]
    APP --> SR["ShellRail src/components/shell/ShellRail.tsx — the Desk|Chat pill + collapse, the conversation column, the account row"]
    APP --> SO["SurfaceOutlet src/components/shell/SurfaceOutlet.tsx — the workspace switch: trade and agents are ONE page (chart + Chart AI dock)"]
    APP --> SG["SignalCard src/components/trade/SignalCard.tsx — the dock's decision card"]
    APP --> CG["ConversationGroups src/components/shell/ConversationGroups.tsx — the rail's conversation list"]
    SR --> T["Analyze · trade-view · src/App.tsx"]
    SR --> J["Journal · journal-view · src/App.tsx"]
    SR --> C["Agents · the same workspace · src/App.tsx"]
    SR --> K["Learning · learn-view · src/App.tsx"]
    K -.-> AP["NO Approvals tab (removed 2026-11-03) — the queues auto-apply; the memory corrections log is Settings → Memory"]
    NR["NavRail — DELETED (only the shell-chrome consts src/components/shell/shellChrome.tsx remain), NEVER rendered (see correction 5); its AccountRow export IS, src/components/shell/shellChrome.tsx; NAV_RAIL_AUTO_COLLAPSE_PX and NAV_RAIL_EXPANDED_PX are live too"]:::dead
    SM["SurfaceMenuList — DELETED 2026-11-03 with the old four-tab bar"]:::dead
    classDef dead stroke-dasharray: 5 5,opacity:.5
```

Stored surface values `'chat'`, `'boards'`, `'skills'` all migrate to `'trade'`
([`src/hooks/useSurface.ts` › `useSurface`](../../src/hooks/useSurface.ts)). There is no `main.tsx`.

---

## B · One message — two chat homes, ONE turn executor

```mermaid
flowchart TD
    subgraph CHAT["The workspace composer (the Chart AI dock, src/components/trade/TradeChatPanel.tsx)"]
        CB["composer textarea — src/components/trade/panels/ChatComposer.tsx ref, Enter"] --> D1{"send() branches on the SESSION kind (solo / panel / room / bot)"}
        D1 -->|a bot session| BOT["the dock's bot turn src/services/trade/chatTurnRunner.ts — the roster persona answers in its own session"]
        D1 -->|solo| AN["onRunAnalysis src/components/trade/TradeView.tsx → src/hooks/useRunAnalysisFromChat.ts handleRunAnalysisFromChat"]
    end
    subgraph DOCK["Chart AI dock — inside Trade, src/components/trade/TradeView.tsx"]
        DC["src/components/trade/panels/ChatComposer.tsx "] --> D2{"chatTurnRunner.send src/services/trade/chatTurnRunner.ts — branches on seats"}
        D2 -->|solo| SO["runSeatTurn — src/services/trade/chatTurn/seatTurn.ts"]
        D2 -->|panel, 2+ seats| PN["per-seat src/services/trade/chatTurn/panelRoom.ts + createPanelMailbox + planPanelTurn"]
        D2 -->|Full analysis button| FA["runFullAnalysis src/components/trade/TradeChatPanel.tsx → the SAME src/hooks/useRunAnalysisFromChat.ts wrapper — it holds the session run slot and writes no row; in a bot chat the bot answers instead, through runSeatTurn"]
    end
    SO --> TT["runToolTurn — src/services/trade/toolTurn.ts"]
    PN --> TT
    TT --> SCDT["streamChatWithDeskTools — src/services/trade/toolTurn.ts → DeskToolsService"]
    BOT --> TR["streamQuickResponse — GenericAnalysisService.ts (bots stay chat-only)"]
    AN --> HSM["handleSendMessage — src/hooks/useAnalysisPipeline.ts"]
    FA --> HSM
    HSM --> D3{"the debate branch is GONE (19): a send answers through the tool turn src/hooks/useAnalysisPipeline.ts. the ensemble mode and the seat roster it fed were deleted by owner ruling (2026-10-19); the scheduler's own arm was deleted on 2026-10-24"}
    D3 -->|true| ENS["ensemble branch — section C (ENGINE DELETED; the branch answers with ONE tool turn and no longer refuses over seats)"]
    D3 -->|false: the desk else-arm src/hooks/useAnalysisPipeline.ts| SPLIT{"a bot thread? "}
    SPLIT -->|yes| TR
    SPLIT -->|no — the desk, with its tools| CST["runChatSurfaceTurn — src/services/trade/chatSurfaceTurn.ts, tools from CHAT_SURFACE_TOOLS , prompt chatSurfaceSystemPrompt "]
    CST --> TT
    TR --> LW["live writer — applyCasualStreamUpdate src/hooks/analysisPipeline/streamThrottlers.ts, peel per frame; flush BEFORE the settle write useAnalysisPipeline.ts"]
    CST --> LW
    ENS --> MERGE
    LW --> MERGE["entriesForSession — src/services/trade/chatThread.ts, parameter literally named canonical "]
    SCDT --> PT["present_trade → runPresentTrade src/services/trade/presentTradeTool.ts → the row's card, in EITHER home"]
```

The dock's system prompt is assembled by `systemPromptFor`
([`src/components/trade/TradeChatPanel.tsx` › `TradeChatPanel`](../../src/components/trade/TradeChatPanel.tsx)) from
`TRADE_CHAT_SYSTEM_PROMPT` + skills index + strategies + profile memory + persona.
The Agents surface's prompt is its own now (stage 20s): `chatSurfaceSystemPrompt`
([`src/services/trade/chatSurface/surfacePrompt.ts` › `surfacePromptWith`](../../src/services/trade/chatSurface/surfacePrompt.ts))
leads with `CHAT_SURFACE_SYSTEM_PROMPT`
([`src/constants/prompts/chatPrompts.ts` › `CHAT_SURFACE_SYSTEM_PROMPT`](../../src/constants/prompts/chatPrompts.ts)) — which is
`CASUAL_CHAT_SYSTEM_PROMPT` with a calling mandate and an explicit "no chart
here" bolted on, so the output discipline that fixed the
"Here's a thinking process:" replies survives — then appends the skills index,
the active strategy plans and the profile memory index, each read FRESH per turn
the way the dock reads them. Its skills heading says *what the trader asks
about*, not *this chart*: `buildSkillsIndexForPrompt` took a `where` argument so
the dock's default stays byte-identical. The slugs that actually travelled are
recorded on the row (`Message.injectedSkills`, `src/types/message.ts › Message`), bounded
to the 30 the index prints — a row naming skills the model never saw would be an
audit defect, not an audit trail.

**One entry, both homes.** `handleRunAnalysisFromChat` (`src/hooks/useRunAnalysisFromChat.ts` ›
`useRunAnalysisFromChat`) is the only analysis wrapper: App passes it to the dock as `onRunAnalysis`
(`src/App.tsx` › `App`), the one workspace both routes render. It was two, and `analysisTurn`
in `src/services/trade/` was deleted (2026-10-17) because a second writer keyed rows with ids no canonical
row could match — that is what made the two homes disagree.

**One executor, two row shapes.** `runToolTurn`
([`src/services/trade/toolTurn.ts` › `runToolTurn`](../../src/services/trade/toolTurn.ts)) owns the stream,
the tool rounds, the abort-before-repair order, the text-protocol strip and the
reasoning peel. The ROW stays with the caller, because the two shapes do not share
those fields: the dock writes a `chatStore` `LiveEntry` (`tools`/`toolIds`), the
Agents surface writes a canonical `Message` (`liveToolEvents`, `toolActions`,
`thoughtProcesses`). That is why the executor takes an event SINK and not a shared
state object — and why the Agents surface stopped answering live-data questions from
the model's training data (stage 20b, `chatSurfaceTurn.ts`).

A desk seat on the Agents surface may call the canvas-free half of the dock's tools
plus `present_trade`; the other seven `CHART_ACTION_TOOL_DEFS` are not offered at
all, because `streamChatWithDeskTools` lists a chart-action definition only when a
caller dispatches it **and** the seat's allow-list names it. Bots are the exception
by ruling: a bot thread keeps the plain transport, and `useBotMailbox` and
`groupRounds` are not on the tool turn (the third name here, `botRoutine`, was the routine
executor and went with the automations on 2026-10-24).

The card a presented plan draws lives on whichever row presented it — the dock's
entry or `Message.proposal` — and the logged/dismissed disposition is one module
map for both ([`src/services/trade/proposalDisposition.ts` › `disposition`](../../src/services/trade/proposalDisposition.ts)),
keyed by the row id `entriesForSession` already shares.
**One thread, GENERATING in both homes.** A turn started on either surface is
visibly running on the other, and switching mid-answer does not restart,
duplicate or hide it.

- Chat → dock: `liveEntryFromMessage` (`src/services/trade/chatThread.ts › liveEntryFromMessage`)
  carries `Message.isStreaming` onto the projected row, so an Agents-surface run
  keeps its activity line, its open work card and its live text after the trader
  hops to the chart. Without that one field the dock showed a FINISHED answer
  that the next token then rewrote under the trader's eyes.
- dock → Chat: `startEntryMirror`
  ([`src/services/trade/chatTurnMirror.ts` › `startEntryMirror`](../../src/services/trade/chatTurnMirror.ts)) copies the
  dock's live entry into the conversation under the SAME id the pane is already
  painting, throttled on a TIMER and flushed on stop. Never
  `requestAnimationFrame`: the generating surface is the one that is HIDDEN
  while the trader reads the other, and a rAF writer fires zero times there —
  the same defect `FadingText` records.
- The thread exists before the first write. A solo dock turn resolves its
  conversation at send (`turnConversationId`, `src/services/trade/chatTurnRunner.ts › createChatTurnRunner`)
  through `ensureDockTurnConversation` (`src/hooks/useDockConversationSync.ts › useDockConversationSync`), handed to the runner as
  `onSyncConversation`, which adopts the unused blank conversation or mints one
  and makes it active — a session that never had a thread used to keep its
  transcript entirely to itself.
- Either way the composer never lies about busy. The dock registers its controller under the
  CONVERSATION id as well as its session id, `cancelRunAt`
  (`src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`) falls back to that registry when it owns
  no pipeline run, and the dock folds `snap.conversationRunning` into its
  busy flag (`src/components/trade/TradeChatPanel.tsx › TradeChatPanel`) so the composer never
  offers Send over an answer that is arriving.


### B.1 The row, the work, the wire and the control

The two homes render one conversation furniture. `ChatTranscriptList` is the one
transcript row list — the workspace merge left one desk, so the dock's list is the
only one — and it mounts
`ChatWorkTimeline`, which draws the work as one expandable line plus rows:
`AnalyzedRow` is the live activity line (`turnActivityLabel`) and the settled
command count — `Ran N commands`, counted by `pairToolRows` so the headline and
the rows beneath it cannot disagree about how many calls the turn ran —
`ToolActivityRow`/`pairToolRows` renders one paired call→result row per call
(never two lines per call), and `Disclosure` is
the ONE native `<details>` used by the thinking row, tool output and Settings'
Advanced section. The answer itself is `AnswerBody` — its own
reading role, `font-reading` — while the trader's own bubble stays in the
interface chrome. The role is not a face any more: since the owner's ruling of
2026-10-22 no serif ships, and `--font-reading` and `--font-serif` both resolve
to the UI stack.

The transcript data has two shapes on purpose. `Message.toolEvents` + `toolIds`
are the settled trail and the payload ids for each line; `liveToolEvents` is the
capped, newline-joined live feed a filling bubble shows. The Agents surface writes
the former through `streamChatWithDeskTools`; `liveEntryFromMessage` projects a
Message onto the dock's `LiveEntry` without losing the trail. A failed turn is
not an answer: `ChatFailureRow` renders `Message.error` in both homes, and a
turn's `wireAudit` says what route the transport applied — or why it applied
none — through `WireAuditRow`. `JumpToLatestFab` is the one return control, at
the one `JUMP_AWAY_PX` threshold; it shows an indeterminate ring while a turn
runs, never a percentage.

The model control is likewise one control: `ModelChip`'s trigger names
`Provider · Model · tier`, `ModelMenu` is the one panel (provider, model, effort
slider, stars, free-only, discovery refresh), and `effortScale` is the one
six-stop ladder. `Ctrl/Cmd+Shift+E` steps the active session's tier through
`nextEffortTier`; `effortDial` is the refcount that keeps the chord legal only
while a composer is actually showing the dial. The resolved tier and the wire
audit ride out of the executor on the outcome (`ToolTurnOutcome.effort` /
`wireAudit`) and are recorded on the row (`RunStats.effort`,
`Message.wireAudit`), so the request, the stored entry and the row cannot claim
different facts.

**The wording gate is gone (stage 20c).** `isChartAnalysisRequested` used to test
the prompt for `LIVE MARKET` / `STRATEGY` / `ANALYZE` / `CHART` / `SETUP` — plus the
image and update facts — and `useAnalysisPipeline.ts` branched on it. It was already
a dead decision for a human send: the predicate was ANDed with `runEnsembleEnabled`
and `isEnsembleEnabled` appeared on both sides, so with the toggle on every send
ran the pipeline whatever it said and with it off no wording could make one. The
one route words controlled was the scheduler's, contradicting the flag's own
comment that automations always run the pipeline: the same schedule answered
casually when its prompt read "outlook" and fully when it read "setup". That arm
is gone — the scheduled-automation feature was deleted on 2026-10-24 (section E) —
so the mode alone decides what a human send does, and nothing answers a model
without a person pressing send. Consequences
worth knowing: a screenshot attached to a toggle-off send is still casual chat (it
always was), and the structured verdict,
the levels and the journal row reach a normal send only as TOOLS the seat calls —
which is why 20b and 20b-B had to land first.

**A prose-only "plan" is not a card.** The old prose extractor had zero
production callers and was deleted (Phase 1, 2026-12-06). A plan reaches the
journal only through `present_trade`; prose that describes levels is an answer, not
a decision the app can log.

---

## C · The analysis pipeline, in call order

Stage 19 deleted the debate from this path. What one send actually does now:

```mermaid
flowchart LR
    S1["1 preset packet only — options.presetHybridData src/hooks/useAnalysisPipeline.ts; a seat pulls the tape on demand through its desk tools"] --> S3["3 prompt assembly assemblePipelineMemoryContext src/hooks/useAnalysisPipeline.ts"]
    S3 --> S4["4 one turn: runChatSurfaceTurn src/services/trade/chatSurfaceTurn.ts → executeDeskTool"]
    S4 -->|a seat calls| PT["present_trade → runPresentTrade → plan + gate stamp"]
    PT --> JR["journal row — logTradeWithFeedback useTradeLogging.ts"]
    S4 --> ANS["the answer is the prose beside the card"]
```

### C.1 What the turn does now: context, compaction, retries, transcript

The request is assembled once: the surface's mandate, the persona/skills index,
active strategies, the profile/global/pattern memory slices, the conversation
history and the current line. Before it goes on the wire:

1. `resolveContextWindow` (`src/utils/contextWindow.ts › resolveContextWindow`) picks the window from
   the user override, a provider-stated limit measured from a previous
   rejection, the model's discovered window, or the 1,000,000 default
. `outputTokenBudget` and `promptTokenCeiling` size
   the response and the prompt against that one number.
2. `compactForWire` (`src/services/providers/contextCompact.ts › compactForWire`) fits the array:
   old tool payloads first, then old prose, then whole tool rounds; a
   `tool_calls` block always stays with its replies, and the last user turn is
   pinned by `compactMessages`. The notice says what was cut, including
   `CONTEXT FULL` when nothing could be cut.
3. `runDeskToolLoop` (`src/services/analysis/DeskToolsService.ts › runDeskToolLoop`) bounds the
   turn: at most `MAX_DESK_TOOL_ROUNDS`, each round at
   `DESK_ROUND_MAX_TOKENS` and under `DESK_TURN_BUDGET_MS`;
   `budgetToolContent` clips one result, and `clearDeskToolCache`
 makes the cache per-turn.
4. A round cut off by its own thinking is re-asked once at a stepped-down tier
   (`stepEffortDown`); a turn that produced nothing gets the same step-down.
   `withTruncationWindow` (`src/utils/finishReason.ts › withTruncationWindow`) records the wire's own
   stop signal and `truncationNotice` says the answer may be cut.
5. The transport retries transient failures with backoff, caps each attempt at
   its timeout, and recovers once from a context-length rejection: it reads the
   provider's stated limit, compacts to it, remembers it as measured, and retries
   (`sendChatRequest`/`contextRecoveryMessages`,
   `sendChatRequest` at `src/services/providers/GenericProviderService.ts › sendChatRequest`,
   `contextRecoveryMessages` at `src/services/providers/GenericProviderService.ts › contextRecoveryMessages`, `streamChatRequest` at
   `src/services/providers/GenericProviderService.ts › sendChatTurnOnce`). The provider's real cause chain is what
   `toFriendlyProviderError` preserves; a failed turn becomes
   `Message.error` and a `ChatFailureRow`, not an answer.
6. The wire's per-call decision is `WireAuditEntry` — route, effort, applied and
   reason — collected by `runToolTurn` and rendered by `WireAuditRow`. It is how
   the row distinguishes "the model did not think" from "the model was never
   asked to".

The answer is the prose beside the work card; `present_trade`
(`src/services/trade/presentTradeTool.ts › runPresentTrade`) writes the plan and starts the gate
scan, and the journal write is `logTradeWithFeedback`
(`src/hooks/useTradeLogging.ts › useTradeLogging`). A model that presents a plan without a market
read is still a plan — the Full-analysis notice and the journal guard say so
rather than silently treating the card as checked.

**Stages 2, 5, 6, 7 and 8 of the old list are gone from the call path**: the gate
scan (`GateKeeperService`) — the gate now runs inside `present_trade` (20a2); the
analyst openings and the debate (`conductDebate` / `conductRealDebate`); the
moderator pass; the finalizer (its file and suite are now DELETED); the
pipeline-side Monte Carlo and backtest. The engine FILES are now deleted too: stage 19's second tranche removed
`ensembleService`, `ensembleConsensus`, `debateScience`, `debateResume`,
`provisionalVerdict`, `analysisResultProcessor`, `CompletionNotifications` and
22 more, with their suites — 26 production files gone. The three reachable modules
that still imported debate helpers were cut by INLINING the slice each one used
(`streamThrottlers` keeps only `throttledCasualStream`; the watch follow-up groups
round-1 turns itself; `monthlyReport` computes the log-odds mean itself), so no
displayed number changed. the ensemble flag and the seat roster it fed are gone (owner ruling, 2026-10-19); the
mode fork they switched was already deleted, so there is no switch left to describe, and `Message.debateTurns` stays as a read-only
legacy field for rows written before the cut — the same rule `modelsUsed` follows.



Why the deletion is safe rather than a loss: the thing section C existed to produce
— a grounded verdict with a journal row — is what a tool-bearing turn produces now
(section B). A `TradeAnalysis` row is no longer written by a send, so the journal's
verdict-shaped rows come from `proposal` cards, and the surviving readers were
re-pointed in 20b-B and 20r rather than left reading a field nothing writes.

**The residue is closed, not restated.** With Hybrid Intelligence on, a human send
does not fetch real-time data — the seat calls `get_market_packet` when it needs
the tape. The only packet this path still accepts is one an upstream capture already
fetched (`presetHybridData src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`), and it reaches the
prompt through `freshHybridData` into
`assemblePipelineMemoryContext src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`. The dead
`hybridDataInjection` string — built, then read only by a `devLog` — went with the
scheduled run that was its only producer. It is
never handed to the turn, because the analyst and moderator prompts it used to ride
are the files stage 19 deleted. The packet object does still have one consumer:
`src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline` passes it into
`assemblePipelineMemoryContext` (the packet argument `freshHybridData` at `src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`),
which is where the learning coin and the notebook
slice come from, so dropping the fetch is NOT a byte-preserving cleanup — that is
why it is an owner decision rather than something I removed silently. The loading
state at `src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline` still flips for a send whose result
only the coin picker reads. Separately, there is NO prompt A/B lane anymore: the
dial recorded a per-run label (`'live' | 'control'`) without changing what any
turn was sent — no prompt on the path that answers the trader ever resolved an
override — so the two lanes were byte-identical runs wearing different stamps
(O-140), and the shadow tier that judged prompt edits on those labels measured
noise (O-148). Removed by the owner's ruling (2026-11-17): `beginPromptLane` is
gone, `getPrompt` resolves the trader's edit one way for every caller, and the
corpus fingerprint (`promptCorpusVersion`) is stamped only by the runs that
actually resolve overrides — the post-mortem diagnosis and the settlement
reflection. The journal row a chat turn produces carries no prompt version at
all: stamping a fingerprint that did not shape the answer is worse than
stamping nothing. What is still open, and registered: **no live turn path
resolves an override at all.** The `getPrompt` call sites are the background learners
(settlement reflection, post-mortem diagnosis, the notebook writer, the strategy
summariser, the PDF OCR reader) and `analyzeTradingView`, whose only wrapper has no caller — and the
desk turn that answers this surface calls none, so the pair currently differs in
what it RECORDS, not in what
it SENDS. Wiring it changes the bytes a trader's model sees; deleting the dial
removes a control that has never done what it names. Either is an owner call, and
neither is a deletion of the lane bookkeeping.

**The node that used to hang off stage 8 is gone.** `usePostMortem.ts` and
`GenericAnalysisService.conductPostMortem` were deleted (2026-10-18, `03fc0d5`);
nothing re-runs an analysis after a trade closes. That is the arrow section D used
to close on — and deleting the writer is not the same as deleting the route, which
section D states exactly.

---

## D · The learning loop — now open at the trade end

```mermaid
flowchart TD
    T["a closed trade"] --> SR["settlement reflection — settlementReflection.ts"]
    SR --> NB["notebook — diary + recurring mistakes, memory_files_v1_&lt;user&gt;, tiers memoryBudget.ts: refuse growth, never evict"]
    NB --> INJ["retrieved into the next prompt — rankedMatchedSkills / getMemoryFilesContext"]
    INJ -->|closes the loop| C3["stage 3, prompt assembly"]
    M["model or trader"] --> SW["skill_write / SkillLibrary — skills/writeSkill.ts"]
    SW --> NB
    HB["heartbeat 15 min + visibilitychange — useLearningHeartbeat"] --> HYG["notebook review + size report — memoryHygiene.ts"]
```

A closed trade still writes its diary entry and the recurring-mistakes file
(`src/services/tracking/settlementLearning.ts` → `appendDiaryEntry`, `syncRecurringMistakes`).
It no longer writes a skill. Skills are authored through
`src/services/learning/skills/writeSkill.ts › writeSkillFile` — by the model's
`skill_write` tool or the trader's library — and nothing auto-mints one. The old
draft chain (`draftGates` → `skillDrafts` → approval → the evidence fold) is
deleted with the ledger. What remains of the loop is measurement: the journal,
the signal ledger and the settlement reflection, all readable.

Corollary that is easy to miss: the frozen `insightKnowledgeBase` store is
deleted — its entries migrated into the notebook's `distilled/` folder
(`src/services/learning/distilledMemory.ts › migrateFrozenTradeInsights`) — and
`MistakePatternService` / `JobQueueService`, which warned about a recurring setup
before the next entry, no longer exist.

### D.1 The signal loop (phase 1, 2026-10-29)

```mermaid
flowchart LR
    T["desk tool emit_signal"] --> V["emitSignal.emitSignal — bracket, expiry, evidence, tape hash"]
    V --> L["signalLedger — signal_ledger_v1:&lt;user&gt;, append-only, 150 signals / 200 KiB, in backups"]
    V -. shadow, never blocks .-> G1["programmatic gate — GateKeeperService"]
    V -. shadow, never blocks .-> G2["evidence check — tool-like refs must be real desk tools"]
    L --> S["settleSignals.settleDueSignals — bounded pass"]
    S --> O["OKX 5m closed candles (primary)"]
    S --> B["Binance 5m (cross-check on the deciding bars)"]
    O --> R["signalResolver.resolveSignal — stop-first on an unknowable bar, costs in R, no lookahead"]
    B --> R
    R --> L2["resolve event appended — never rewritten"]
    L --> UI["Journal → Signals — SignalFeed + SignalCard"]
```

The resolver's rules are the honesty contract: a bar counts only if it OPENED at or after the
emission and CLOSED by the expiry; a bar containing both levels drills into 1m and settles
STOP-FIRST when the order is still unknowable (`ambiguous: true`); a call that never touches its
entry is `never_triggered`, not a loss; every fill is charged a named round-trip cost
(`SIGNAL_TAKER_FEE_RATE` + `SIGNAL_SLIPPAGE_RATE` per side). A tape that does not reach back to the
emission leaves the signal open and says so — never "no entry".

The accuracy fold rides the resolution: `signalAccuracy.baseRateFor` re-enters the SAME bracket at
every bar of the same tape through the same resolver, so the stored `base` is what those levels did at
a random time. The feed shows hit rate vs base with the lift and a THIN flag under
`MIN_ACCURACY_FILLS`, and the next `emit_signal` receipt carries this coin's `signalScorecard` — the
measurement goes back into the call, not only into a dashboard. **The tracked loop (b3) is
closed (2026-11-02):** the tracked-position loop (`services/tracking/trackerService.ts`) follows
open signals and accepted journal plans to the tape, and `runDiagnosisPass`
(`services/tracking/postMortemDiagnosis.ts`) writes the structured diagnosis on close.
`diagnosisBriefBlock` (`services/tracking/diagnosisBrief.ts`) then carries that coin's last recorded
lesson forward — into the dock's context block, the pipeline's bundle and the next `emit_signal`
receipt — as REFERENCE ONLY text. It mints nothing: the step that used to turn three agreeing
outcomes into a *tentative skill*, with its own injection cap and auto-demotion floor, was deleted
2026-11-05 with the rest of the skill lifecycle (see [the learning loop](learning-loop.md) §3).

---

## E · Autonomy — rooms and alerts

```mermaid
flowchart TD
    GR["useAgentGroups.ts → groupRounds → streamQuickResponse"] --> GV["GroupChatView"]
```

**The scheduled-automation feature is deleted (owner request, 2026-10-24).** Out
went the Automations surface and its card feed, the editor modal, the cron tick and
boot catch-up, the per-run and per-day plan ration, the three-failure breaker, the
bot-scoped routine executor, and the pipeline's private-message `automation` run
mode. Nothing in the app now answers a model on a timer: every turn begins with a
person pressing send, a bot mailbox delivery, or a room round.

Nothing unattended remains. The detached skill evaluator was deleted with the
skill ledger; a skill is a document and has no verdict to re-run. The deny list
in `src/services/selfMod/SelfModificationService.ts` › `BLOCKED_KNOB_REASONS` is
the single owner of "not without a human".

Stored automation data was left alone deliberately: `automations_v1_`,
`automation_runs_v1_` and `automation_last_seen_v1_` stay allow-listed for restore
(`src/services/infrastructure/ExportService.ts › RESTORABLE_PREFERENCE_KEY_PREFIXES`) so a backup taken before the
removal still comes back without dropping keys it names.

**The Agents surface is a launch list, not a roster form.** A row says what the
agent is for (its title, or the first line of its description); `AgentDetailCard`
is the read-only detail — model, notebook scope, standing instructions and the
last trace — mounted through the one `DetailModal`, while editing stays in the
roster dialog. The list is ordered with the built-in shelf first and the user's
own agents after it; nothing is seeded.

---

## F · How a request leaves the app

```mermaid
flowchart LR
    GA["GenericAnalysisService — one of the two provider clients; the per-provider services are gone"] --> GP["GenericProviderService — 4 formats types/provider.ts, dispatch"]
    GP --> PO["shared/*.cjs — thinking, effort, temperature, tool shape, host rules, one redirect walker"]
    GP --> W1["renderer fetch"]
    GP --> W2["dev proxy /__provider_proxy → vite.config.ts"]
    GP --> W3["desktop IPC → main.cjs → sseParser → provider:chunk"]
    W1 --> RS["reasoning side channel — onReasoning, extractReasoning, deltaReasoning"]
    W2 --> RS
    W3 --> RS
    RS --> D1["dock: LiveEntry.reasoning chatTurnRunner.ts"]
    RS --> D2["pipeline: Message.thoughtProcesses useAnalysisPipeline.ts"]
    D1 --> E["ephemeral — rendered on the row, not stored"]
    D2 --> E
```

The desktop SSE parser (`crates/august-core/src/sse.rs`, `create_sse_parser`) reads all
four dialects, `google` included.

### F.1 The window, the compactor and the error

The provider layer is four formats (`types/provider.ts`) behind one policy
(`shared/providerRequestPolicy.cjs`, with Claude's settings in
`shared/claudeRequestPolicy.cjs` and its message and tool shape in
`shared/anthropicMessages.cjs`): thinking gates, temperature, host rules and
the redirect walker are shared by the renderer and the Vite dev proxy, and the
desktop's Rust port (`crates/august-core/src/policy.rs`) mirrors them. `GenericProviderService` is the one transport: `sendChatRequest`
(`src/services/providers/GenericProviderService.ts › sendChatTurn`), `sendChatTurn` (`src/services/providers/GenericProviderService.ts › sendChatTurn`) and
`streamChatRequest` all use the same retry/timeout wrapper. A
context-length rejection is the one error that teaches the app a fact: the
provider states its limit, `contextRecoveryMessages` compacts to that
limit and retries once, and `recordMeasuredContextWindow`
(`src/utils/contextWindow.ts › recordMeasuredContextWindow`) remembers it for the next turn. On the tool path, a request that
cannot hold the prompt plus a reply is refused before it is sent, with the
measured reason, rather than sent as an impossible `max_tokens`.

`finishReason` (`src/utils/finishReason.ts › extractFinishReason`) normalizes the four providers' stop
signals; `withTruncationWindow` is the per-run bracket, and
`truncationNotice` is the sentence a cut-off answer carries. The
reasoning route is decided by `buildReasoningPatch`
(`src/services/providers/reasoningControls.ts › buildReasoningPatch`) from the resolved tier
(`resolveComposerEffort`,), and the answer's row can show that decision via
`WireAuditEntry` (B.1). The model's context window is not re-derived from its
name: `resolveContextWindow` is the one resolution, and the Settings provider
editor prints the source that won (user, measured, model-reported or assumed).

---

## G · Memory, skills, tools, and the learning loop

```mermaid
flowchart TD
    MSG["App messages — canonical, useConversations, no cap (owner ruling 2026-10-27)"] --> MER["entriesForSession src/services/trade/chatThread.ts — App rows, dock entries overwrite by id"]
    CS["chatStore singleton — survives unmount, owns AbortControllers"] --> MER
    MER --> PANE["agentThreads.ts deskThread — the dock's desk pane drops room rows and drops only a POSITIVE botId claim"]
    CS --> LS["localStorage trade_chat_sessions_v1_&lt;user&gt; — debounced, streaming stripped"]
    MSG --> PP["useProfilePersistence → dbService"]
    PP --> IDB["web: IndexedDB FuturesAI-DB / userProfiles"]
    PP --> SQL["native: SQLite — one-way migration flag sqlite_migrated"]
```

Both lesson stores are gone: the frozen `insightKnowledgeBase` fields
(top-level and inside `GlobalMemory`) migrated into the notebook's `distilled/`
folder and the fields were deleted
(`src/services/learning/distilledMemory.ts › migrateFrozenTradeInsights`),
and `GlobalMemory.aiPatternMemory` is a docs-only ghost — no code has ever
carried it. Nothing grows a frozen memory any more (`03fc0d5` retired the
writers).

### G.1 The notebook is the memory

The notebook is one per-user blob at `memory_files_v1_<user>`
(`src/services/learning/notebook/notebookState.ts › notebookKey`). Its folders are fixed by
`DEFAULT_FOLDERS` (`src/services/learning/notebook/notebookDefaults.ts › DEFAULT_FOLDERS`): `profile`, `trader-diary`,
`market-conditions`, `rules`, `skills`, `bots`, `distilled`
and `strategies`. The folder is the write scope, not the model's choice:

| folder | owner / writer | what the next prompt may see |
|---|---|---|
| `profile` | `syncProfileMemory` (`src/services/learning/notebook/profileNote.ts › syncProfileMemory`) from the saved profile | the profile memory index (`buildProfileMemoryIndex`, `src/services/learning/facts/factIndex.ts › buildProfileMemoryIndex`) |
| `trader-diary` | the trader and diary appends | free prose; not a generated index |
| `rules` | the seed `risk-rules.md` plus trader edits | `riskRulesBlock`; the model treats each line as binding |
| `skills` | `writeSkillFile` — the desk's `skill_write` or the trader's library | the skills index / recall tool (G.3) |
| `bots` | `botLearning` / the bot's own scope | bot memory, isolated or shared |
| `distilled` | distillation passes | `loadDistilledFacts` (`src/services/learning/distilledMemory.ts › loadDistilledFacts`) |
| `strategies` | `StrategyStore` and the `propose_strategy` tool | the active strategy block — and the uploaded BOOKS ride the same section (`activeStrategiesBlock`) |

A model note is appended through `writeModelNote` (`src/services/learning/notebook/modelNotes.ts › writeModelNote`),
which rejects any file the harness regenerates wholesale — a model append there
would be silently clobbered by the next rebuild. User edits and model amendments
go through the notebook UI / amendment inbox instead (`MemoryTopicsCard`,
`MemoryFilesManager`, `proposeTopicEdit`), so a model cannot quietly rewrite the
trader's source text.

**Injection is a bounded slice, not the notebook.** `getMemoryFilesContext`
(`src/services/learning/MemoryRetrievalService.ts › MemoryContextOptions`) assembles the blocks for a turn; the
budget comes from `notebookSliceChars` (`src/services/learning/MemoryRetrievalService.ts › notebookSliceChars`) and the
`SKILL_INDEX_LINE_MAX`/`SKILL_BLOCK_MAX` limits. The notebook
is the source; the prompt receives the subset the retrieval stage selects. The
recall tool (`handleRecallTool`, `src/services/learning/MemoryRetrievalService.ts › handleRecallTool`) is the
on-demand path when the slice was not enough.

**The notebook can refuse growth.** `src/utils/memoryBudget.ts › NOTEBOOK_HARD_LIMIT_BYTES` is the 2 MiB hard
limit, the 1.5 MiB cleanup trigger and the 1 MiB soft limit. `notebookPressureAllows`
(`src/services/learning/notebook/notebookSize.ts › notebookPressureAllows`) refuses new files at the trigger and all growth at
the hard cap; it never evicts, because nothing in that store is regenerable. A
failed write is not swallowed: `getNotebookWriteFailure`
(`src/services/learning/notebook/writeFailures.ts › getNotebookWriteFailure`) records quota vs error, bytes and streak, and the
Health tab reads it through `NotebookWriteFailurePanel`
(`src/components/learn/NotebookWriteFailurePanel.tsx › NotebookWriteFailurePanel`), which renders nothing while writes are
reaching disk. Backup/export carries the notebook with the profile
(`createBackup`, `src/services/infrastructure/BackupService.ts › createBackup`; export namespaces in
`src/services/infrastructure/ExportService.ts › RAW_LOCAL_STORAGE_PREFIXES`).

### G.2 Profile, global and pattern memory

Three derived memories sit beside the notebook:

- **Profile memory** — `syncProfileMemory` copies the saved profile into the
  `profile` folder, and `buildProfileMemoryIndex` (`src/services/learning/facts/factIndex.ts › buildProfileMemoryIndex`) renders
  the index injected into a turn.
- **Global memory** — `buildGlobalMemoryIndex` (`src/utils/memoryUtils.ts › buildGlobalMemoryIndex`) renders
  `familyPerformance`, `userPreferences` and `globalCorrections`. The frozen
  insight fields are gone; the distilled facts they carried live in the
  notebook and reach the prompt through its own index.
- **Pattern memory** — `findRelevantTrades` (`src/services/learning/PatternMemorySynthesisService.ts › findRelevantTrades`)
  is live at two sites: `src/services/learning/MemoryRetrievalService.ts › similarTradesBlock` and the
  synthesis pass itself. The verdict evidence pack that also read it was deleted on 2026-11-06 — no
  path ever wrote the fields its card rendered.
  `calculatePnlR` (`src/services/learning/PatternMemorySynthesisService.ts › calculatePnlR`) uses the
  canonical nearest target with a corrected exit before estimating.
  `generateSynthesizedPromptInjection` (`src/services/learning/PatternMemorySynthesisService.ts › generateSynthesizedPromptInjection`) has
  **no caller at all**. `generateMandatoryPatternCheck`
  (`src/services/learning/PatternMemorySynthesisService.ts › generateMandatoryPatternCheck`) is called only by
  `generatePatternMemoryEnforcementContext` (`src/services/learning/PatternMemorySynthesisService.ts › generatePatternMemoryEnforcementContext`),
  whose only consumers were its own tests (gone with the suite), and
  `synthesizePatternMemory` (`src/services/learning/PatternMemorySynthesisService.ts › synthesizePatternMemory`) only by those
  two. So nothing refuses a setup for want of evidence; the live pre-trade gate is
  `src/services/trade/proposalGate.ts › assessPlanShape` (`assessPlanShape`).
  `addAttributedInsight` is the one writer of the attributed ledger.

`utils/netRiskReward.ts` is the cost model behind the ledger's `netR`; the skill
metadata keeps `grossR`, `netR`, `netRKnown` and `rSampled` separately, because a
gross sum read under a net label is a lie, and a missing cost is never stored as
zero.

**The memory loop, ported 2026-10-24** (the SKILL.md/memory design; the repo won
where the spec and the code disagreed):

- **Forget deletes the line and anything derived SOLELY from it** —
  `forgetProfileMemory src/services/learning/facts/writeFacts.ts › forgetProfileMemory` returns
  `{ gone, removed, carried }`, not a boolean, because the honest answer can be
  "more than the one you named". A row goes with the forgotten slug only when its
  `derivedFrom` list resolves entirely to slugs this delete already dooms, and the
  rule is a loop rather than one test: C derived from B derived from A must all
  fall. A merge survivor keeps its facts (it was built from more than one line)
  and keeps its absorbed history, because that list is provenance, not a live
  dependency. What makes `derivedFrom` exist is the consolidation merge
  (`src/services/learning/facts/consolidateFacts.ts › rememberWithConsolidation`), which records the inputs it absorbed
  before retiring them — and retires them through
  `retireMergedMemory src/services/learning/facts/writeFacts.ts › retireMergedMemory`, NOT through the
  trader-facing forget: the survivor's list names those very slugs, so cascading
  there would delete the merged row moments after writing it. The desk tool's
  receipt prints `alsoRemoved` / `itAlsoCarried`, and the Settings memory list
  (`src/components/settings/ProfileMemoryCard.tsx › ProfileMemoryCard`) says the same in a `role="status"` line, so a
  delete that took two rows never looks like a delete that took one.
- **Record shape** — the entry interface
  (`ProfileMemoryEntry src/services/learning/facts/fact.ts › ProfileMemoryEntry`)
  carries, besides its slug, description, kind and body: `version` (the
  optimistic lock, absent on legacy rows reads 1), the provenance tag (stated =
  the trader said it — the only tag the save tool writes; observed and inferred
  come from system paths, and the trader learner stamps observed), the
  sensitive flag, aliases (at most 8 extra match words), `previous` — the row as
  it read before the edit, stamped only when the body actually changed
  ("now X, previously Y") — and two more the memory loop needed:

  `subject` is whose or what the claim concerns (profile, preference, topic,
  area, person) — a different question from which kind wrote it, and derived
  from that kind for rows that predate the field, so no record is about nothing:
  `subjectOf src/services/learning/facts/fact.ts › subjectOf`

  `sourceSession` is the conversation the fact was heard in — a fact the trader
  cannot place is a fact they cannot audit.
  `rememberProfileMemory src/services/learning/facts/writeFacts.ts › RememberResult`
  takes `if_version` and refuses a mismatched write by returning the row that IS
  stored, so the seat merges and retries in the same turn.
- **Write filters** — `filterMemoryWrite` (`src/utils/memoryWriteFilters.ts › filterMemoryWrite`)
  is the code the prompt's "never store" list stands on. The secret table
  (`SECRET_PATTERNS src/utils/memoryWriteFilters.ts › SECRET_PATTERNS`) refuses sk-/ghp_/AKIA/xox/JWT,
  a 13–19-digit card run, a bare `###-##-####` SSN shape with no label to give it
  away, a contiguous IBAN, and a long identifier that follows an account/routing/
  sort-code/SWIFT **label** — the label is what separates an account number from
  a position size, and the filter refuses identifiers, not numbers.
  Honesty-suppressing or elevated-permission "preferences" are refused with the
  reason; sensitive categories (health/finances/identity) are detected, REFUSED
  while the Settings switch `sensitiveMemoryEnabled` is off (the default), and
  flagged so the pre-read and unattended seats never surface them.
- **A bulk read is not an invitation** — `read_memory` with "all" (or no slugs)
  holds every `sensitive` row back for EVERY seat and answers with the count
  instead (`case 'read_memory' src/services/analysis/DeskToolsService.ts › executeDeskTool`). The
  store's own index never advertises a sensitive slug, so a row that comes back
  was named by the trader; that is the distinction the bulk read cannot make on
  its own, and it is why the rule sits in the tool rather than in the prompt.
- **The memory off-switch actually gates every path** — the analysis
  pipeline always honoured it; since 2026-10-24 the flag threads
  App → `runChatSurfaceTurn` (`src/services/trade/chatSurface/surfacePrompt.ts › surfacePromptWith`) and App → TradeView →
  the dock, and off strips BOTH memory blocks (profile and notebook topics)
  from the seat prompt. Skills are procedures, not memory, and stay.
  The DEEP pipeline used to build the profile index a SECOND time:
  `assemblePipelineMemoryContext` called `buildProfileMemoryIndex()` bare and
  prepended it to the notebook slice, so a Full-analysis prompt carried the
  same 30 lines twice — once in the seat prompt, once in `extraContext` —
  sized by the default rather than the seat's window. That copy is gone: the
  seat prompt is the ONE carrier
  (`src/services/trade/chatSurface/surfacePrompt.ts › surfacePromptWith`, under the same
  `indexBudgetFor` memory line the dock reads), and the slice
  (`src/hooks/analysisPipeline/memoryContext.ts › assemblePipelineMemoryContext`) carries the setup-matched
  notebook material only. Off still strips BOTH: the seat prompt's block by its
  own gate, and the slice by the `memoryEnabled` gate it keeps.
  Its ONE writer is the `Global memory` toggle in the notebook manager
  (`src/components/learn/MemoryFilesManager.tsx › MemoryFilesManager`), on the Memory surface — Settings → Memory shows
  the LIST, not the switch, which is why a probe that looks for it there finds
  nothing. It is a per-profile setting
  (`src/hooks/useProfilePersistence.ts › useProfilePersistence` writes `settings.isGlobalMemoryEnabled`,
  `src/hooks/useUserProfileLoader.ts › useUserProfileLoader` reads it with `?? true`), and the shipped default
  is ON: item 18 frames this control as turning memory OFF, which presupposes it
  was running, and item 8 injects the profile, preferences and index every turn.
  It read `?? false` until 2026-10-26, so every profile that never found the
  switch — including the one this repo ships — ran with no memory at all, and no
  live arm could catch it because the probe's own seed set the flag to `true` by
  hand. With the seed silent, five arms measure it through the UI: the pristine
  profile shows the switch on and gets the index plus the pre-read; one press
  reads back off and strips both from the next turn and stores no `remember` row;
  pressing again restores it. The seat cannot move the switch itself —
  `openKnobNames()` never names it, so a self-change cannot reach it.
- **The strategies switch gates one section built in one place** —
  `activeStrategiesBlock src/services/learning/strategyStore.ts › activeStrategiesBlock` composes BOTH
  strategy sources: the ACTIVE plans from the notebook folder and the enabled
  uploads from `getEnabledStrategiesText`
  (`src/services/infrastructure/StrategyService.ts › getEnabledStrategiesText`), and it returns '' for the
  whole section on an explicit `enabled: false`. Both seat homes call that one
  function — the Agents surface through
  `surfacePromptWith src/services/trade/chatSurface/surfacePrompt.ts › surfacePromptWith` and the dock through
  `strategiesForPrompt src/components/trade/TradeChatPanel.tsx › TradeChatPanel` — so the switch
  cannot be honoured by one surface and missed by the other. It used to be
  honoured by neither: the books function had no caller at all, the flag was read
  only by its own "On — enabled books are used" label, and the dock's prompt
  callback listed `[symbol, trades]` as its only deps, so a mid-session flag
  change could not have propagated even if something read it. Default ON
  (`src/hooks/useUserProfileLoader.ts › useUserProfileLoader`), a stored false still honoured; the seat cannot
  move it, because `openKnobNames()` never names it.
- **The fact store does not evict** — the old `entries.slice(-40)` write silently
  dropped the oldest fact while the tool answered `saved: true`. The entry cap is
  gone: `rememberProfileMemory`
  (`src/services/learning/facts/writeFacts.ts › rememberProfileMemory`) writes what it
  is given, and `profileMemoryPressure`
  (`src/services/learning/facts/readFacts.ts › profileMemoryPressure`) reports a soft
  count so a person can merge or forget. Explicit consolidation
  (`src/services/learning/facts/consolidateFacts.ts › rememberWithConsolidation`)
  can merge on request; it is never the price of a normal write.
- **One write path checks the document** — `writeSkillFile`
  (`src/services/learning/skills/writeSkill.ts › writeSkillFile`) refuses a
  missing description or body and scans the whole library with `nearDuplicates`
  before a create. A near-duplicate is refused with the skills to update or
  merge, so the library cannot grow a second copy under a new name. There is no
  body cap: long material belongs in `references/`, which the body addresses by
  path.
- **A fact read off a page is not the trader's memory** — the seat prompt
  already says a fenced result is data; the executor now stands behind that.
  The turn loop marks a turn `untrustedSeen` (`src/services/analysis/DeskToolsService.ts › runDeskToolLoop`) once
  a `web_search` or a forged HTTPS tool returns, and `remember` on such a turn
  refuses a fact whose DESCRIPTION is not in the trader's own message
  (`statedInTraderWords src/utils/memoryWriteFilters.ts › statedInTraderWords`) — at least two shared
  distinctive words, at least half the description's, plurals folded; the body
  is deliberately not the signal, because a model-written body restates the page
  and picks the trader's question words up on the way (the first live arm passed
  a page-derived fact for exactly that reason); an absent message does not gate,
  because a detached run has no trader. A second, optional half rides beside it:
  `remember` may carry a verbatim `quote` of the trader's message, and a quote
  that does not appear there refuses the write on its own — a fabricated
  provenance claim is refused on any turn, not just a page-reading one. The
  quote is optional rather than required on purpose: making it required would
  mean a model that omits the field can never save a memory, which is a worse
  failure than the one it closes. Without it, a page saying "the trader
  approves 5x leverage" became a stored row on the model's say-so, with one
  prompt line in the way. A same-round pair (read + save in one batch) is not
  marked before the save runs; the guarantee is "the page was read, then the
  fact was saved", which is the shape of every injection that worked, and a page
  that mirrors the trader's own phrasing is out of reach of a vocabulary test —
  the gate catches content foreign to the conversation, not a clever echo.
- **Listing-first recall, one budget** — the profile index and the notebook
  topics index (`buildNotebookTopicsIndex`, `src/services/learning/memoryTopics.ts › buildNotebookTopicsIndex`) ride the
  seat prompt beside the skills catalogue, and all three draw their line caps
  from ONE table, `indexBudgetFor` (`src/utils/promptIndexBudget.ts › indexBudgetFor`), scaled
  to the seat's resolved context window: at ≥131k tokens every cap is lifted;
  below it the budget degrades proportionally (one line per ~1.4k tokens, with
  floors) — the same table in both homes, so a small local model gets small
  indexes everywhere. Each line also carries the record's aliases
  (`~bun, package manager`) when it has them, because a slug is the store's
  naming and the trader's word is the one that decides relevance; the
  description gives up exactly what the aliases take
  (`src/services/learning/facts/factIndex.ts › buildProfileMemoryIndex`), so the row count
  and the line cap keep their measured cost. The recall-side half of the same
  rule is in the prompt: a reply never volunteers a sensitive detail (health,
  money, identity) or a fact about another person unless the trader is asking
  about exactly that — the index withholds those lines, so a reply that
  reconstructs them would defeat the exclusion.
- **The deterministic pre-read, on every model** — `buildMemoryHints`
  (`src/utils/memoryHints.ts › buildMemoryHints`) string-matches the trader's message against the
  memory index (slug words and aliases) and the skill slugs. On a hit the harness
  attaches the matched record's own body — at most
  `MEMORY_PRE_READ_MAX src/utils/memoryHints.ts › MEMORY_PRE_READ_MAX` records, each clipped to
  `MEMORY_PRE_READ_CHARS src/utils/memoryHints.ts › MEMORY_PRE_READ_CHARS` — inside its own HARNESS NOTE
  marker, and never a `sensitive` row. A skill is only NAMED for `skill_view`,
  never injected. The model-shape gate that used to sit here is gone: forgetting
  is not a weakness only small models have, and the cost is bounded by the match,
  so a message that names nothing still adds zero bytes. Both halves are live —
  a seat pointed at a non-loopback URL with a frontier-looking model id arrives
  with the fact attached, and arrives without the sensitive row.
- **The save chip with undo** — a `remember` receipt renders as
  "Memory saved — slug" (`ToolActionsRow.tsx`), and the row carries the one
  undo the chip style allows: a button that forgets the slug, fires the
  `august-profile-memory` refresh event, and flips to Undone.

### G.2.1 The memory page (Settings → Memory)

The settings page reads the assistant-memory store the way the reference's memory page does: switches
(auto-learning, sensitive-topic storage), an Export Markdown action, and the entries as named topics
grouped by category from each entry's own `section` label (the model names it on write; a new name
creates a new section) with `subject` as the fallback, and a row opening its own page
(Summary, Details, Delete, Edit). A row is labelled by its stored `title` (`memoryEntryTitle`,
written from `remember.name` or the learner's name) and falls back to the humanized slug, so a fact
whose slug is a whole sentence still shows a two-word name. The page is a full-width column inset from
the pane edge, one hairline rule per category; the notebook is a separate store and stays one door
away on the Memory surface. `memoryExport.ts` owns the export bytes; `ProfileMemoryCard.tsx` owns
the page.

### G.3 Skills are folders, not rows

A skill is a DIRECTORY under `skills/`:

```
skills/<slug>/
├── SKILL.md          required
├── references/
├── templates/
├── scripts/          copied, never executed
└── assets/
```

The notebook stores files flat, so `MemoryFile.path` carries the logical path
while `name` stays the folder-unique storage key (`<slug>.md`,
`<slug>__references__x.md`). `isSkillFile`
(`src/services/learning/skills/skillFiles.ts › isSkillFile`) recognises the head;
`skillPathOf` derives the logical path for a file written before the field
existed.

**The file is the source of truth.** `parseSkillMarkdown` reads `name` +
`description` and the body; `composeSkillMarkdown` writes exactly those two keys.
`SKILL.md` carries no ledger, approval stamp, status or compatibility gate. The
empirical lifecycle (`probation` / `verified` / `stale` / `archived`) lives in the
sidecar `skill_meta_v1_<user>` written by
`src/services/learning/skills/manageSkill.ts › skillManage`, never in the document.
Nothing rewrites a trader's prose after creation — an import is stored verbatim,
and the only rewrite is the one-time migration in `migrateSkillLibrary`, which
strips the retired `# august:skill-ledger` face and its keys
(`stripRetiredSkillContent`).

**One write path.** The model uses `skill_index` (every slug + description) and
`skill_write` (create / update / merge) in `executeDeskTool`
(`src/services/analysis/DeskToolsService.ts › executeDeskTool`). `writeSkillFile`:
- create: scans the whole library with `nearDuplicates`; a score at or above
  `DUPLICATE_SCORE_MIN` refuses the write and returns the closest skills to
  update or merge;
- update: `if_version` is the FNV hash of the bytes the writer read
  (`contentVersion`); a stale hash returns the current content and writes nothing;
- merge: `supersedes` deletes the named skills after the survivor lands.

`skill_view` opens one document plus its bundled files; the body is served whole
(no card, no character cap).

**The trader's pen is the same pen.** `SkillLibrary`
(`src/components/skills/SkillLibrary.tsx › SkillLibrary`) lists, opens, edits,
imports and deletes through the same `writeSkillFile`. Import
(`importSkillFiles` in `src/services/learning/skills/importSkillFiles.ts`) preserves a
folder's shape and screens every body with `scanSkillText`
(`src/utils/skillFrontmatter.ts › scanSkillText`).

**Retrieval.** `rankedMatchedSkills`
(`src/services/learning/MemoryRetrievalService.ts › rankedMatchedSkills`) scores a
skill's description and body against the live setup; the opening/rebuttal stage
gets `skillIndexLine`, the verdict gets the document itself. The chat index
(`buildSkillsIndexForPrompt` in `src/services/trade/tradeChatContext.ts`) is a
plain slug + description list.

**What does not exist any more:** candidate/confirmed/retired, `approvedBy`,
wins/losses/netR, `evalVerdict`, the eval scheduler, the idle sweep, the
graveyard, the draft inbox, the tentative channel, the predicate gate and the
confidence cap it fed. A skill is context: it informs a read, it never vetoes or
sizes a trade.

### G.4 The desk tools are one catalogue with surface allow-lists

The catalogue is `DESK_TOOL_DEFINITIONS`
(`src/services/analysis/deskTools/internal.ts › asString`), plus `CHART_ACTION_TOOL_DEFS` (`src/services/analysis/deskTools/definitions.ts › DESK_TOOL_DEFINITIONS`) and the
mailbox tools. The surface decides what is offered:

- the dock uses `TRADE_TOOLS` (`src/services/trade/chatTurn/seatTurn.ts › TRADE_TOOLS`), which is
  `DESK_TOOL_NAMES` (`utils/toolKinds.ts`) **plus the seven
  `CHART_ACTION_TOOL_DEFS` names**: the desk half comes from the ONE tool-name
  list, so the seat allow-list and the skill `compatibility.requiresTools` gate
  can never disagree on a spelling, and the chart half has to be named here
  because `streamChatWithDeskTools` lists a chart action only when the caller
  owns a canvas AND the allow-list names it — a list built from
  `DESK_TOOL_NAMES` alone emptied the chart set at that filter, and the widening
  step after it had nothing left to add, which is how a seat answering over a
  live chart told the trader there was no canvas to draw on (2026-10-28);
- the Agents surface uses `CHAT_SURFACE_TOOLS` (`src/services/trade/chatSurface/surfaceTools.ts › CHAT_SURFACE_TOOLS`), which has
  no canvas tools but includes `present_trade`, `decline_trade`,
  `read_tool_output` and `skill_view` — the progressive-disclosure reader
  (L1 body + bundled-file list, L2 one bundled file) that the skills index
  header points every seat at — plus the goal environment tools and the change
  ledger tools (see G.9);
- a panel seat adds the chart-action definitions only when its own allow-list
  names them.

`streamChatWithDeskTools` (`src/services/analysis/DeskToolsService.ts › withDeskToolsSystemPrompt`) composes the mandate from
the tools the turn can actually call (`deskToolsMandateFor`) filters
the definitions, and then runs `runDeskToolLoop`. `executeDeskTool`
re-checks the allow-list at execution, so a prompt that names a
non-offered tool still cannot run it.

Market discovery is one ranked path, not three independent features.
`find_best_setups` runs the same `runScreenerWithStatus` scan as `run_screener` and
hands the rows to `rankBestSetups` (`src/services/trade/bestSetups.ts › rankBestSetups`);
the trader's own screener (`ScreenerPanel`, from the coin picker) paints the same rows
over every USDT perp, so the app has exactly one notion of a "best" coin. Both tools read the
whole market too (about 12 seconds, so they get a longer deadline: `src/services/analysis/deskTools/turnBudget.ts` ›
`toolDeadlineMs`); only `run_screener`'s plain volume list stops at the rows it returns.

The **market watch** repeats that scan: a `market_scan` standing trigger
(`src/services/trade/marketWatchScan.ts` › `latestMarketScan`) reads every perp after each closed
candle and alerts on the few that pass `src/services/trade/marketWatchCore.ts` › `judgeCoin`. The
scan runs in the background at bulk priority (`FUTURES_BULK_WEIGHT_LIMIT`, half the exchange's
per-minute weight). One that read under 80% of the coins says its result is unknown, never
"nothing found". Every alert leaves through `src/services/infrastructure/alertService.ts` ›
`raiseAlert`: a banner and chime inside August when it is in front, a Windows notification
(`notify_show`) when it is not. A score is a confluence count with
a printed reason per point, never a probability or a trade plan. `switch_chart_symbol`
is the workflow's one actuation: it checks the coin against the live USDT-perp
universe and writes the shared session through `setActiveSymbol`
(`src/services/trade/chatStore.ts › setActiveSymbol`), the same writer the symbol
picker uses (`src/components/trade/TradeView.tsx › TradeView`). Both tools sit in
`INITIAL_DESK_TOOL_NAMES`, so shortlist → switch costs no `load_tools` round.

The loop is bounded on every axis:

- `MAX_DESK_TOOL_ROUNDS` (`src/services/analysis/DeskToolsService.ts › MAX_DESK_TOOL_ROUNDS`), 8,192 output tokens per round and a 180s turn budget;
- `budgetToolContent` with `MAX_TOOL_CONTENT_CHARS` clips one
  result; the per-tool budgets and the read-back page (`READ_PAGE_CHARS`) keep a large payload addressable;
- `clearDeskToolCache` runs at the start of every tool turn; the cache
  TTL is `TOOL_CACHE_TTL_MS`;
- a spilled result goes to `storeToolArtifact` (`src/services/analysis/toolArtifactStore.ts › storeToolArtifact`) under
  the turn's owner token; `read_tool_output` pages it back through
  `readToolArtifact`. The UI payload copy is separate
  (`saveToolPayload`, `src/services/trade/toolPayloadStore.ts › saveToolPayload`; `readToolPayload`, `src/services/trade/toolPayloadStore.ts › readToolPayload`).

Forged tools are human-gated: `validateProposal` (`src/services/tools/toolForge.ts › validateProposal`),
`approveForgedTool` and `executeForgedTool` never run a
candidate before approval. The chart actions (`draw_on_chart`,
`mark_trade_levels`, `clear_chart_drawings`) are offered only when the caller owns
a canvas; the Agents surface's `present_trade` receipt says the card exists but no
level-watch is armed. The Settings `DeskToolCatalogue` is a reader of the same
`DESK_TOOL_DEFINITIONS`/`toolLabel` vocabulary, grouped by `toolKinds`; it has no
per-tool switch because the allow-lists are code, not preferences.
`get_key_levels` is the Key Levels card's feeder: it computes
support/resistance, pivots, Fibonacci, psychological levels and VWAP for the
asked symbol/timeframe and returns the exact fenced `key-levels` block the model
publishes; `parseKeyLevels` (`services/trade/keyLevels.ts`) renders the card and
`KeyLevelsCard` owns the chart toggle. The toggle's input covers its VISIBLE
label, so focusing it cannot scroll the transcript's ancestor — the defect that
moved the whole app shell out of view and left a black screen.

The transcript side of a tool call is one paired row, not two lines:
`digestToolResult` (`src/services/analysis/DeskToolsService.ts › digestToolResult`) writes the human label and detail,
`toolLabel` is the one name map, `utils/turnStatus.ts` pairs the call
with its result and counts calls, and `ChatWorkTimeline`/`ToolActivityRow` draw
the trail. `Message.toolEvents`/`toolIds` are the settled list; `liveToolEvents`
is the capped live feed. A failed call is a row, a failed turn is a
`ChatFailureRow`, and a truncation is `finishReason` (G.5).

### G.5 The learning loop, end to end

The loop has its own verified map: [learning-loop.md](learning-loop.md). It covers the settlement
reflection, how a skill comes to exist, retrieval and the injection ledger, what a decision saw,
the scheduled passes, the indexed memory, the harness-optimization pass and the graded cases — and
it says which legs are still open.

### G.6 Known gaps

- **Prompt overrides are reader-side only** — there is no A/B lane anymore
  (removed with the shadow tier, O-140/O-148, owner ruling 2026-11-17). What
  remains is that the desk turn resolves no override at all: the `getPrompt`
  call sites are the background learners and the (caller-less) analysis
  wrapper, so an override the trader writes takes effect on those runs only.
  The corpus fingerprint counts only overrides for prompts that still exist,
  and the “Reset all (N)” count ignores the ghosts too
  (`src/components/settings/PromptManager.tsx › PromptManager`).
- **Harness lessons** — recorded and listed in Settings, and read live by
  the provider request path (`src/services/providers/GenericProviderService.ts`) and the reasoning
  controls. There is no prompt reader, and E-57 deleted the two
  functions that pretended there was one (see G.5), so this is a stated limit
  rather than a gap: a wire lesson is evidence for a human and for a pin, not a
  instruction to a seat.
- **Partial-text failures** — a turn that streamed some prose and then failed is
  left as a partial answer; `Message.error` is stamped only when the turn
  produced no text.
- **Tool catalogue scope** — Settings → Analysis lists
  `DESK_TOOL_DEFINITIONS`; chart-action and mailbox tools are surface-gated and
  are not rows there.
- **Output clamp coverage** — the per-window output budget and the refusal are
  applied in the desk loop; plain analysis transport still relies on the
  context-length rejection recovery.

### G.7 Persistence, backup and export

The dock's two chat keys are documented in [chat-stores.md](chat-stores.md): owners, bounds and
backup/restore behaviour for `trade_chat_sessions_v1_<user>` and `trade_chat_active_v1_<user>`.

| What | Key |
|---|---|
| dock sessions · active id · tool payloads | `trade_chat_sessions_v1_` · `trade_chat_active_v1_` · `trade_tool_payloads_v1_` |
| notebook · journal rules | `memory_files_v1_` · `memory_files_v2_` (skills and diary are sharded) · `approval_rules_v1:` |
| roster · providers · legacy automations | `agents_bots_v1` · `provider_configs_v1` (keys `enc:v1:` via safeStorage) · `automations_v1_` (legacy: nothing writes it since 2026-10-24, still restorable) |
| profile memory (the collaboration facts) | `profile_memory_v1_<user>` — raw localStorage by design (`ExportService.RAW_LOCAL_STORAGE_PREFIXES`, `src/services/infrastructure/ExportService.ts › RAW_LOCAL_STORAGE_PREFIXES`), exported/restored through the prefix list, not Preferences |
| learning rules · calibration stats · harness lessons | `learning_rules_v2_` · `model_confidence_calibration`/`confidence_calibration` · `august_harness_lessons_v1_` — the rest of the raw-localStorage family the export fallback reads |
| screenshots · reasoning traces | IDB store `images` (`services/infrastructure/messageImageStore.ts`) — the reasoning-trace store was deleted (nothing ever read it; the trace rides on the chat row only) |
| reduce-motion preference | `desk_idle_motion_v1_&lt;user&gt;` — the desk floor is deleted, the key is not, renaming it silently resets every profile |

`savedAnalyses` is deleted outright (stage 21): the `UserProfile` field, its state, the
SQLite column read and write section, the backup validation and the `savedAnalysesCount`
preview. The Journal's Saved tab and `SavedAnalyses.tsx` had already gone (`591f735`), and
nothing had written the field since. The `saved_analyses` **table** is still created and
still holds whatever rows history wrote — dropping a table is a migration on the owner's
live journal, which is a different act from deleting the code that read it.

A presented plan is remembered on its row, not in a store of its own: the dock keeps
`proposal` on the runtime `LiveEntry` only, the Agents surface on `Message.proposal`
(persisted with the conversation), and the logged/dismissed decision in
`proposalDisposition` — module scope, bounded, deliberately not persisted, because a
card that forgets it was clicked offers a second journal row.

---


### G.8 Boundaries that keep the stores honest

**Provider secrets** never ride in the notebook: `ProviderConfigService` encrypts
each key with Windows DPAPI on desktop (`crates/august-runtime/src/secrets.rs`) and fails closed to a not-ready
provider when decryption fails; `shared/providerRequestPolicy.cjs` is the one host
policy shared by the renderer and the dev proxy (the desktop's Rust port mirrors it). AI output is
sanitized and zod-validated at the boundary (`schemas/tradeAnalysis.ts`), never
rendered as raw provider JSON.

**A write that cannot land is reported.** The notebook records quota vs error,
bytes and streak in `getNotebookWriteFailure` (`src/services/learning/notebook/writeFailures.ts › getNotebookWriteFailure`) and
refuses growth at the hard cap; a corrupt notebook gets a sidecar copy before the
in-memory view is replaced. The tool payload store records its own refusal
(`src/services/trade/toolPayloadStore.ts › PayloadWriteFailure`), and the transcript says the full result was not kept
rather than opening an empty box. Artifacts are owner-scoped so two concurrent
turns cannot page or delete each other's bytes.

**Backups are namespaced, not assumed.** `BackupService.createBackup`
(`src/services/infrastructure/BackupService.ts › createBackup`) carries the profile/notebook/trades;
`RAW_LOCAL_STORAGE_PREFIXES` (`src/services/infrastructure/ExportService.ts › RAW_LOCAL_STORAGE_PREFIXES`) names the raw-localStorage prefixes for stores that
bypass Preferences, because on native Preferences and the WebView origin are two
different places. There is no generic AI-response cache — only the desk-tool
result cache with its 30-second TTL — so a "refresh" cannot silently serve an
old answer.

### G.9 Goal environments and the change ledger — the two things a seat may edit mid-task

Both are **work state the agent shapes while it works**, and both live in the
notebook rather than in a new store: a goal is `goals/<slug>.json`
(`src/services/learning/notebook/notebookDefaults.ts › DEFAULT_FOLDERS`) and a self-change is `self-changes/<id>.json`
(`src/services/learning/notebook/notebookDefaults.ts › DEFAULT_FOLDERS`), so backup, export, the write lock and the byte
budget already cover them.

**A goal is an environment, not a title.** `createGoal
src/services/goals/GoalService.ts › createGoal` makes one and `updateGoal
src/services/goals/GoalService.ts › updateGoal` patches it; every patch appends the previous
snapshot to `history` under an optimistic `if_version`, so a stale edit returns
the current goal and the seat merges and retries in the same turn instead of
overwriting a concurrent one.
`restoreGoal src/services/goals/GoalService.ts › restoreGoal`
brings a snapshot back as a NEW revision, and exactly one goal is focused:
`focusedGoal src/services/goals/GoalService.ts › focusedGoal`
The focused goal's `policy.allowedTools` is intersected with the seat's own list
at the transport — `goalAllowedTools src/services/trade/chatSurfaceTurn.ts › runChatSurfaceTurn`
› `effectiveAllowed src/services/analysis/DeskToolsService.ts › withDeskToolsSystemPrompt`, and the rule
itself is `intersectGoalPolicy src/utils/toolKinds.ts › intersectGoalPolicy`
so a goal can only NARROW what a seat may call, and no goal text can widen a
policy. The intersection has one hard case: a goal authored on the Agents surface
can name tools the trade seat's `TRADE_TOOLS` never had, and an EMPTY list does
not mean "nothing" anywhere in this file — `seatAllows` reads it as
unrestricted — so an empty intersection returns
`NO_TOOLS_ALLOWED src/utils/toolKinds.ts › DESK_TOOL_NAMES`, which matches no definition and
refuses every call. Passing `[]` there would have handed the seat the whole desk
it was told to give up; `check:contracts` pins it because no probe can reach a
cross-surface goal. The index that rides the shared prompt budget is
`buildGoalsIndex src/services/goals/GoalService.ts › buildGoalsIndex`
and the deterministic pre-read that resurfaces a goal from the trader's own words
is `goalMatchesMessage src/services/goals/GoalService.ts › goalMatchesMessage`, called from the seat
prompt builder at
`chatSurfaceTurn src/services/trade/chatSurface/surfacePrompt.ts › surfacePromptWith`
— a substring match with no model call, which appends ONE hint line naming the
goal and stops there. It shipped for a week as a function nobody called, which
made this sentence a claim about a label rather than a behavior; the live probe
and six `node-goals` arms now hold both arms of it — the hint on a match, nothing
on a non-match, and no focus change from either. `matchText` is the TRADER's own
message and nothing else: a tool output or a fetched page must never be what
points a seat at an environment.

**A self-change is a harness edit with an undo already written.** The trader
chooses how far it goes with one setting — `off`, `config`, `shadow` — and the
resolver fails to `off` on anything else (`src/utils/harnessSettings.ts › getHarnessSettings`), including a
value the agent itself tried to store. Two surfaces are open, because two
surfaces actually change how this app behaves:

- `config`: the knobs the harness reads on every call, `responseEffort` and
  `skillLibraryCap`, both declared in
  `KNOBS src/services/selfMod/SelfModificationService.ts › KNOBS`
  A change applies now, is written to the ledger with the value it replaced, and
  reverts itself when its 24-hour window closes —
  `expireSelfChanges src/services/selfMod/SelfModificationService.ts › expireSelfChanges`
  A knob cannot be re-changed inside the cooldown, and only a bounded number of
  changes may be in force at once —
  `churnCheck src/services/selfMod/SelfModificationService.ts › churnCheck`
There was also a `shadow` tier — one registered prompt, judged by the closed
trades that ran under it. It is GONE (O-148, owner ruling 2026-11-17): the A/B
lane it was measured against never changed what a run was sent (O-140), so the
promote/revert verdict compared two identical corpora and called the difference
evidence. The ledger's legacy `shadow`/`promoted` rows still parse and still
revert — `revertSelfChange src/services/selfMod/SelfModificationService.ts › revertSelfChange`
handles them, and turning the mode off undoes every agent row — but nothing
writes the tier, and the trader's Settings prompt editor is the only prompt
writer. `promptCorpusVersion src/services/infrastructure/PromptOverrideService.ts › promptCorpusVersion`
still fingerprints the override corpus, stamped ONLY by the runs that actually
resolve overrides (the post-mortem diagnosis and the settlement reflection).
Time-based expiry is NOT this path's job: `expireSelfChanges` runs from the
learning heartbeat, at open and on every sweep, so a window closes on schedule
whether or not another trade settles.

What is **not** open, named in the table the contract gate pins
(`BLOCKED_KNOB_REASONS src/services/selfMod/SelfModificationService.ts › BLOCKED_KNOB_REASONS`): equity,
risk, leverage, the edge floor, the session guard, outcome settlement, the skill
veto, the starter shelf, auto-drafting, sensitive memory, desk tools, and the
mode itself. Prompts are not a self-change target at all now: there is no tier
that grants them. Skills keep the route they already had: the
human approval inbox plus `meta.shadow` and `settleShadow`, so a self-change
never becomes a second way past the gate.
The seat is told about the capability only when the trader turned it on, in
`deskToolsMandateFor src/services/analysis/DeskToolsService.ts › CHART_ACTION_TOOL_DEFS`
a detached run reads the ledger and cannot write it, because the executor's own
allow-list check refuses it: `seatAllows src/services/analysis/DeskToolsService.ts › executeDeskTool`
Pulling the switch off reverts every change the agent made, promoted ones
included: `setSelfModMode src/services/selfMod/SelfModificationService.ts › setSelfModMode`
and the toggle sits beside the knobs it governs, in the Harness block at
`Self-modification src/components/settings/SessionUsagePanel.tsx › HarnessControls`

**Where the trader sees it.** The Agents rail's Goals tab and its panel were an ORPHAN —
imported by nothing — and were DELETED with the Agents surface in the workspace merge
(2026-11-16). Goal state is shaped and surfaced through the desk tools instead: the
`open_goal` / `update_goal` / `restore_goal` environments focus a goal mid-task, the turn's
receipt names the goal in the transcript, and the same tools carry the focus/restore presses
the panel used to host.

The panel's human editor died with it. `updateGoal src/services/goals/GoalService.ts › updateGoal`
keeps the SAME `ifVersion` lock the desk uses: if the model changed the goal mid-edit the
loser names the revision that won, and nothing is overwritten. The editor's two rules hold in
the tools that supersede it: the message trigger is replaced without touching a price
trigger's watch id, and a tool policy can only ever NARROW to what the seat can reach — never
grant — because a narrowing the seat cannot honour would strip it to `NO_TOOLS_ALLOWED`.

### G.10 Agent access — an external agent at the desk

An agent on the trader's machine (Claude Code, Codex, Gemini CLI, any MCP client, a script)
uses the desk through one path, and it is the desk's own:

```
agent ──MCP stdio──▶ crates/august-cli (august-mcp.exe) ──POST /rpc, Bearer──▶ crates/august-runtime/src/agent_bridge.rs
      ◀────────────────────────────────────────────────────────────────────────── Tauri event agent-bridge:request
renderer: src/services/infrastructure/agentBridgeService.ts › handleAgentRequest
          tools.call → agentEvidenceHold → beforeCommitHoldFor → recallHoldFor
                     → executeDeskTools                (market, analysis, memory: the seat's executor)
                     → agentChartSink → executePanelTool (chart, watch, plan card: the desk panel)
          desk.ask   → openAskedChat → chatStore.queueHarnessSignal → a harness turn in that chat
```

- **Who may connect** is main's: loopback only, a Host naming the port, no Origin header (a
  browser page cannot drive it), a constant-time token check. Off by default.
- **What it may do** is the trader's: main stamps `read` or `full` from its config on every
  request (`src/services/infrastructure/agentBridgeCore.ts` › `bridgeToolNames`). Read is the
  read / compute / search tools; full is every tool the executor runs, plus `desk.ask`.
- **What it can see** is the whole desk. `desk_state` (`src/services/trade/deskState.ts` › `deskState`) answers
  with a map: how much each part holds and which tool reads it. A new store the trader can see gets a section
  there or a line in its `elsewhere` list. Keys, provider settings and private notes are never in it, and a
  store that cannot be read says so instead of reading as empty.
- **The desk's rules hold, plus one for agents.** An agent's `emit_signal` / `present_trade` is
  HELD until its session ran `trade_math` and a base rate (`setup_replay` or `setup_base_rate`;
  `src/services/infrastructure/agentBridgeCore.ts` › `agentEvidenceHold`), then gets the trader's before_commit triggers and
  the recall hold, as in the loop. The signal records `harness: agent:<name>`, and the receipt
  carries that harness's own graded record (`src/services/signals/signalTrackRecord.ts` › `signalTrackRecord`). A `skill_manage` needs a `skill_index` from an earlier call and
  the `skill_view` version, carried per agent session as the loop carries it per round. Memory
  tools obey the global memory switch. Writes land on the autonomy ledger as `agent`.
- **The live chart, under full.** Drawings, watches and plan cards (`AGENT_CHART_TOOLS`) run in
  the desk panel: `TradeChatPanel` registers its runner's `runAgentChartTool` with
  `agentChartSink`, which adds a row naming the agent and calls `executePanelTool`. With no desk
  open, the call says so. An agent may clear only model shapes, never the trader's. Market reads
  get the panel's chart snapshot, so `get_chart_view` returns the canvas on screen, and
  `inspect_chart_image` returns it as a picture (MCP image content). The timeframe, the studies and
  `decline_trade` (`AGENT_VIEW_TOOLS`) need no panel.
- **A proposal is a card.** `AGENT_CARD_TOOLS` (a risk, setting, strategy, rule, session-plan or
  trade change) go through the same sink, because the panel is what draws the card the trader
  answers. No agent can answer one.
- **August's settings** (owner ruling, 2026-12-27). `settings_read` and `settings_update`
  (`src/services/infrastructure/agentSettings.ts` › `updateAgentSettings`) exist only on the bridge.
  Paper, analysis, journal, memory, prompt and model settings change at once, through the writer
  Settings itself uses; one bad key or value and nothing moves, and each change lands on the autonomy
  ledger with its old and new value. A limit that sizes or refuses REAL trades (`limits.*`: equity,
  risk, leverage, the session guard, the caps on an exchange connection) is only proposed: it goes
  through `propose_risk_change` to a card, and the trader's confirm writes it
  (`src/hooks/useRiskChangeHandlers.ts` › `useRiskChangeHandlers`). Keys, order approval, Agent access itself and
  anything that deletes data are in neither tool
  (`src/services/infrastructure/agentSettingsCatalog.ts` › `TRADER_ONLY`). August's own seat has
  neither tool, so it still cannot move the caps on the paper account it trades. A new control in
  Settings gets a row in that catalogue or a line in that list.
- **Any chat.** `desk_state` lists the desk chats, the saved conversations and the bots;
  `desk.read` returns a chat as the trader sees it (`src/services/trade/savedChats.ts` ›
  `wholeChat`). `desk.ask` goes to the chat on screen, or opens the `chat`, `bot` or `newChat` it
  names (`src/services/infrastructure/agentBridgeService.ts` › `openAskedChat`), and
  `fullAnalysis` runs that turn as a Full analysis.
- **Never exposed:** `ask_user_input`, `suggest_next`, `load_tools` and `repo_*`
  (`BRIDGE_EXCLUDED_TOOLS`). `tests/agentBridge.test.ts` fails when a tool is neither offered nor
  on that list.
- **Several calls at once stay under the bridge's cap.** The bridge refuses a ninth open request
  (`crates/august-runtime/src/agent_bridge.rs` › `MAX_IN_FLIGHT`), so `august_analyze` (one or up to
  four timeframes) and `batch --parallel` open at most `crates/august-cli/src/lib.rs` › `DESK_WORKERS`.
- **With August closed**, the `august_offline_*` tools and the CLI's `market`, `derivatives`, `scan`,
  `watch` and `quant` read public Binance, Bybit and OKX data without a key
  (`crates/august-cli/src/headless.rs`, `crates/august-runtime/src/market_fetch.rs`). A feed that did not
  answer is `null` and named, never zero. Market structure is one Rust module, `setup_replay` included
  (`crates/august-core/src/smc.rs` › `read_smc`), pinned to `src/utils/smcStructure.ts` by
  `smc_structure.json`; draw on liquidity and calendar flags stay in the app.
- **It outlives the window.** While Agent access is on, or a standing alert or background task is running, closing the main window hides it to a
  tray icon instead of quitting (`src-tauri/src/background.rs` › `close_action`, read from
  `agent-bridge.json` in Rust through `crates/august-runtime/src/agent_bridge.rs` › `config`);
  the tray's "Open August" brings it back and "Quit" exits through `RunEvent::Exit`, which stops
  the bridge. `--background` starts the app hidden with the tray shown. The hidden renderer keeps
  answering because WebView2 starts with timer throttling, renderer backgrounding and occlusion
  detection off (`src-tauri/src/lib.rs` › `build_main_window`). The release smoke
  (`AUGUST_SMOKE_TEST=1`) never starts hidden and always quits.
- **It is the only one.** `tauri-plugin-single-instance` is the first plugin registered
  (`src-tauri/src/lib.rs` › `run`), so its setup runs before the store, the window and the bridge:
  a second launch finds the session's named mutex (keyed on the bundle identifier, so `tauri:dev`
  and an installed copy count as one app — they share `<appData>` too), forwards its command line
  and exits. The running instance decides with `src-tauri/src/background.rs` › `second_launch`: a
  plain launch calls `show_main_window`; a `--background` one (a login task) leaves the window as
  it is. The release smoke neither takes nor checks the lock (`background.rs` ›
  `Launch::single_instance`), so `scripts/installer-smoke.cjs` always drives the exe it started.
  An update's restart releases the lock in `cleanup_before_exit`.
- **It can start at login.** Off by default; the Agent access card's "Start at login" switch
  writes one value, `August Trading`, under the per-user Run key: this exe, quoted, with
  `--background` (`src-tauri/src/autostart.rs` › `login_command`). The switch shows on only when
  the stored value names THIS exe (`autostart.rs` › `entry_matches`), so an old install's entry
  never reads as on. A dev build refuses (`autostart.rs` › `supported`): a debug exe never
  registers itself. Commands: `agent_autostart_status` / `agent_autostart_set`.

### G.11 The self-hosted checkout (`repo_setup`, installed app)

The owner sets `AUGUSTTRADING_CLONE_URL`; the model never names a URL (`repo_setup` takes no
arguments). The Tauri shell does the rest, in `src-tauri/src/commands/repo.rs` › `repo_setup`
and the pure rules in `src-tauri/src/selfhost.rs` › `plan_setup`:

```
repo_setup (or first boot, no harness-src yet) ──▶ plan_setup: refuse | Clone | Build | AlreadyServing
  background job (tokio, never the main thread; returns at once — a desk tool call is capped at 20 s)
    git clone --depth 1 -- <owner URL> <appData>/harness-src
    npm ci (npm install without a lockfile) ──▶ npm run build ──▶ dist/index.html
    <appData>/harness-state.json  {cloneUrl, phase: cloning|cloned|ready, builtFor, builtAt}
  each step ──▶ Tauri event repo-setup:progress; repo_info / repo_setup carry the same `setup` object
  ready ──▶ SelfHostedAssets serves harness-src/dist on the SAME tauri:// origin ──▶ window.reload()
```

- **Serving** is decided by `serve_decision` (`src-tauri/src/selfhost.rs`): the record must say
  `ready` AND `builtFor` must equal the running version AND `dist/index.html` must exist.
  Anything else serves the installer's embedded build. Same origin, so IPC, the CSP and webview
  storage do not change when the window switches builds.
- **Updates** replace the bundle, never the clone. After an update `builtFor` no longer matches,
  so the bundled build is served, the clone (and every edit in it) stays, and `repo_info` says
  why (`servingReason`). The owner brings `harness-src` to the new version and runs `repo_setup`,
  which rebuilds and re-stamps. The app never pulls, resets or deletes the clone.
- **The repo tools** resolve `resolve_checkout`: `AUGUSTTRADING_REPO`, else (installed only) the
  recorded clone. The record lives outside the checkout, so a repo edit cannot forge it.
  `repo_list/read/write` pass every path through `resolve_repo_path` (`src-tauri/src/repo_sandbox.rs`:
  lexical AND resolved containment, so a junction out of the repo is refused; dependency, build,
  git and checkpoint trees, env files, the npm manifest, toolchain config and binaries are denied;
  Windows aliases such as `package.json.` or `app.ts:stream` are refused). A write copies the old
  bytes to `.august-checkpoints/<stamp>/` first. `repo_apply` is a background job like setup
  (`npm run --ignore-scripts typecheck` in dev, `build` + reload when self-hosted); the model
  polls it.

## H · Every arrow

| # | from → to | what crosses |
|---|---|---|
| 1 | index.html → index.tsx | mount, error handlers first `unhandledrejection src/index.tsx` › `error src/index.tsx › errorLog` |
| 2 | index.tsx → App | `StrictMode src/index.tsx › rootElement` › `ErrorBoundary src/index.tsx › rootElement` › `ToastProvider src/index.tsx › rootElement` |
| 3 | App → useSurfaceRouter | surface + journalTab + journalOpenNonce, `useSurfaceRouter src/hooks/useSurfaceRouter.ts › useSurfaceRouter` |
| 4 | useSurfaceRouter → useSurface | persisted value, key `august_surface_v1 src/hooks/useSurface.ts › KEY`, valid set `src/hooks/useSurface.ts › VALID` |
| 5 | useSurfaceRouter → appHash | `#/journal\|market\|settings\|watch` ⇄ state `parseAppHash src/hooks/useSurfaceRouter.ts › useSurfaceRouter`, serialize `serializeAppHash src/hooks/useSurfaceRouter.ts › useSurfaceRouter` |
| 6 | App → Header | content bar, rendered by `SurfaceOutlet src/components/shell/SurfaceOutlet.tsx › SurfaceOutlet` for the workspace routes |
| 7 | App → lazy screens | each wrapped in `SurfaceSkeleton src/components/shell/SurfaceOutlet.tsx › SurfaceSkeleton` — TradeView, Journal, LearnView, StrategyStudio |
| 8 | App → ShellRail | the one sidebar on every surface: the [Desk \| Chat] pill (the two desk modes' switch) + the collapse toggle, then New chat / Pinned / Recent over the account row with the one Settings gear — `ShellRail src/components/shell/ShellRail.tsx › ShellRail`, pill `LayoutSwitch src/components/shell/LayoutSwitch.tsx › LayoutPill` |
| 9 | App → SurfaceOutlet props | the workspace switch: `trade` and `agents` are ONE page — `SurfaceOutlet src/components/shell/SurfaceOutlet.tsx › SurfaceOutlet`, props `src/App.tsx › App` |
| 10 | TradeView → TradeChatPanel | the dock, inside Trade `TradeChatPanel src/components/trade/TradeView.tsx › TradeView` |
| 11 | dock bot session → the bot's answer | a bot-bound session answers through `chatTurnRunner src/services/trade/chatTurnRunner.ts › createChatTurnRunner` with the roster persona |
| 12 | bot branch → useBotMailbox | autonomous DMs: `runBotTurn src/hooks/useBotMailbox.ts › useBotMailbox` wakes the one thread |
| 13 | dock composer → analysis branch | `onRunAnalysis src/components/trade/TradeView.tsx › TradeView` → `handleRunAnalysisFromChat src/hooks/useRunAnalysisFromChat.ts › useRunAnalysisFromChat` — the Full-analysis button reaches the SAME wrapper |
| 14 | dock Full analysis → the run slot | `runFullAnalysis src/components/trade/TradeChatPanel.tsx › TradeChatPanel` → `beginRun`/`endRunOwned`; it writes **no row**, the pipeline's own messages are projected into the session. In a bot chat it is the bot's own send with the full-analysis mandate, so the persona answers in that chat |
| 15 | ChatComposer → chatTurnRunner.send | key `Enter src/components/trade/panels/ChatComposer.tsx › ChatComposer` / button `src/components/trade/panels/ChatComposer.tsx › ChatComposer` → `src/services/trade/chatTurnRunner.ts › createChatTurnRunner` |
| 16 | solo → runSeatTurn | `src/services/trade/chatTurnRunner.ts › createChatTurnRunner` (definition `runSeatTurn src/services/trade/chatTurnRunner.ts › createChatTurnRunner`) |
| 17 | runSeatTurn → the ONE turn executor | `runToolTurn src/services/trade/toolTurn.ts › runToolTurn` → `streamChatWithDeskTools src/services/trade/toolTurn.ts › runToolTurn` → `DeskToolsService` → `streamChatRequest` |
| 18 | panel → per-seat + mailbox | `runSeatTurn src/services/trade/chatTurnRunner.ts › createChatTurnRunner` · `createPanelMailbox src/services/trade/chatTurnRunner.ts › createChatTurnRunner` · `planPanelTurn src/services/trade/chatTurnRunner.ts › createChatTurnRunner` |
| 19 | systemPromptFor → prompt | `TRADE_CHAT_SYSTEM_PROMPT` + skills + strategies + profile + persona `systemPromptFor src/components/trade/TradeChatPanel.tsx › TradeChatPanel` = the blocks below, assembled at `TRADE_CHAT_SYSTEM_PROMPT src/components/trade/TradeChatPanel.tsx › TradeChatPanel` |
| 20 | every dock turn → chatStore | `mutate src/services/trade/chatStore.ts › mutate` · `beginRun src/services/trade/chatStore.ts › beginRun` |
| 21 | handleSendMessage → what answers | the fork is gone (19): a bot thread streams `useBotThread src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`, anything else runs the tool turn `src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`; the ensemble flag and the roster it fed are gone (2026-10-19) |
| 22 | the casual arms | a bot thread → `streamQuickResponse src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline` (plain transport); the desk → `runChatSurfaceTurn src/services/trade/chatSurfaceTurn.ts › runChatSurfaceTurn` → arrow 17. Tier on both via `resolveComposerEffort`; a Full-analysis send also sets `requireTools` |
| 23 | casual frames → Message.text | `applyCasualStreamUpdate src/hooks/analysisPipeline/streamThrottlers.ts › applyCasualStreamUpdate`; flush precedes the settle write useAnalysisPipeline.ts |
| 24 | ensemble → the stages that survive | see C — five of the old eight are gone from the call path, and no stage is named in the code, so no line number is claimed |
| 25 | desk tools → what a caller can reach | `executeDeskTool src/services/analysis/deskTools/internal.ts › goalArrayArg` (its allow-list is enforced at execution, not only at offer time) |
| 26 | panel tools → chart echo | `executePanelTool src/services/trade/chatTurnRunner.ts › createChatTurnRunner` is what echoes the result back into the panel |
| 27 | ~~automation tick → runAutomation~~ | DELETED (2026-10-24, owner request): the surface, the scheduler, the ration, the breaker and the bot-scoped routine executor are gone — see E |
| 29 | rooms → groupRounds | `useAgentGroups src/hooks/useAgentGroups.ts › useAgentGroups` → `streamQuickResponse src/services/providers/GenericAnalysisService.ts › streamQuickResponse` |
| 30 | model or trader → skill document | `skill_index` / `skill_write` in `executeDeskTool src/services/analysis/DeskToolsService.ts › executeDeskTool` → `writeSkillFile src/services/learning/skills/writeSkill.ts › writeSkillFile`; a create scans the library first and a near-duplicate is refused — see G.3 |
| 31 | skill document → next prompt | `rankedMatchedSkills src/services/learning/MemoryRetrievalService.ts › rankedMatchedSkills` / `getSkill src/services/learning/skills/skillFiles.ts › getSkill` for the skill named in a message — closes into 24's stage 3 |
| 32 | logged trade → memory + autopilot | `useTradeLogging src/hooks/useTradeLogging.ts › useTradeLogging` writes the journal row and the memory note → MemoryService; proposedTrade leaves outcome PENDING so the autopilot watches it |
| 33 | App messages + dock entries → one thread | `entriesForSession src/services/trade/chatThread.ts › entriesForSession` |
| 34 | chatStore → localStorage | `saveSessions src/services/trade/chatSessions.ts › saveSessions` → debounced key |
| 35 | App → profile persistence → engine | `useProfilePersistence src/hooks/useProfilePersistence.ts › useProfilePersistence` → `dbService` or `SqliteService` |
| 36 | providers → Preferences, keys encrypted | `saveProviderConfigs src/services/infrastructure/ProviderConfigService.ts › saveProviderConfigs` writes the whole roster and encrypts each key at rest on desktop |
| 37 | every provider call → the policy | GenericProviderService is configured by `providerRequestPolicy src/services/providers/GenericProviderService.ts` — the same shared module the vite dev proxy imports; the desktop's Rust port mirrors it |
| 38 | dev calls → the proxy | the dev proxy mounts `__provider_proxy vite.config.ts › devProviderProxy` |
| 39 | desktop calls → IPC → sseParser → chunks | `src/bridge/tauriBridge.ts › installTauriBridge` → Tauri command `provider_chat` (`src-tauri/src/commands/provider.rs`) → `crates/august-runtime/src/provider.rs` → `create_sse_parser` (`crates/august-core/src/sse.rs`) |
| 40 | reasoning deltas → their own field | the trace rides ON THE ROW: `thoughtProcesses src/types/message.ts › Message` is what the Thinking row draws. It is display state — never persisted. The old reasoning-corpus store (`ThinkingStoreService`) was deleted as dead weight: nothing ever read a stored trace |
| 41 | notebook writes → byte tiers | a write asks `notebookPressureAllows src/services/learning/notebook/notebookSize.ts › notebookPressureAllows` before the notebook may grow; the tiers come from utils/memoryBudget.ts and Settings Health reads memoryHealth.ts |
| 42 | heartbeat → notebook hygiene | `useLearningHeartbeat src/hooks/useLearningHeartbeat.ts › useLearningHeartbeat` → `runMemoryHygieneIfDue src/services/learning/memoryHygiene.ts › runMemoryHygieneIfDue` |
| 43 | ~~approval tray → badge~~ | DELETED (2026-11-03, owner request): the Approvals tab, its rail count and `collectApprovalItems` are gone; the queues apply themselves |
| 44 | the pane filters what it shows | `deskThread src/utils/agentThreads.ts › deskThread` — read by the dock's desk pane since the workspace merge |
| 45 | `present_trade` → a card in either home | `runPresentTrade src/services/trade/presentTradeTool.ts › runPresentTrade` ← dock sink `chatTurnRunner.ts` / desk sink `chatSurfaceTurn.ts`; gate scan starts there, the cap binds at log time (`ensureStamp src/services/trade/proposalGate.ts › ensureStamp`), and the same stamp answers for the shape of the plan — `assessPlanShape src/services/trade/proposalGate.ts › assessPlanShape` refuses an inverted one and warns on a sub-floor ratio or an out-of-band stop, per ruling (c) of E-57 §5 |
| 46 | `chatSurfaceSystemPrompt` → the desk arm's prompt | `chatSurfaceSystemPrompt src/services/trade/chatSurface/surfacePrompt.ts › chatSurfaceSystemPrompt` — mandate (`CHAT_SURFACE_SYSTEM_PROMPT src/constants/prompts/chatPrompts.ts › CHAT_SURFACE_SYSTEM_PROMPT`) + skills index + active strategies and uploaded books + memory index, read FRESH per turn; the 30 slugs printed are the 30 recorded on the row (`src/types/message.ts › Message`) |
| 47 | ~~prose that never called the tool~~ | DELETED (Phase 1, 2026-12-06): the extractor had zero production callers; a plan reaches the journal only through `present_trade` |
| 48 | ~~a scheduled run → a rationed plan~~ | DELETED with the feature; the two live turn owners still ration nothing |
| 49 | ~~a schedule's failure → the row and the toast~~ | DELETED with the feature. The rule it carried still binds anything unattended: a run that called nothing must not settle as a clean answer |
| 50 | a journal row gets its scalp/swing class | `withDetectedTradeType` (`services/analysis/ScalpDetectionService.ts`) is called where a row is built (`src/services/tracking/journalRow.ts › buildPendingRow`, `buildSettledRow`, `buildEntryNotHitRow`) — label-only, so no `validityDurationMinutes` appears and the autopilot expiry window never widens. The filter reads it at `src/components/journal/TradeLog.tsx › TradeLogContent` |
| 51 | a run records its measured cost | `recordToolTurnUsage src/utils/sessionUsage.ts › recordToolTurnUsage` is called by both turn owners — desk arm chatSurfaceTurn.ts, dock seats chatTurnRunner.ts — from the usage the wire reported per request. Learning → Session Usage reads that ledger; stage 19 left it with a reader and no writer. usageCalls distinguishes a zero-cost run from a provider that sent no usage frame |
| 52 | a finished analysis says so | `notify()` (`services/infrastructure/notify.ts`) fires when a Full-analysis send settles un-stopped (`notify src/hooks/useAnalysisPipeline.ts › useAnalysisPipeline`). Before stage 19 this came from the verdict finalizer; the old channel name CompletionNotifications was a native-only copy of the same thing, and its FILE is gone with stage 19's tranche — the only surviving mention is a comment in `services/infrastructure/notify.ts` — so the app speaks through one notifier |
| 53 | the chart gets its Entry/Stop/Target lines | `latestChartVerdict(messages)` `latestChartVerdict src/services/trade/chartData.ts › latestChartVerdict` is what App hands `TradeView` as `verdict` — the newest row carrying `Message.proposal` (what `present_trade` stamps; `proposal src/services/trade/chatSurfaceTurn.ts › runChatSurfaceTurn`), with `Message.analysis` as the fallback for pre-debate history. Red-proved: the old selector keyed on `ensembleProgress` / >1 `modelsUsed` / `debateTurns` and returned null for every tool-turn row. render-probe PASSED on 2026-10-18 after this change (zero pageerrors, every row rendered), but the probe asserts no canvas overlay levels, so the drawn Entry/Stop/Target line is still un-asserted by any gate |
| 54 | request → context window | `resolveContextWindow src/utils/contextWindow.ts › resolveContextWindow` resolves user → measured → model → assumed; `outputTokenBudget src/utils/contextWindow.ts › outputTokenBudget` and `promptTokenCeiling src/utils/contextWindow.ts › promptTokenCeiling` size the two halves of one request |
| 55 | array → compaction | `compactForWire src/services/providers/contextCompact.ts › compactForWire` → `compactMessages src/services/providers/contextCompact.ts › compactMessages`; oldest payloads, then prose, then whole rounds; `tool_calls` stay paired and the last user turn is pinned |
| 56 | tool round → bounded loop | `runDeskToolLoop src/services/analysis/DeskToolsService.ts › runDeskToolLoop`; `MAX_DESK_TOOL_ROUNDS src/services/analysis/DeskToolsService.ts › MAX_DESK_TOOL_ROUNDS` · `DESK_ROUND_MAX_TOKENS src/services/analysis/DeskToolsService.ts › DESK_ROUND_MAX_TOKENS` · `DESK_TURN_BUDGET_MS src/services/analysis/DeskToolsService.ts › DESK_TURN_BUDGET_MS` |
| 57 | tool result → artifact + payload | `storeToolArtifact src/services/analysis/toolArtifactStore.ts › storeToolArtifact` (owner-scoped; `readToolArtifact src/services/analysis/toolArtifactStore.ts › readToolArtifact`) and `saveToolPayload src/services/trade/toolPayloadStore.ts › saveToolPayload` (`readToolPayload src/services/trade/toolPayloadStore.ts › readToolPayload`) |
| 58 | tool event → transcript trail | `digestToolResult src/services/analysis/deskTools/digest.ts › unavailableDigest` → `Message.toolEvents` + `toolIds` → `ToolActivityRow`/`ChatWorkTimeline` |
| 59 | wire decision → audit row | `buildReasoningPatch src/services/providers/reasoningControls.ts › buildReasoningPatch` → `WireAuditEntry` → `WireAuditRow`; the route, tier, applied and reason are recorded per call |
| 60 | trade close → journal + autopilot | `logTradeWithFeedback src/hooks/useTradeLogging.ts › useTradeLogging` writes the row/memory note and the measured R; `register src/services/ui/OutcomeAutopilotService.ts › OutcomeAutopilotServiceClass` watches it |
| 61 | autopilot → settlement | `subscribe src/services/ui/OutcomeAutopilotService.ts › OutcomeAutopilotServiceClass` → `settlementActionFor src/utils/outcomeSettlement.ts › settlementActionFor` (automatic · shadow · confirm; 15s undo) |
| 62 | outcome → pattern memory | `calculatePnlR src/services/learning/PatternMemorySynthesisService.ts › calculatePnlR` consumes the measured outcome, never a ±1 stand-in. The skill ledger write was deleted with the ledger |
| 63 | review → digest | `runWeeklyReviewIfDue src/services/learning/weeklyReview.ts › runWeeklyReviewIfDue` · `runMonthlyReportIfDue src/services/learning/monthlyReport.ts › runMonthlyReportIfDue` — no skill draft is minted |
| 64 | ~~draft → gates → auto-apply~~ | DELETED with the skill ledger: `skill_write` is the only writer and it runs the duplicate scan itself |
| 65 | skill document → notebook → prompt | `writeSkillFile src/services/learning/skills/writeSkill.ts › writeSkillFile` writes the file; `skillIndexRows src/services/learning/skills/skillIndex.ts › skillIndexRows` returns the rows the next prompt may name |
| 66 | heartbeat → hygiene | `useLearningHeartbeat src/hooks/useLearningHeartbeat.ts › useLearningHeartbeat` → `runMemoryHygiene src/services/learning/memoryHygiene.ts › runMemoryHygiene` — writes review suggestions, purges tombstones and reports cross-store overlap; it does not rewrite skill bodies or run the sidecar lifecycle |
| 67 | failure → failure row | `toFriendlyProviderError src/services/providers/GenericProviderService.ts › errorCauseChain` preserves the cause chain → `Message.error` → `ChatFailureRow`, in both homes |
| 68 | model control → tier | `ModelChip`/`ModelMenu`; `nextEffortTier src/components/shared/effortScale.ts › nextEffortTier`; `effortDialUp src/components/shared/effortDial.ts › effortDialUp` guards the chord |
| 69 | run → corpus version | `promptCorpusVersion src/services/infrastructure/PromptOverrideService.ts › promptCorpusVersion` — stamped ONLY by the runs that resolve overrides (post-mortem diagnosis, settlement reflection); the A/B lane and its journal stamps are removed (O-140) |
| 70 | Settings → tool catalogue | `DESK_TOOL_DEFINITIONS src/services/analysis/DeskToolsService.ts › DESK_TOOL_DEFINITIONS` + `toolLabel src/services/analysis/DeskToolsService.ts › toolLabel` → `DeskToolCatalogue`, grouped by `toolKinds` |
| 71 | skills index → skill_view → the body or one bundled file | `case 'skill_view' src/services/analysis/DeskToolsService.ts › executeDeskTool` — L1 body + bundled list, L2 one flat-named file (`..` refused); `${SKILL_DIR}`/`${SESSION_ID}` substitute, Hermes aliases accepted |
| 72 | message → focused goal → a narrower toolset | `focusedGoal src/services/goals/GoalService.ts › focusedGoal` · `goalMatchesMessage src/services/goals/GoalService.ts › goalMatchesMessage` → `goalAllowedTools src/services/trade/chatSurfaceTurn.ts › runChatSurfaceTurn` → `intersectGoalPolicy src/utils/toolKinds.ts › intersectGoalPolicy` › `effectiveAllowed src/services/analysis/DeskToolsService.ts › withDeskToolsSystemPrompt`, an intersection — a goal may only narrow the seat, and narrowing to nothing leaves it `NO_TOOLS_ALLOWED src/utils/toolKinds.ts › NO_TOOLS_ALLOWED` rather than the whole desk |
| 73 | seat → goal edit → snapshot → undo | `case 'update_goal' src/services/analysis/DeskToolsService.ts › executeDeskTool` → `updateGoal src/services/goals/GoalService.ts › updateGoal` keeps the previous snapshot → `case 'restore_goal' src/services/analysis/DeskToolsService.ts › executeDeskTool` → `restoreGoal src/services/goals/GoalService.ts › restoreGoal` |
| 74 | seat → self-change → ledger | `case 'propose_self_change' src/services/analysis/DeskToolsService.ts › executeDeskTool` → `proposeKnobChange src/services/selfMod/SelfModificationService.ts › proposeKnobChange` → `writeSelfChange src/services/selfMod/SelfChangeLedger.ts › writeSelfChange`; the prompt arm is removed with the shadow tier (O-148), and config windows close via `expireSelfChanges` from the learning heartbeat |
| 75 | goal focus / undo | `focusGoal src/services/goals/GoalService.ts › focusGoal` and `revertSelfChange src/services/selfMod/SelfModificationService.ts › revertSelfChange` are desk-tool presses (`open_goal` / `restore_goal`); the rail tab that used to host them was an orphan and died with the Agents surface |

---

## Invariants people get wrong

1. There is **no `main.tsx`** — the entry is `index.tsx`.
2. There is **no `deskThread.ts` under utils** — `deskThread` is `utils/agentThreads.ts`.
3. The provider layer speaks **four** wire formats, on the web and on the desktop.
4. **There is no Approvals destination.** The destination set is exactly
   `trade | journal | agents | learn`, labelled Analyze, Journal, Agents, Learning; Learning is
   Skills → Memory → Health, and the queues that used to wait there apply themselves.
5. **`NavRail` is deleted.** The layout constants and `AccountRow` live in
   `components/shell/shellChrome.tsx`.
6. **The Agents desk is never seeded.** A fresh profile opens on the empty state; an agent exists
   only because the trader made one.
7. **One model answers a send.** No moderator turn exists; `moderatorConfig` survives only as a
   default provider.
8. **The app makes exactly one model call at settlement** (`reflectOnClosedTrade`), and it writes
   nothing on failure.
