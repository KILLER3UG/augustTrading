/**
 * chatTurnRunner — the Chart AI dock's chat orchestrator, extracted from
 * TradeChatPanel. Every function here is the service-shaped core of the
 * dock: it never touches JSX and reads/writes the conversation entirely
 * through the module store (chatStore) plus the deps object the shell hands
 * in — `createChatTurnRunner(deps)`.
 *
 * What lives here:
 * - `buildContextBlock` — the fresh market packet + on-screen + plans block
 *   every message rides (short-TTL cached per symbol).
 * - `runSeatTurn` — streams ONE seat's turn into its store entry.
 * - `maybeReviewSessions` — the fire-and-forget learning hooks after a send.
 * - `send` — the solo/panel turn orchestrator (also the RETRY path).
 * - `runFullAnalysis` — the ensemble pipeline launched from the dock.
 * - `runHarnessTurn` — one queued harness signal as a model turn.
 *
 * The panel shell keeps the session-store subscription, the UI state
 * (pickers, menus, drag), the header, the transcript render and the
 * composer. It rebuilds the runner with useMemo over the deps entries —
 * the same set `send`'s former dep array listed, with `effort`, `symbol`
 * and `interval` now explicit instead of arriving only transitively
 * through the intermediate useCallbacks.
 *
 * The LIVE-canvas desk-tool sink (`executePanelTool`) lives in
 * `panelToolExecutor`, beside the turn identity it keys every side-effect off.
 */

import type { LoggedTrade } from '../../types';
import type { Message } from '../../types/message';
import type { ProviderConfig } from '../../types/provider';
import type { ChatMessage, ContentPart } from '../providers/GenericProviderService';
// LAZY: the hybrid packet machinery (and its whole market-data subtree)
// loads on first use, not at boot (O-146). Type-only import stays free.
const hybridService = (): Promise<typeof import('../analysis/HybridIntelligenceService')> => import('../analysis/HybridIntelligenceService');
import { DESK_TOOL_NAMES, PLAN_MODE_MANDATE } from '../../utils/toolKinds';
import { collectLiveMarketContextForSymbol, collectScopedRulesForSymbol } from './scopedRulesRuntime';
import { evaluateScopedRules, formatLiveTapeHeader, type LiveTapeDrawingDistance } from './scopedRules';
import { settleDockEntry } from '../../utils/rowSettlement';
import { maybeRunAgentLearningPass, maybeRunMemoryDreamIfDue } from '../learning/learningPassWiring';
import { CHART_ACTION_TOOL_DEFS, isMarketReadTool } from '../analysis/deskToolShared';
import { chartDrawGroundingNotice, FULL_ANALYSIS_MANDATE, groundingNotice, shouldRequireTools } from './chatSurfaceTurn';
import { plausibilityNotice } from './replyPlausibility';
import { liveMarkForSymbol } from './symbolMark';
import { focusedGoal } from '../goals/GoalService';
import { buildTier0UserTurnContext, buildTradeChatContext, composeUserTurnMessage, describeChartSnapshotForModel, extractTraderQuestion } from './tradeChatContext';
import {
    describeDrawingsForModel, type ChartDrawing,
} from './chartDrawings';
import { computeAtr14, computeChartRevision, evaluateChartDrawings } from './chartGeometry';
import { DEFAULT_MAX_HISTORY_IMAGES, pruneHistoryImages } from '../providers/contextCompact';
import { runToolTurn, type ToolTurnEvents, type ToolTurnRequest } from './toolTurn';
import { executePanelTool, type PanelToolDeps, type PanelTurnContext, type PlanCapture } from './panelToolExecutor';
import { contentVersion, getSkill, listSkillFiles } from '../learning/SkillFileService';
import { cachedSkillStatusRows, touchSkillUsage } from '../learning/skillManage';
import { routeSkillsForContext } from '../learning/skillRoutingCore';
import { selectFailureEpisodes, selectPreTurnMemories } from '../learning/memoryRecallCore';
import { listDeclines } from './declineLog';
import { readSignals } from '../signals/signalLedger';
import { autopsyRowsFromSignals, classifyUtcSession } from '../learning/executionAutopsyCore';
import { getCachedCuratedMemorySnapshot } from '../learning/curatedMemory';
import { listProfileMemories } from '../learning/profileMemory';
import { skillFormatIssues } from '../../utils/skillFrontmatter';
import { parseComposerRefs, focusLineForRefs, parseSlashSkillInvocation, routeQueuedInput } from '../../utils/composerRefs';
import * as levelWatch from './levelWatchService';
import { describePlanForModel, type WatchPlan } from './tradePlanLevels';

import { recordBotTurnOutcome } from '../agents/botLearning';
import * as watchService from './watchService';
import { describeWatchesForModel } from './chartTriggers';
import { truncationNotice, withTruncationWindow } from '../../utils/finishReason';
import { sanitizeErrorText } from '../../utils/runStatus';
import { runTraderLearner } from '../learning/traderLearner';
import { getActiveUsername } from '../../utils/activeUser';
import { isPassReply } from '../agents/groupRounds';
import {
    titleFromMessage, entriesForSession, PANEL_MAX_MODELS,
} from './chatSessions';
import { generateSessionTitle, modelTitleMayReplace } from './sessionTitle';
import { saveToolPayload } from './toolPayloadStore';
import * as chatStore from './chatStore';
import * as composerInbox from './composerInboxStore';
import type { LiveEntry, LiveSession } from './chatStore';
import type { DeskToolCall, DeskToolResult } from '../analysis/deskTools/types';
import { startEntryMirror, type SoloTurnRow } from './chatTurnMirror';
import {
    panelSeats, planPanelTurn, formatRoomTranscript, parsePanelMentions, panelCouldStillBePass,
} from './chatPanel';
import { createPanelMailbox, formatDmEventLine } from '../analysis/PanelMailbox';
import type { ChartSnapshot } from '../../components/trade/TradingChart';
import type { AgentBot } from '../agents/agentRoster';
import { formatModelDisplayName } from '../../utils/providerUtils';
import { isVisionModel } from '../../utils/modelUtils';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { resolveComposerEffort, type ReasoningEffort } from '../providers/reasoningControls';
import type { Attachment } from '../../hooks/useChatAttachments';
import { recordToolTurnUsage } from '../../utils/sessionUsage';
import { noteTraderTurn } from '../learning/featureUsage';
import { createDeltaCoalescer } from '../../utils/streamCoalescerCore';
import { prepareStableSystemPrompt } from './systemPrefixCore';
import { createRunCoordinator } from './runCoordinator';
import { commitTurnRevert, splitAtRevert, stageTurnRevert } from './turnRevertStore';

export type { PanelTurnContext };

/** The dock seat's tool allow-list — the desk set PLUS the seven chart actions.
 *
 *  Naming them here is not a widening, it is what makes the offer work at all.
 *  `DeskToolsService` lists a chart-action definition only when the caller owns
 *  a live canvas AND `seatAllows(allowedTools, name)` names it, and a NON-EMPTY
 *  list is by definition a restricted one. So a list that omits them empties the
 *  chart set at that filter, and the widening step two lines later — which adds
 *  `extraDefs` back to the allow-list — has nothing left to add: the two rules
 *  cancelled each other out. This is the dock, the one home whose executor
 *  actually dispatches these calls (`executePanelTool` in panelToolExecutor, and the canvas it
 *  draws on is on screen), so the omission was the whole reason a seat answering
 *  over a live chart could tell the trader there was no canvas to draw on.
 *
 *  A focused goal still narrows this: `intersectGoalPolicy` runs against the full
 *  name list, and a goal may remove tools but never add one. */
const TRADE_TOOLS: string[] = [
    ...DESK_TOOL_NAMES,
    ...CHART_ACTION_TOOL_DEFS.map(d => d.function.name),
];

/** An image the composer attached to this turn, in the shape the runner needs. */
type ScreenshotAttachment = { kind: string; payload: string };

/**
 * Attach a screenshot to a turn — or say plainly that this seat cannot see it.
 *
 * This lives in ONE place because the two callers used to disagree, and the
 * disagreement was invisible from the outside. The solo path built a real
 * `image_url` part. The panel path built a plain string and dropped the
 * attachment entirely, while offering the user the same camera button. So in a
 * multi-seat panel — the app's headline mode — the user clicked the camera,
 * saw the screenshot in their own bubble, and every seat answered blind. No
 * error, no notice, and every measurement you would naturally take (button
 * enabled, bubble renders, model replies) is identical across both states.
 *
 * The fallback is not decoration either: a seat that cannot see images must
 * be told, or it invents a confident read of a chart it never received. A
 * panel can mix vision and text-only seats, so this is decided PER SEAT.
 */
export const userContentWithImage = (
    text: string,
    attachment: ScreenshotAttachment | undefined,
    selectedModel: string,
): string | ContentPart[] => {
    if (!attachment) return text;
    if (isVisionModel(selectedModel)) {
        return [
            { type: 'text', text },
            { type: 'image_url', image_url: { url: attachment.payload } },
        ];
    }
    return `${text}\n\n[The user attached a chart screenshot but this model cannot see images.]`;
};


/** Cap on attached text file bulk handed to the prompt. */
const MAX_FILE_CHARS = 200_000;

/** Short-TTL cache of the slow hybrid-packet pull, keyed by symbol — lets a
 *  rapid follow-up question start the model without re-fetching. The market
 *  moves, so the window is deliberately tight. */
const PACKET_CACHE_MS = 8_000;
const packetCache = new Map<string, { markdown: string; atMs: number }>();
/** Test hook: drop cached packets so a test can observe the fetch path. */
export const __clearPacketCacheForTests = (): void => packetCache.clear();

const newId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/** How long the answering work took, frozen at settle. `start` is the epoch-ms the
 *  turn began; the caller passes the timestamp captured when the entry was created,
 *  so every settle path in one turn reports the SAME duration instead of each
 *  measuring from its own `Date.now()`. Returns undefined when no start is known —
 *  the renderer then shows no duration rather than a wrong one. */
const workedMsFor = (start: number | null | undefined): number | undefined =>
    typeof start === 'number' && Number.isFinite(start) ? Math.max(0, Date.now() - start) : undefined;

/** The epoch-ms an entry was created, read back out of the live store. Used to
 *  anchor one turn's duration to when its bubble was painted rather than to each
 *  settle path's own `Date.now()`. */
const entryAtRef = (sid: string, entryId: string): number | undefined => {
    const found = chatStore.getSnapshot().sessions.find(s => s.id === sid)?.entries.find(e => e.id === entryId);
    return found?.at;
};

/** Everything the orchestrator needs from the panel shell, stated once.
 *  chatStore is imported directly (the module store — turn state is read
 *  FRESH at call time so a double-send inside one React tick still sees the
 *  run slot); React state setters, prop-driven config getters and the
 *  resolved provider objects ride in here. The shell rebuilds the runner
 *  with useMemo over exactly these entries. */
export interface ChatTurnRunnerDeps {
    /** The chart the panel is mounted under — stamped onto every turn
     *  context and every session write. */
    symbol: string;
    interval: string;
    /** The Settings memory switch: false makes the tool stream skip the
     *  pre-read hints and the executor refuse memory reads/writes. */
    memoryEnabled?: boolean;
    /** The composer's thinking-effort choice (per-session shell state). */
    effort: ReasoningEffort | 'auto';
    /** The solo model selection — stamped onto the session on send. */
    selectedChatModel: string;
    /** Levels currently drawn on the chart, forwarded to the desk tools. */
    chartLevels?: { label: string; price: number }[];
    /** The user's own drawings PLUS the model's marks — what the model reads. */
    allDrawings: ChartDrawing[];
    /** The user's logged trades (desk-tool recall + learning hooks). */
    trades: LoggedTrade[];
    /** Plain-data snapshot of everything the canvas currently displays. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** The chart's PNG capture — candles, studies and every committed drawing
     *  (the model's included). Wired on the dock only; a surface without a
     *  live canvas omits it, which keeps `inspect_chart_image` unoffered. */
    captureChartPng?: () => string | null;
    /** The fallback provider (the composer's resolved selection). */
    provider: ProviderConfig | null;
    /** Resolve a `${providerId}:${modelId}` seat to a runnable config. */
    configForSeat: (providerId: string, modelId: string) => ProviderConfig | null;
    /** The system prompt every seat of this session answers under. */
    systemPromptFor: (bot?: AgentBot, roleNote?: string) => string;
    /** Optional mid-session delta note for skills/memory added after the system prompt was frozen. */
    getIndexDeltaNote?: () => string;
    /** Roster bots (solo persona + panel agent seats). */
    bots: AgentBot[];
    /** The ACTIVE session id (runFullAnalysis reads it from the render —
     *  send and runHarnessTurn read the store fresh instead). */
    activeId: string;
    /** The composer draft — runFullAnalysis sends and clears it. */
    draft: string;
    /** The shell's render-snapshot sessions — the learning-hook review scan
     *  reads it (the turns themselves read the store FRESH instead). */
    sessions: LiveSession[];
    /** The canonical bot conversation rows (App's `messages`), LIVE. The bot
     *  answers from them through `entriesForSession` — the same merge the dock's
     *  render calls, imported rather than injected so there is no second copy
     *  to drift and no prop a future caller can forget to pass. */
    botThreadRows?: Message[];
    /** The Agents surface's thread, for a session bound by `conversationId`. Same
     *  reason as `botThreadRows`: the bot must answer from the conversation the
     *  trader is looking at, not from a copy. */
    conversationRows?: Message[];
    /** App's active conversation id corresponding to `conversationRows`, so a
     *  brand-new conversation minted mid-send never merges stale rows from the
     *  previously selected conversation in the same JS turn. */
    activeConversationId?: string | null;
    /** Composer attachment tray (read at send, cleared after). */
    attachments: Attachment[];
    /** Attached images as the analysis pipeline takes them. */
    attachedImages: () => Array<{ name: string; dataURL: string }>;
    clearAttachments: () => void;
    setDraft: (value: string) => void;
    /** Last packet fetch stamp (the composer's ctx badge). */
    setContextAt: (atMs: number) => void;
    /** Desk-tool drawing surface (draw_on_chart / mark_trade_levels). */
    addModelDrawings?: (drawings: ChartDrawing[], turn?: PanelTurnContext) => void;
    /** Clear only the model's own shapes (clear_chart_drawings scope=model). */
    clearModelDrawings?: (turn?: PanelTurnContext) => void;
    /** Clear model + user shapes (scope=all — only on the user's request). */
    clearAllDrawings?: (turn?: PanelTurnContext) => void;
    /** Report a presented plan to the harness level-watch (TradeView arms
     *  it; a later price touch comes back as a [HARNESS SIGNAL] turn). */
    onPlanPresented?: (plan: WatchPlan, turn?: PanelTurnContext) => void;
    /** Commit a bot turn asked HERE into the canonical conversation. */
    onBotTurnCommit?: (bot: AgentBot, prompt: string, answer?: string, workedMs?: number, effort?: ReasoningEffort, cards?: SoloTurnRow['cards']) => void;
    /** Commit a SOLO (desk) turn asked HERE into the conversation this session is
     *  bound to — under the entry's OWN id.
     *
     *  The id is the whole contract. `entriesForSession` keys its merge by id, so
     *  a committed row that reuses the entry id is ONE row seen from two homes,
     *  while a fresh id would append a second bubble to the very pane that just
     *  wrote it. `commitDockBotTurn` mints ids because a bot turn has no local
     *  row to match; a solo turn does.
     *
     *  Without this the merge is one-way: the pane reads the conversation but a
     *  question asked in it never lands there, so flipping the pill back made the
     *  exchange look like it had never happened.
     *
     *  It now carries the LIVE row too, not just the settled one — see
     *  `chatTurnMirror`, which exists because a turn started here was invisible
     *  to the Agents surface until it finished. */
    onSoloTurnCommit?: (row: SoloTurnRow, conversationId: string) => void;
    /** Make the conversation this dock turn belongs to the one the Agents surface
     *  is showing, minting one when the session has never had a thread.
     *
     *  A dock session started on the Trade screen had no `conversationId` at all,
     *  so nothing it said could reach the Agents surface — the two homes were two
     *  transcripts wearing one app. The caller owns conversations, so this asks
     *  it to adopt (or create) the thread and hands the id back for the session
     *  to bind. Returns null only when the host has no conversation to give, and
     *  the turn then stays dock-local rather than writing into a thread that
     *  does not exist. */
    onSyncConversation?: (conversationId?: string) => string | null;
    /** Park the rows a committed "Rewind to here" dropped, in the conversation
     *  the dock merges with (`entriesForSession`), and return the undo. Without
     *  it the dock trims its own session and the canonical rows bring the
     *  rewound turns straight back through the merge. Absent: dock-only. */
    onParkConversationRows?: (conversationId: string, rowIds: readonly string[]) => (() => void);
    /** Launches the FULL ensemble pipeline from this chat. It writes its rows
     *  into the ACTIVE conversation — the same thread the Agents surface renders —
     *  so this resolves when the run ends and carries no answer text. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Where a run that never started says why. The pipeline writes its own
     *  error bubble once it is running, so the only silent failures left are the
     *  pre-flight ones, and a button that does nothing reads as broken. */
    onAnalysisError?: (message: string) => void;
    /** Where a QUEUED follow-up or steer lands once the turn settles. The
     *  shell passes its slash-aware send, so a queued `/plan`, `/compact` or
     *  `/doctor` runs as the command it is instead of reaching the model as
     *  raw text. Absent, every queued line goes through the runner's send. */
    sendQueued?: (raw: string) => Promise<void> | void;
}

/** The three entry points the shell drives: the composer's send (and the
 *  retry chips' re-send), the Full-analysis button, and the harness-signal
 *  drain effect. */
interface ChatTurnRunner {
    send: (raw: string, retryOf?: string) => Promise<void>;
    runFullAnalysis: () => Promise<void>;
    runHarnessTurn: (signalText: string) => Promise<void>;
    /** One chart, watch or plan-card tool for an external agent (the agent
     *  bridge, through `agentChartSink`): a row in the thread on screen names
     *  the agent, then the call runs through the panel's own executor. */
    runAgentChartTool: (call: DeskToolCall, agent: string) => Promise<DeskToolResult>;
}

/**
 * The human notice line for a harness signal: the EVENT's first sentence,
 * machine-tag stripped. The signal's last line is the MODEL'S orders
 * ("Warn the user now…") and must never reach the transcript as an amber row
 * (the all-caps instruction defect stage 3 closed).
 */
const harnessNoticeLine = (signalText: string): string => {
    const firstLine = signalText.split('\n')[0]
        .replace(/^harness note \(this app, not the trader\):\s*/i, '')
        .replace(/^\[[^\]]*\]\s*/, '')
        .replace(/^⚡\s*/, '')
        .trim();
    const cut = firstLine.indexOf('. ');
    const sentence = cut === -1 ? firstLine : firstLine.slice(0, cut + 1);
    return sentence.trim();
};

/**
 * Sessions this page has already asked a model to name. ONE attempt per
 * session: the immediate `titleFromMessage` fallback is good enough to keep,
 * and a provider that cannot answer must not be re-asked after every turn.
 * Module-level because the runner is rebuilt on every composer change; a
 * per-runner set would spend a call per rebuild.
 */
const titleAsked = new Set<string>();

export const createChatTurnRunner = (deps: ChatTurnRunnerDeps): ChatTurnRunner => {
    const {
        symbol, interval, effort, selectedChatModel, chartLevels, allDrawings, trades,
        getChartSnapshot, captureChartPng, provider, configForSeat, systemPromptFor, bots, activeId, draft,
        sessions, botThreadRows, conversationRows, activeConversationId, attachments, attachedImages,
        clearAttachments, setDraft, setContextAt, addModelDrawings,
        clearModelDrawings, clearAllDrawings, onPlanPresented, onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onParkConversationRows, onRunAnalysis, onAnalysisError,
    } = deps;

    /** The tier every turn in this runner resolves to. ONE resolution, read by
     *  the transport, the tool turn and the row that records it — so a turn,
     *  its request and its transcript row cannot claim three different tiers.
     *  The runner is rebuilt when the composer's tier changes (it is a
     *  dependency of the memo that builds this), so this cannot go stale. */
    const turnEffort = resolveComposerEffort(effort, 'tradingDecision');

    const mutate = (id: string, fn: (s: LiveSession) => LiveSession): void => {
        chatStore.mutate(id, fn);
    };

    /** End a run ONLY if the store still holds THIS run's controller — the rule
     *  itself lives in chatStore beside the controller map it reads, because a
     *  queued harness flush racing this run can REPLACE the slot. */
    const endRunOwned = chatStore.endRunOwned;

    /**
     * AFTER a turn has settled: ask the configured background model to name
     * this chat, in the background. Fire-and-forget by construction — this
     * returns void, nothing awaits it, and both the `.then` and the `.catch`
     * leave the row alone when the answer is unusable or the call dies. The
     * instant `titleFromMessage` fallback is already on the row.
     *
     * The apply is guarded AGAIN at resolve time: a trader who renamed the
     * chat while the call was in flight wins, and a model that already named
     * this chat is never renamed by a later exchange.
     */
    const suggestSessionTitle = (sid: string): void => {
        if (titleAsked.has(sid)) return;
        const session = chatStore.getSnapshot().sessions.find(s => s.id === sid);
        // A group room's title is the GROUP's name, not this chat's; the model
        // must not rename someone else's room.
        if (!session || session.kind === 'group' || session.groupId) return;
        if (!modelTitleMayReplace(session.titleSource)) return;
        const answerAt = session.entries.findIndex(e => e.role === 'ai' && !e.notice && !e.streaming && e.text.trim());
        if (answerAt < 0) return;
        // The question that produced that answer — the nearest user row before
        // it, not merely the first, so a retried first turn names the right pair.
        const question = [...session.entries.slice(0, answerAt)]
            .reverse()
            .find(e => e.role === 'user' && e.text.trim() && !e.notice)?.text ?? '';
        const answer = session.entries[answerAt].text;
        if (!question || !answer) return;
        titleAsked.add(sid);
        void generateSessionTitle({ question, answer, fallback: provider })
            .then(title => {
                if (!title) return;
                chatStore.mutate(sid, s => (modelTitleMayReplace(s.titleSource)
                    ? { ...s, title, titleSource: 'model' as const }
                    : s));
            })
            .catch(() => { /* the message-derived title stays */ });
    };

    /** The live-canvas desk-tool sink's inputs (see panelToolExecutor). */
    const panelToolDeps: PanelToolDeps = {
        symbol,
        allowedTools: TRADE_TOOLS,
        trades,
        allDrawings,
        getChartSnapshot,
        captureChartPng,
        addModelDrawings,
        clearModelDrawings,
        clearAllDrawings,
        onPlanPresented,
    };

    /** Prompt-cache-safe Tier 0 chart manifest injected inside the latest user
     *  turn wrapper. When the live canvas snapshot is available, emits a compact
     *  high-signal manifest (chartRevision, liveMark, forming & last closed OHLC,
     *  ATR14, active studies, evaluated User vs AI #D1..#Dn drawings, armed plans)
     *  without dumping a 6k-token REST hybrid packet on every turn. Falls back to
     *  the REST packet only when no canvas snapshot exists. */
    const buildContextBlock = async (forSid?: string): Promise<string> => {
        const nowMs = Date.now();
        const snap = getChartSnapshot?.() ?? null;
        const plansBlock = [
            ...levelWatch.getArmedPlans()
                .filter(p => p.symbol === symbol)
                .map(p => describePlanForModel(p, levelWatch.firedLevelsFor(p.planId))),
            describeWatchesForModel(watchService.list(), nowMs),
            (await import('./triggerService')).describeTriggersForModel(nowMs),
            (await import('./backgroundTasks')).describeTasksForModel(undefined, nowMs),
        ].filter(Boolean).join('\n\n');
        const liveMarkPrice = snap?.markPrice ?? null;
        const snapCandles = snap?.candles ?? [];
        const formingCandle = snapCandles.length > 0 ? snapCandles[snapCandles.length - 1] : null;
        const { diagnosisBriefBlock } = await import('../tracking/diagnosisBrief');
        const postMortemBrief = await diagnosisBriefBlock(symbol);
        const indexDeltaNote = deps.getIndexDeltaNote?.() ?? '';

        if (snap && snapCandles.length > 0) {
            const evalCandles = snap.evalCandles && snap.evalCandles.length > 0 ? snap.evalCandles : snapCandles;
            const lastClosedBar = evalCandles.length >= 2 ? evalCandles[evalCandles.length - 2] : null;
            const priceScaleMode = snap.priceScaleMode ?? 'normal';
            const atr14 = snap.atr14 ?? computeAtr14(evalCandles);
            const activeStudies = snap.activeStudies ?? {};
            const mergedDrawings = snap.drawings.length > 0 || snap.modelDrawings.length > 0
                ? [...snap.drawings, ...snap.modelDrawings]
                : allDrawings;
            const evaluatedDrawings = evaluateChartDrawings(mergedDrawings, {
                symbol,
                activeTf: interval,
                candles: evalCandles,
                markPrice: liveMarkPrice,
                priceScaleMode,
                atr14,
                nowMs,
            });
            const revision = snap.revision ?? computeChartRevision({
                symbol,
                interval,
                priceScaleMode,
                lastClosedBarTime: lastClosedBar?.time ?? null,
                visibleRange: snap.visibleRange ?? null,
                activeStudies,
                drawings: mergedDrawings,
            });
            if (!forSid || chatStore.getActiveId() === forSid) {
                setContextAt(snap.capturedAt || nowMs);
            }
            return buildTier0UserTurnContext({
                symbol,
                interval,
                priceScaleMode,
                revision,
                capturedAtMs: snap.capturedAt || nowMs,
                liveMark: liveMarkPrice,
                formingCandle,
                lastClosedBar,
                atr14,
                activeStudies,
                visibleRange: snap.visibleRange ?? null,
                levels: snap.levels,
                evaluatedDrawings,
                plansDescription: plansBlock,
                postMortemBrief,
                indexDeltaNote,
                currentTradeCount: trades.length,
                nowMs,
            });
        }

        const onScreen = snap ? describeChartSnapshotForModel(snap) : '';
        const drawingsDescription = describeDrawingsForModel(allDrawings, { priceNow: liveMarkPrice, nowMs });
        const cached = packetCache.get(symbol);
        if (cached && nowMs - cached.atMs < PACKET_CACHE_MS) {
            return buildTradeChatContext({ symbol, interval, contextWindowTokens: provider?.contextWindowTokens, packetMarkdown: cached.markdown, fetchedAtMs: cached.atMs, drawingsDescription, onScreenDescription: onScreen, plansDescription: plansBlock, postMortemBrief, liveMarkPrice, formingCandle, currentTradeCount: trades.length });
        }
        try {
            const packet = await (await hybridService()).fetchHybridData(symbol);
            const markdown = (await hybridService()).generateHybridPromptInjection(packet, { compact: true });
            const atMs = Date.now();
            if (!forSid || chatStore.getActiveId() === forSid) {
                setContextAt(atMs);
            }
            packetCache.set(symbol, { markdown, atMs });
            return buildTradeChatContext({ symbol, interval, contextWindowTokens: provider?.contextWindowTokens, packetMarkdown: markdown, fetchedAtMs: atMs, drawingsDescription, onScreenDescription: onScreen, plansDescription: plansBlock, postMortemBrief, liveMarkPrice, formingCandle, currentTradeCount: trades.length });
        } catch {
            return buildTradeChatContext({ symbol, interval, contextWindowTokens: provider?.contextWindowTokens, packetMarkdown: '', fetchedAtMs: Date.now(), drawingsDescription, onScreenDescription: onScreen, plansDescription: plansBlock, postMortemBrief, liveMarkPrice, formingCandle, currentTradeCount: trades.length });
        }
    };

    /** Stream one seat turn into its entry; resolves with the full text. */
    const runSeatTurn = async (params: {
        sid: string;
        entryId: string;
        config: ProviderConfig;
        messages: ChatMessage[];
        mailboxSeat: string;
        mailbox?: ReturnType<typeof createPanelMailbox>;
        onMailSent?: (info: { from: string; to: string; text: string; round: number }) => void;
        /** Mirrors every side-effect (proposal/write) out to the caller so
         *  the panel loop can carry it into the shared room transcript. */
        onAction?: (label: string) => void;
        /** Panel seats: keep the bubble EMPTY while the stream could still
         *  collapse to a pure (pass), so silence never takes a visible turn. */
        hidePass?: boolean;
        /** The trader's raw question text before context/manifest wrapping. */
        rawTraderQuestion?: string;
        /** True when the turn carries the live-market grounding mandate. */
        requireTools?: boolean;
        /** Skills deterministically pre-opened for this turn (e.g. `/<skill-slug>`). */
        initialViewedSkills?: Array<{ slug: string; body: string; version?: string }>;
    }): Promise<string> => {
        const { sid, entryId, config, messages, mailboxSeat, mailbox, onMailSent, onAction, hidePass, rawTraderQuestion, requireTools, initialViewedSkills } = params;
        const controller = chatStore.getController(sid);
        if (!controller) return '';
        // One snapshot per seat turn feeds BOTH stamps (live mark + forming
        // candle) and the desk tools' context — a single consistent read of
        // what the canvas is painting as the turn starts.
        const sendSnap = getChartSnapshot?.() ?? null;
        const sendCandles = sendSnap?.candles ?? [];
        // The identity of THIS turn, frozen at start. Every panel-tool
        // side-effect (proposal card, drawings, arming) is dispatched with
        // this context — so a turn running in the background while the user
        // watches another session/symbol still writes into ITS transcript.
        const turnCtx: PanelTurnContext = { sid, entryId, symbol, interval };
        // ONE clock for every settle path in this seat turn. The entry's own `at`
        // is the honest start (stamped when the bubble was painted), so a Stop, a
        // failure and a clean finish all report the same "Analyzed for Ns".
        const turnStartedAt: number = entryAtRef(sid, entryId) ?? Date.now();
        // Token deltas are EPHEMERAL: coalesced to one publish per animation
        // frame by chatStore.mutateEphemeral, and never re-arm the 400ms save
        // debounce. Structural writes go through `mutate`, which flushes this
        // queue first so ordering is preserved exactly.
        const patch = (fn: (e: LiveEntry) => LiveEntry): void => {
            chatStore.mutateEphemeral(sid, s => ({ ...s, updatedAt: Date.now(), entries: s.entries.map(e => (e.id === entryId ? fn(e) : e)) }));
        };
        // The transport options stay HERE (they are this row's context); the
        // loop, the reasoning/echo/peel repair and the settle live in
        // services/trade/toolTurn so the Agents surface can run the same turn
        // against a canonical row instead of copying that logic.
        // The training recorder's plan tee: filled by the structured
        // present_trade sink (below), read by runToolTurn at turn end.
        const planCapture: PlanCapture = { planId: null, symbol: null, playbookId: null, snapshot: null };
        const transport: ToolTurnRequest['transport'] = {
            defaultSymbol: symbol,
            // The dock's session id — the exact key the TurnPlanPill uses.
            sessionId: sid,
            allowedTools: TRADE_TOOLS,
            goalAllowedTools: focusedGoal()?.policy.allowedTools,
            maxTokens: TASK_BUDGETS.chat,
            temperature: 0.4,
            reasoningEffort: turnEffort,
            chartInterval: interval,
            chartLevels,
            chartDrawings: allDrawings,
            liveMarkPrice: sendSnap?.markPrice ?? null,
            formingCandle: sendCandles.length > 0 ? sendCandles[sendCandles.length - 1] : null,
            // ...and re-read the canvas on every desk call. The two above are
            // frozen when the turn starts; a three-round turn can spend a
            // minute in tool calls, and a "live mark" stamped with the opening
            // tick is the same misreport the stamp exists to prevent.
            getLiveMarkPrice: () => getChartSnapshot?.()?.markPrice ?? null,
            getFormingCandle: () => {
                const cs = getChartSnapshot?.()?.candles ?? [];
                return cs.length > 0 ? cs[cs.length - 1] : null;
            },
            getChartSnapshot,
            captureChartPng,
            executePanelTool: call => executePanelTool(call, turnCtx, panelToolDeps, planCapture),
            trades,
            mailbox,
            mailboxSeat,
            mailboxRound: 0,
            onMailSent,
            planMode: chatStore.getPlanMode(sid),
            ...(initialViewedSkills?.length ? { initialViewedSkills } : {}),
        };
        // Each method here is a WRITE TO THIS ROW SHAPE, not generic turn logic.
        // High-frequency text/reasoning deltas coalesce to at most one publish
        // per frame via `createDeltaCoalescer`, flushing synchronously on every
        // tool boundary, payload, action, steer, abort, or settle so zero
        // characters are ever dropped or reordered.
        let sawMarketTool = false;
        let sawDrawTool = false;
        const deltaCoalescer = createDeltaCoalescer({
            onFlush: batch => {
                patch(e => ({
                    ...e,
                    ...(batch.text !== undefined ? { text: batch.text } : {}),
                    ...(batch.reasoningDelta ? { reasoning: (e.reasoning ?? '') + batch.reasoningDelta } : {}),
                }));
            },
        });
        const events: ToolTurnEvents = {
            setText: text => deltaCoalescer.setText(text),
            addReasoning: chunk => deltaCoalescer.appendReasoning(chunk),
            addToolCall: name => {
                deltaCoalescer.flush();
                if (isMarketReadTool(name)) sawMarketTool = true;
                if (name === 'draw_on_chart' || name === 'mark_trade_levels' || name === 'draw_tool_levels' || name === 'draw_detected') {
                    sawDrawTool = true;
                }
            },
            // Tool lines AND their ids are appended in the SAME patch. The id is
            // the only safe join key for a payload: `results` inside the desk
            // loop is assembled `[...replays, ...extra, ...forged, ...core]`, so
            // its order does not match the `calling…` lines rendered here.
            // Pairing by index would silently attach the wrong payload to a row.
            addToolLine: line => {
                deltaCoalescer.flush();
                patch(e => ({ ...e, tools: [...e.tools, line], toolIds: [...(e.toolIds ?? []), ''], liveProgress: undefined }));
            },
            addLiveToolLine: line => {
                deltaCoalescer.flush();
                patch(e => ({ ...e, liveProgress: line }));
            },
            attachPayload: payload => {
                deltaCoalescer.flush();
                // The desk loop emits the digest line before this, so the row
                // exists and `tools`/`toolIds` are already the same length.
                try {
                    saveToolPayload(payload);
                } catch {
                    // Refused or unwritable. The store has RECORDED it and the
                    // row will say so; a payload write must never take down the
                    // transcript write it is riding inside.
                }
                patch(e => {
                    const ids = [...(e.toolIds ?? [])];
                    // Keep the two arrays the same length: a payload that arrives
                    // with no matching digest line (a replay reusing an earlier
                    // call id) pads with '' rather than shifting every later id
                    // onto the wrong row.
                    while (ids.length < e.tools.length) ids.push('');
                    ids[Math.max(0, e.tools.length - 1)] = payload.toolCallId;
                    return { ...e, toolIds: ids };
                });
            },
            addAction: action => {
                deltaCoalescer.flush();
                patch(e => ({ ...e, actions: [...(e.actions ?? []), action] }));
                // Mirror the side-effect into the caller's collector so a
                // PANEL seat's next turn (and the synthesis) can SEE that a
                // peer proposed/edited something — the cross-talk the user
                // asked for around skill/memory/tool edits.
                onAction?.(`${action.ok ? action.verb : 'rejected'} ${action.tool === 'skill_write' ? `skill ${action.label}` : action.tool === 'write_memory_note' ? `memory note ${action.label}` : action.tool === 'amend_memory' ? `memory amendment ${action.label}` : action.tool === 'forge_tool' ? `tool ${action.label}` : action.label}`);
            },
        };
        const onAbortFlush = (): void => { deltaCoalescer.flush(); };
        controller.signal.addEventListener('abort', onAbortFlush, { once: true });
        // The truncation tally is per-RUN, and this is the run. Without a window
        // open, `recordFinishReason` counts nothing and a provider that stopped
        // at the token ceiling is indistinguishable from one that finished — a
        // truncated body is a SUCCESS-shaped response, so nothing else in the
        // transport reports it. Bracket the seat's turn so the line the trader
        // reads is a measured fact, not a guess from a missing sentence.
        const lastUser = [...messages].reverse().find(m => m && m.role === 'user');
        const lastUserContent = typeof lastUser?.content === 'string'
            ? lastUser.content
            : Array.isArray(lastUser?.content)
                ? lastUser.content.map(p => (typeof p === 'string' ? p : (p as { text?: string }).text ?? '')).join('\n')
                : undefined;
        const lastUserMessage = (rawTraderQuestion && rawTraderQuestion.trim())
            ? rawTraderQuestion.trim()
            : (lastUserContent ? extractTraderQuestion(lastUserContent) : undefined);
        // Per-run recorder: see chatSurfaceTurn's note and the 2026-10-27 audit L-7.
        let outcome: Awaited<ReturnType<typeof runToolTurn>>;
        let summary: Awaited<ReturnType<typeof withTruncationWindow>>['summary'];
        try {
            const wrapped = await withTruncationWindow(async (recordFinishReason) => await runToolTurn({
                config,
                messages,
                signal: controller.signal,
                startedAt: turnStartedAt,
                effort: turnEffort,
                keepTextHidden: hidePass ? panelCouldStillBePass : undefined,
                transport: {
                    ...transport,
                    onFinishReason: recordFinishReason,
                    // Mid-turn steering: the loop polls the session queue at each
                    // round boundary; the moment it consumes one, the trader's
                    // row is painted so the transcript reads in true order.
                    takeSteering: () => composerInbox.takeSteering(sid),
                    onSteered: text => {
                        deltaCoalescer.flush();
                        events.addToolLine?.('trader steered mid-turn — remaining lookups skipped');
                        chatStore.mutate(sid, st => ({
                            ...st,
                            updatedAt: Date.now(),
                            entries: [...st.entries, {
                                id: newId('u'), role: 'user' as const, text, tools: [], at: Date.now(),
                            }],
                        }));
                    },
                },
                events,
                memoryEnabled: deps.memoryEnabled !== false,
                lastUserMessage,
                capturePlan: () => (planCapture.planId
                    ? { planId: planCapture.planId, symbol: planCapture.symbol ?? '', playbookId: planCapture.playbookId, snapshot: planCapture.snapshot }
                    : null),
            }));
            outcome = wrapped.value;
            summary = wrapped.summary;
        } finally {
            controller.signal.removeEventListener('abort', onAbortFlush);
            deltaCoalescer.flush();
            chatStore.flushEphemeral(sid);
        }
        recordToolTurnUsage({
            startedAt: turnStartedAt,
            workedMs: outcome.workedMs,
            modelId: config.selectedModel,
            usage: outcome.usage,
            usageCalls: outcome.usageCalls,
            answer: outcome.text,
            seats: 1,
            rates: {
                inputUsdPer1k: config.inputUsdPer1k,
                outputUsdPer1k: config.outputUsdPer1k,
            },
        });
        // A cut-off answer is said on the row it belongs to: the seat's text
        // may end mid-sentence, and the trader must be able to tell that from
        // an answer that simply finished. A RECOVERED run is exempt — the
        // loop repaired the ceiling-hit and returned a whole answer.
        const cutOff = outcome.recoveredFromTruncation ? '' : truncationNotice(summary);
        const ungrounded = !cutOff
            ? groundingNotice({
                fullAnalysis: false,
                requireTools: requireTools === true,
                sawMarketTool,
                interrupted: outcome.interrupted,
                answer: outcome.text,
            })
            : null;
        const ungroundedDraw = !cutOff
            ? chartDrawGroundingNotice({
                sawDrawTool,
                interrupted: outcome.interrupted,
                answer: outcome.text,
            })
            : null;
        // The numbers in the prose, checked in code against the live mark and
        // the stated direction (O-162). Silent unless something is plainly wrong.
        // The levels are judged against the coin they are about: a plan this
        // turn presented names its own symbol (a ZEC plan on a BTC turn), and
        // its mark is that coin's or none — the canvas mark counts only when
        // the canvas shows that coin. Borrowing the viewed chart's price put
        // a ZEC target "98% below the live price" of BTC.
        const judgedSymbol = planCapture.symbol || symbol;
        const implausible = !cutOff
            ? plausibilityNotice({
                answer: outcome.text,
                mark: liveMarkForSymbol(judgedSymbol, getChartSnapshot?.() ?? null)
                    ?? collectLiveMarketContextForSymbol(judgedSymbol, { interval })?.markPrice
                    ?? null,
                symbol: judgedSymbol,
                interrupted: outcome.interrupted,
            })
            : null;
        // The Execution Trace row: measured facts only. The SYSTEM prefix hash
        // is the frozen prompt's own FNV (contentVersion), the delta is against
        // THIS session's previous settled turn in THIS runtime — CACHE WARM is
        // a claim the process can actually make.
        const systemMsg = messages.find(m => m.role === 'system');
        const prefixHash = contentVersion(typeof systemMsg?.content === 'string' ? systemMsg.content : '');
        const prevHash = chatStore.getTraceHash(sid);
        const cacheWarm = prevHash === null ? null : prevHash === prefixHash;
        chatStore.setTraceHash(sid, prefixHash);
        const scoped = collectScopedRulesForSymbol(symbol, { evalCandles: sendSnap?.evalCandles ?? sendSnap?.candles ?? null });
        const trace: import('./chatStore').TurnTrace = {
            prefixHash,
            cacheWarm,
            tier0Revision: getChartSnapshot?.()?.revision ?? null,
            totalMs: outcome.workedMs,
            tokensIn: outcome.usage.promptTokens,
            tokensOut: outcome.usage.completionTokens,
            gateRefusals: 0,
            ...(chatStore.getPlanMode(sid) ? { planMode: true } : {}),
            ...(scoped.activeRules.length > 0 ? { activeScopedRuleIds: scoped.activeRules.map(r => r.id) } : {}),
        };
        chatStore.mutate(sid, s => ({
            ...s,
            updatedAt: Date.now(),
            entries: s.entries.map(e => {
                if (e.id !== entryId) return e;
                const extraNotices = [outcome.notice, ungrounded, ungroundedDraw, implausible, cutOff].filter((n): n is string => Boolean(n));
                return settleDockEntry({
                    ...e,
                    trace: { ...trace, gateRefusals: e.tools.filter(t => t.includes('rejected')).length, microCompactChars: outcome.microCompactChars },
                    workedMs: outcome.workedMs,
                    // The tier the turn was sent under, so the answer row can show it.
                    // It comes out of the executor rather than being resolved again
                    // here: one turn, one tier, one source.
                    effort: outcome.effort,
                    // What the wire was actually asked, for the same reason: the
                    // answer row has to be able to say WHY a turn came back with no
                    // trace, and the transport's own decision is the only honest
                    // answer to that.
                    ...(outcome.wireAudit?.length ? { wireAudit: outcome.wireAudit } : {}),
                    ...(outcome.interrupted
                        // A stopped turn keeps whatever text was already painted: a
                        // hidden-pass seat that never spoke must not reveal its partial
                        // accumulator just because the user pressed Stop.
                        ? {}
                        : {
                            text: outcome.text,
                            reasoning: outcome.leaked
                                ? (outcome.reasoning || e.reasoning)
                                : (e.reasoning || outcome.reasoning),
                        }),
                    ...(extraNotices.length > 0 ? { tools: [...e.tools, ...extraNotices] } : {}),
                }, outcome.interrupted ? 'stopped' : 'completed');
            }),
        }));
        // Two-speed input tail via doorbell RunCoordinator: serializes queued
        // follow-ups and unpolled steers per session without idle/wake races.
        if (!outcome.interrupted) {
            const followUp = composerInbox.takeFollowUp(sid);
            const unpollutedSteer = outcome.steered ? null : composerInbox.takeSteering(sid);
            const next = followUp ?? unpollutedSteer;
            if (next) {
                const coord = createRunCoordinator<string>({
                    drain: async () => {
                        if (routeQueuedInput(next) === 'slash' && deps.sendQueued) await deps.sendQueued(next);
                        else await send(next);
                    },
                });
                coord.wake(sid, followUp ? 'input' : 'steer');
            }
        }
        return outcome.carry;
    };

    /** Trader-learner hook, fire-and-forget after each send. It distills
     *  durable habits into profile memory from the recent transcripts, using
     *  the model the trader is actually talking to — the panel's FIRST seat
     *  when several are selected, else the session's own pick. The every-2-sends
     *  cadence lives inside the learner, not here. Best-effort:
     *  no ready provider means no pass, and a throw never reaches the turn.
     *
     *  Pass-1 agent-driven learning rides the SAME hook: the background
     *  review (four Hermes signals; writes ONLY USER.md/MEMORY.md entries or
     *  a probation skill, receipted + reversible) and the periodic Dream
     *  consolidation. Both are zero-LLM, so they run even with no provider
     *  configured — the model-led learner below keeps its own gate. */
    const maybeReviewSessions = (learnerCfg: ProviderConfig | null, sid?: string): void => {
        // THE TURN JUST FINISHED. The `sessions` prop is the render snapshot
        // captured when `send` began — it cannot contain the answer settling
        // right now. Read the canonical store FRESH (the same source the title
        // hook at :382 uses), or the review evaluates the PREVIOUS turn.
        const freshSessions = chatStore.getSnapshot().sessions;
        const session = (sid ? freshSessions.find(s => s.id === sid) : undefined)
            ?? freshSessions[freshSessions.length - 1];
        // A memory-off chat (`ChatSession.memoryOff`) feeds NO post-turn
        // learning: nothing from it may become a memory, a skill or a lesson.
        if (session && session.memoryOff !== true) {
            const lastUser = [...session.entries].reverse().find(e => e.role === 'user' && e.text.trim());
            const lastAi = [...session.entries].reverse().find(e => e.role === 'ai');
            // skill_view lines rendered under the answer name the skill that
            // was opened — the review's skill-gap signal needs which ones.
            const skillsUsed = lastAi
                ? lastAi.tools
                    .map(t => /skill_view\D*([a-z0-9][a-z0-9-]*)/i.exec(t)?.[1] ?? '')
                    .filter(s => s.length > 0)
                : [];
            void maybeRunAgentLearningPass({
                sid: session.id,
                userMessage: lastUser?.text ?? '',
                assistantMessage: lastAi?.text ?? '',
                toolCallCount: lastAi?.tools.length ?? 0,
                skillsUsed,
            }).catch(() => { /* a learning pass never breaks a turn */ });
            void maybeRunMemoryDreamIfDue().catch(() => { /* best-effort */ });
        }
        const model = learnerCfg ?? provider;
        if (!model) return;
        const user = getActiveUsername();
        const reviewable = sessions
            .filter(s => s.kind !== 'group' && s.memoryOff !== true && s.entries.some(e => e.role === 'ai' && e.text.trim()))
            .map(s => ({
                id: s.id,
                transcript: s.entries
                    .filter(e => e.text.trim())
                    .map(e => `${e.role === 'user' ? 'User' : 'Assistant'}: ${e.text}`)
                    .join('\n\n'),
                atMs: s.updatedAt,
                symbol,
            }));
        if (reviewable.length > 0) {
            void runTraderLearner(user, model, reviewable.map(s => s.transcript)).catch(() => { /* best-effort */ });
        }
    };

    /** Send a message — or RETRY one: `retryOf` is the id of a previous USER
     *  entry whose answer should be regenerated. The stale answer(s) after
     *  that bubble are dropped and the turn re-runs with the same text/image
     *  and fresh live context. */
    const send = async (raw: string, retryOf?: string): Promise<void> => {
        // A trader message answering a trigger's or a task's wake counts as
        // that feature being worth answering (learning/featureUsage).
        if (!retryOf) noteTraderTurn();
        // Fresh STORE read (the pattern runHarnessTurn already uses) — never
        // the render snapshot: a key-repeat/double-click fires two sends
        // inside one React tick, and the snapshot's `busy` is still false
        // for the second one, so two runs overlap.
        const live = chatStore.getSnapshot();
        const sid = live.activeId;
        const session0 = live.sessions.find(s => s.id === sid);
        if (!session0) return;
        const retryEntry = retryOf
            ? session0.entries.find(e => e.id === retryOf && e.role === 'user')
            : undefined;
        if (retryOf && !retryEntry) return;
        // `@` refs (@#D1, @4h, @skill:slug, @plan:id) are parsed OUT of the
        // trader's words and ride the turn context as a FOCUS line — the row
        // shows the cleaned question, the model gets the priorities.
        const parsedInput = retryEntry ? null : parseComposerRefs(raw);
        const allInstalledSkills = listSkillFiles();
        const skillStatuses = cachedSkillStatusRows();
        const slashSkillInv = retryEntry
            ? null
            : parseSlashSkillInvocation(
                parsedInput?.cleaned ?? raw,
                allInstalledSkills
                    .filter(sk => skillStatuses[sk.slug]?.status !== 'archived')
                    .map(sk => sk.slug),
            );
        const invokedSkill = slashSkillInv ? getSkill(slashSkillInv.slug) : null;
        if (invokedSkill) {
            void touchSkillUsage(invokedSkill.slug).catch(() => { /* best-effort */ });
        }
        const initialViewedSkills = invokedSkill
            ? [{ slug: invokedSkill.slug, body: invokedSkill.body, version: invokedSkill.version }]
            : undefined;
        const invokedSkillBlock = invokedSkill
            ? `[INVOKED PLAYBOOK — /${invokedSkill.slug} (${invokedSkill.name}, v${invokedSkill.version}) — loaded deterministically by slash trigger]\n${invokedSkill.body}`
            : '';
        const visibleUserText = retryEntry
            ? (retryEntry.text === '(chart screenshot)' ? '' : retryEntry.text.trim())
            : (parsedInput?.cleaned.trim() || raw.trim());
        const text = visibleUserText;
        const modelQuestionText = invokedSkill
            ? (slashSkillInv?.rest || `Apply /${invokedSkill.slug} to ${symbol} ${interval}.`)
            : text;
        const requireTools = shouldRequireTools(modelQuestionText, false);
        const refFocusLine = parsedInput ? focusLineForRefs(parsedInput.refs) : '';
        const planModeTail = chatStore.getPlanMode(sid) ? PLAN_MODE_MANDATE : '';
        const snapForRules = getChartSnapshot?.() ?? null;
        const liveCtx = collectLiveMarketContextForSymbol(symbol, {
            evalCandles: snapForRules?.evalCandles ?? snapForRules?.candles ?? null,
            interval,
            markPrice: snapForRules?.markPrice ?? null,
        });
        const liveTapeDrawings: LiveTapeDrawingDistance[] = [];
        for (let idx = 0; idx < (allDrawings ?? []).length; idx += 1) {
            const d = allDrawings[idx];
            const anchorPrice = typeof d?.points?.[0]?.p === 'number' && Number.isFinite(d.points[0].p)
                ? d.points[0].p
                : null;
            if (anchorPrice !== null) {
                const isAgentShape = d.origin === 'agent';
                const shortId = isAgentShape
                    ? (d.label?.trim() || 'AI level')
                    : (d.shortId?.trim() || `#D${idx + 1}`);
                const label = isAgentShape ? undefined : d.label;
                liveTapeDrawings.push({ shortId, ...(label ? { label } : {}), price: anchorPrice });
            }
        }
        const liveTapeTail = formatLiveTapeHeader({
            symbol: liveCtx.symbol,
            interval,
            markPrice: liveCtx.markPrice ?? snapForRules?.markPrice ?? null,
            session: liveCtx.session,
            regime: liveCtx.regime,
            regimesByTf: liveCtx.regimesByTf,
            fundingRate: liveCtx.fundingRate,
            paperHeat: liveCtx.paperHeat,
            equityBasis: liveCtx.equityBasis,
            drawings: liveTapeDrawings,
        });
        const scopedTail = evaluateScopedRules({
            regime: liveCtx.regime,
            fundingRate: liveCtx.fundingRate,
            dailyDrawdownPct: liveCtx.dailyDrawdownPct,
            killSwitchActive: liveCtx.killSwitchActive,
            maxDailyDrawdownPct: liveCtx.maxDailyDrawdownPct,
        }).promptTailBlock;
        const skillRoutingTail = routeSkillsForContext(
            allInstalledSkills
                .filter(sk => !invokedSkill || sk.slug !== invokedSkill.slug)
                .map(sk => ({
                    slug: sk.slug,
                    name: sk.name,
                    description: sk.description,
                    content: sk.file.content,
                    status: skillStatuses[sk.slug]?.status,
                    formatIssues: skillFormatIssues(sk.file.content).map(i => i.what),
                })),
            {
                symbol: liveCtx.symbol,
                session: liveCtx.session,
                nowMs: liveCtx.nowMs,
                regime: liveCtx.regime,
                fundingRate: liveCtx.fundingRate,
                dailyDrawdownPct: liveCtx.dailyDrawdownPct,
                killSwitchActive: liveCtx.killSwitchActive,
            },
        ).promptTailBlock;
        const memoryRecallTail = deps.memoryEnabled !== false
            ? selectPreTurnMemories({
                symbol: liveCtx.symbol,
                session: liveCtx.session,
                regime: liveCtx.regime,
                memoryMd: getCachedCuratedMemorySnapshot().memoryMd,
                profileEntries: listProfileMemories(),
                maxItems: 3,
            }).promptTailBlock
            : '';
        const failureRecallTail = deps.memoryEnabled !== false
            ? selectFailureEpisodes({
                symbol: liveCtx.symbol,
                session: liveCtx.session,
                regime: liveCtx.regime,
                declines: listDeclines(),
                immediateStopOuts: autopsyRowsFromSignals(readSignals()).map(r => ({
                    id: r.id,
                    symbol: r.symbol,
                    direction: r.direction,
                    outcomeR: r.outcomeR,
                    mfeR: r.mfeR,
                    regime: r.regime,
                    session: classifyUtcSession(r.openedAtMs),
                    closedAtMs: r.closedAtMs,
                    playbook: r.playbook,
                })),
                maxItems: 2,
            }).promptTailBlock
            : '';
        // THE TURN LAYOUT (prompt-structure ruling): facts in trust order, then
        // the turn's instructions LAST, next to the question they govern.
        //   1. <live_tape>        — the freshest code facts (leads the turn)
        //   2. the chart context  — packet, on-screen, plans, rules (buildContextBlock)
        //   3. evidence           — scoped rules, routed skills, <recalled_memory>, failures, an invoked skill
        //   4. directives         — @-ref focus, the full-analysis mandate, Plan Mode
        // Before this, <live_tape> trailed the packet it outranks, and the
        // mandate sat between the tape and the memory it was meant to govern.
        const evidenceTail = [
            scopedTail,
            skillRoutingTail,
            memoryRecallTail,
            failureRecallTail,
            invokedSkillBlock,
        ].filter(Boolean).join('\n\n');
        const directiveTail = [
            refFocusLine,
            requireTools ? FULL_ANALYSIS_MANDATE.trim() : '',
            planModeTail,
        ].filter(Boolean).join('\n\n');
        const sentAttachments: Attachment[] = retryEntry
            ? (retryEntry.image ? [{ id: newId('at'), kind: 'image', name: 'chart.png', payload: retryEntry.image }] : [])
            : attachments;
        if ((!text && sentAttachments.length === 0 && !retryEntry) || live.running[sid]) return;
        // A run belongs to the thread, not to the surface that typed it. While
        // the Agents surface is answering IN THIS CONVERSATION, a second send from
        // the dock would put two writers on one answer — so the dock refuses,
        // exactly as it refuses against its own running session above.
        if (session0.conversationId && chatStore.isConversationRunning(session0.conversationId)) return;
        if (!provider) return;
        if (retryEntry) {
            // Drop the stale answer(s) AFTER the original user bubble — the
            // branch restarts from that message.
            mutate(sid, s => {
                const idx = s.entries.findIndex(e => e.id === retryEntry.id);
                return idx < 0 ? s : { ...s, updatedAt: Date.now(), entries: s.entries.slice(0, idx + 1) };
            });
        } else {
            setDraft('');
            clearAttachments();
        }
        const session = session0;
        // ONE conversation, two homes. A solo dock turn always speaks into a
        // thread the Agents surface can open: a session that never had one adopts
        // (or mints) it here, and a session that has one makes sure the Chat
        // surface is LOOKING at it — otherwise switching across showed an older
        // thread and the exchange you were mid-way through was nowhere.
        // Bot sessions are excluded (their thread is the bot's conversation,
        // committed by `onBotTurnCommit`) and panels are rooms, not threads.
        let turnConversationId = session.conversationId;
        if (session.kind !== 'panel' && !session.botId && onSyncConversation) {
            const synced = onSyncConversation(turnConversationId);
            if (synced && synced !== session.conversationId) {
                turnConversationId = synced;
                mutate(sid, s => (s.conversationId === synced ? s : { ...s, conversationId: synced }));
            }
        }
        // WHO DOES THE LEARNING: this session's model — a panel's FIRST seat
        // when several are selected, else the bot's pick, else the session's
        // own provider. It rides the learner hook fired from the finally block.
        const learnerSeat = session.kind === 'panel' ? session.panelModels?.[0] : undefined;
        const learnerBot = session.botId ? bots.find(b => b.id === session.botId) : undefined;
        const learnerCfg = (learnerSeat ? configForSeat(learnerSeat.providerId, learnerSeat.modelId) : null)
            ?? (learnerBot ? configForSeat(learnerBot.providerId, learnerBot.modelId) : null)
            ?? (session.kind !== 'panel' ? provider : null);
        // Retry: the model's history is everything BEFORE the retried bubble
        // (its stale answers are gone from the store too).
        // The bot answers from the SAME conversation the trader is looking at.
        // Reading the raw session here is what let a turn said in the Chat
        // surface reach the trader but never reach the bot: two views of one
        // conversation, which is the split this merge exists to remove.
        const canUseCanonicalRows = !!(
            turnConversationId
            && session.conversationId === turnConversationId
            && (!activeConversationId || turnConversationId === activeConversationId)
        );
        const conversation = entriesForSession(
            session.entries,
            session.botId && bots.some(b => b.id === session.botId)
                ? botThreadRows
                : (canUseCanonicalRows ? conversationRows : undefined),
        );
        // "REWIND TO HERE" COMMITS HERE — once, for every session kind, past
        // every refusal above (a refused send leaves the rewind staged) and
        // BEFORE the history is cut and the optimistic rows are painted. The
        // split runs over the merged thread the transcript dimmed, so the rows
        // the trader saw dimmed are the rows that leave: from the dock session,
        // from the conversation it merges with (parked, never deleted — or the
        // merge would put them back), and from this request. A retry is its own
        // branch point and leaves a staged rewind for the trader to send or undo.
        const committedRevert = retryEntry ? null : commitTurnRevert(sid);
        const { kept: liveConversation, rewound } = committedRevert
            ? splitAtRevert(conversation, committedRevert.entryId)
            : { kept: conversation, rewound: [] };
        const rewoundIds = new Set(rewound.map(e => e.id));
        const rewoundLocal = session.entries.filter(e => rewoundIds.has(e.id));
        let unparkRewound: (() => void) | null = null;
        if (rewoundIds.size > 0) {
            mutate(sid, s => ({ ...s, updatedAt: Date.now(), entries: s.entries.filter(e => !rewoundIds.has(e.id)) }));
            // A bot session reads its thread out of App's ACTIVE conversation;
            // any other session merges with the one it is bound to (a solo
            // turn just synced it). An unbound panel room has none, so only its
            // own rows move.
            const parkIn = session.botId ? activeConversationId : turnConversationId;
            if (parkIn && onParkConversationRows) unparkRewound = onParkConversationRows(parkIn, [...rewoundIds]);
        }
        /** The replacement never reached the model (stopped during the context
         *  fetch): put the rewound turns back, re-stage the rewind and return
         *  the trader's words to the composer — as if send had not been hit. */
        const rollBackRewind = (): void => {
            if (!committedRevert) return;
            if (rewoundLocal.length > 0) {
                mutate(sid, s => {
                    const have = new Set(s.entries.map(e => e.id));
                    return { ...s, entries: [...s.entries, ...rewoundLocal.filter(e => !have.has(e.id))] };
                });
            }
            unparkRewound?.();
            stageTurnRevert(sid, committedRevert.entryId, committedRevert.promptText);
            setDraft(raw);
        };
        const retryIdx = retryEntry ? liveConversation.findIndex(e => e.id === retryEntry.id) : -1;
        const history = retryIdx >= 0 ? liveConversation.slice(0, retryIdx) : liveConversation;
        const imageAttachment = sentAttachments.find(a => a.kind === 'image');
        const fileBlocks = sentAttachments.filter(a => a.kind === 'file')
            .map(a => `\n\n[ATTACHED FILE — ${a.name}]\n${a.payload.slice(0, MAX_FILE_CHARS)}`)
            .join('');
        const userEntry: LiveEntry = { id: retryEntry?.id ?? newId('u'), role: 'user', text: text || '(chart screenshot)', tools: [], image: imageAttachment?.payload, at: Date.now() };
        // The controller is armed (and registered in the store, keyed by
        // session) BEFORE the context fetch so a stop click during the
        // network-bound packet pull already kills the turn — and so the run
        // keeps streaming into the store even if the panel unmounts.
        const controller = new AbortController();
        chatStore.beginRun(sid, controller);
        // The SAME controller, registered under the CONVERSATION too. The two
        // homes key their run registries differently on purpose (a session id
        // and a conversation id must not collide), but a thread that is
        // answering must read as busy from either home: this is what lets the
        // Agents surface's Stop reach a run started here, and what lights the
        // rail's "still working" badge for it. Solo turns only — a panel is a
        // room, and a bot session's thread is committed by its own path.
        const registersConversation = session.kind !== 'panel' && !session.botId && !!turnConversationId;
        if (registersConversation && turnConversationId) {
            chatStore.beginConversationRun(turnConversationId, controller);
        }
        // Paint the transcript NOW, before the packet fetch: the user's
        // bubble + a "Thinking…" placeholder appear the instant they hit send,
        // so the dock never looks dead during the network round-trip. Solo
        // appends its streaming AI entry up front; panel seats stream into
        // their own entries added later in the loop.
        const isSolo = session.kind !== 'panel';
        const soloAiEntry: LiveEntry = { id: newId('a'), role: 'ai', text: '', tools: [], streaming: true, at: Date.now() };
        // The solo turn's clock, from the bubble's own stamp — every settle path
        // in this turn reports the SAME duration.
        const soloStartedAt: number | undefined = soloAiEntry.at;
        mutate(sid, s => ({
            ...s,
            // The INSTANT fallback, first line of the question — the model's
            // own name replaces it a moment later (suggestSessionTitle). A
            // trader's rename is never overwritten, and a later turn keeps
            // whatever name the row already carries.
            ...(s.titleSource === 'user' || s.entries.some(e => e.role === 'user')
                ? {}
                : { title: titleFromMessage(text), titleSource: 'message' as const }),
            updatedAt: Date.now(),
            // Bind the session to the chart + composer state it was asked
            // under, so re-opening it later restores exactly this setup.
            symbol,
            interval,
            effort,
            ...(isSolo && !session.botId && selectedChatModel ? { soloModel: selectedChatModel } : {}),
            entries: [...s.entries, ...(retryEntry ? [] : [userEntry]), ...(isSolo ? [soloAiEntry] : [])],
        }));
        const contextBlockRaw = await buildContextBlock(sid);
        const contextBlock = [liveTapeTail, contextBlockRaw, evidenceTail, directiveTail]
            .filter(Boolean).join('\n\n');
        if (controller.signal.aborted) {
            // Stopped during the fetch — undo the optimistic bubbles (a
            // retried user bubble stays; only the fresh answer is removed).
            mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== soloAiEntry.id && (retryEntry || e.id !== userEntry.id)) }));
            rollBackRewind();
            endRunOwned(sid, controller);
            // And release the CONVERSATION registration armed above, or this
            // thread stays busy forever: the run is over, but every home still
            // reads `conversationRunning` and offers a Stop for a turn that
            // already ended — which is what made a stopped dock turn block the
            // Agents surface's composer for the rest of the session.
            if (registersConversation && turnConversationId) {
                chatStore.endConversationRunOwned(turnConversationId, controller);
            }
            return;
        }
        const userText = composeUserTurnMessage({
            contextBlock,
            fileBlocks,
            traderQuestion: modelQuestionText,
        });

        // ── SOLO (optionally bound to a roster bot persona) ────────────────
        if (isSolo) {
            const aiEntry = soloAiEntry;
            const bot = bots.find(b => b.id === session.botId);
            const soloProvider = bot
                ? (configForSeat(bot.providerId, bot.modelId) ?? provider)
                : provider;
            const rawSystemPrompt = systemPromptFor(bot);
            const dynamicSplitIdx = rawSystemPrompt.indexOf('\n\n**SKILLS');
            // The rows the request below re-sends behind the prefix (its last ten).
            const sentHistoryChars = history.slice(-10).reduce((n, e) => n + e.text.length, 0);
            const stablePrepared = dynamicSplitIdx > 0
                ? prepareStableSystemPrompt(sid, rawSystemPrompt.slice(0, dynamicSplitIdx), [
                    { key: 'dynamic_context', content: rawSystemPrompt.slice(dynamicSplitIdx + 2) },
                ], sentHistoryChars)
                : prepareStableSystemPrompt(sid, rawSystemPrompt, [], sentHistoryChars);
            const systemPrompt = stablePrepared.system;
            const userContent = userContentWithImage(userText, imageAttachment, soloProvider.selectedModel);
            // Solo answers carry the seat label, so returning to a session
            // shows who said each line (the renderer the panel seats already
            // use). A bot-bound session names the AGENT, not the slug: the
            // same bot answers at the desk under its name, and one answer
            // claimed by model here and by identity there is two claims.
            mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id ? { ...en, speaker: bot?.name ?? `${soloProvider.id}:${soloProvider.selectedModel}` } : en)) }));

            // Commit the QUESTION to the conversation that owns it, so the
            // Agents surface shows the exchange while it is still being answered
            // rather than after. The dock's composer writes into the chat
            // session, not into `messages`, so unlike the Agents surface there is
            // no trader's row already waiting to be claimed.
            if (bot) onBotTurnCommit?.(bot, text);
            else if (turnConversationId) {
                onSoloTurnCommit?.({ id: userEntry.id, role: 'user', text, at: userEntry.at }, turnConversationId);
            }
            // THE LIVE MIRROR. Without it the conversation gained this turn's
            // answer only when it settled, so crossing to the Agents surface
            // mid-generation showed the question and a silent thread. The mirror
            // copies this entry into the conversation under the same id, and
            // `finally` stops it — which flushes, so a stopped or failed turn
            // cannot leave a row claiming to still be streaming.
            const mirror = !bot && turnConversationId && onSoloTurnCommit
                ? startEntryMirror({
                    sid,
                    entryId: aiEntry.id,
                    conversationId: turnConversationId,
                    speakerKey: soloProvider.id,
                    commit: onSoloTurnCommit,
                })
                : null;
            // History carries its images. The user attached a chart two turns
            // ago and asked "what about that pattern?" — the screenshot was
            // stored on the entry all along (StoredChatEntry.image, which is why
            // RETRY could recover it), but the history rebuild read e.text
            // alone, so the follow-up was answered blind by a model that had
            // just been shown the chart. Rebuilt through the same helper as the
            // live turn, so a prior image is re-sent as a real part and a
            // text-only seat is told it is there rather than not knowing.
            const rawMessages: ChatMessage[] = [
                { role: 'system', content: systemPrompt },
                ...history.slice(-10).flatMap(e => {
                    if (!e.text.trim() && !e.image) return [];
                    const role = e.role === 'user' ? 'user' : 'assistant';
                    const content = e.role === 'user' && e.image
                        ? userContentWithImage(e.text, { kind: 'image', payload: e.image }, soloProvider.selectedModel)
                        : e.text;
                    return [{ role, content } as ChatMessage];
                }),
                ...(stablePrepared.delta ? [{ role: 'user' as const, content: stablePrepared.delta }] : []),
                { role: 'user', content: userContent },
            ];
            const messages = pruneHistoryImages(rawMessages, DEFAULT_MAX_HISTORY_IMAGES).messages;
            try {
                await runSeatTurn({ sid, entryId: aiEntry.id, config: soloProvider, messages, mailboxSeat: '', rawTraderQuestion: modelQuestionText, requireTools, initialViewedSkills });
            } catch (e) {
                // An explicit Stop throws a transport AbortError — that is a
                // user action, not a failure: the bubble keeps what streamed
                // (already settled by runSeatTurn) instead of being stamped
                // with a failure row.
                if (!controller.signal.aborted) {
                    // The CANONICAL sanitizer (utils/runStatus), the same one the
                    // Agents surface uses: an unredacted provider message can carry
                    // a credential-shaped token, and this string is persisted into
                    // the session and out into a backup.
                    const message = sanitizeErrorText(e);
                    // The REAL reason, in the ERROR field and not the text: a
                    // failed turn written into the answer reads as though the
                    // seat had said the app's own hint, and it was committed to
                    // the bot's memory as if it were an answer.
                    //
                    // It is stamped whether or not prose arrived. The old
                    // `&& !en.text` guard meant a turn that streamed
                    // "Long BTC above 65,000, stop 64,200, target…" and then
                    // FAILED kept the half-sentence looking like finished advice,
                    // with the missing half exactly where the risk numbers were.
                    // A row with text is stamped `interrupted` too, so the dock
                    // renders the one "Run stopped" card with the reason in it —
                    // prose and failure, never prose alone.
                    mutate(sid, s => ({
                        ...s,
                        entries: s.entries.map(en => en.id === aiEntry.id
                            ? settleDockEntry({
                                ...en,
                                workedMs: workedMsFor(soloStartedAt),
                            }, 'failed', { error: message, hasText: !!(en.text && en.text.trim()) })
                            : en),
                    }));
                }
            } finally {
                mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id ? settleDockEntry({ ...en, ...(en.workedMs === undefined ? { workedMs: workedMsFor(soloStartedAt) } : {}) }, 'completed') : en)) }));
                endRunOwned(sid, controller);
                maybeReviewSessions(learnerCfg, sid);
                // THE TURN HAS TO TEACH THE BOT. `recordBotTurnOutcome` writes
                // the lesson into this bot's own memory.md and feeds a closed
                // bot-authored trade into the shared skills/evidence path. The
                // mailbox and the group rooms both call it on
                // every reply — this dock did not, so asking a bot something
                // in Chart AI taught it NOTHING, while the same question in
                // the Agents surface did. A bot's memory was whichever surface
                // you happened to use, which is not a property anyone would
                // defend.
                //
                // Fire-and-forget on purpose, matching all three siblings: a
                // failed lesson write must never turn a delivered answer into
                // a failed turn.
                const usernameNow = getActiveUsername();
                const settledText = chatStore.getSnapshot().sessions
                    .find(x => x.id === sid)?.entries.find(en => en.id === aiEntry.id)?.text ?? '';
                // Only a real answer is committed. The stop placeholder and
                // the "could not answer" text would put a failed turn into
                // the conversation as though the seat had said something.
                const settled = !!settledText.trim() && !/^Running the full ensemble/.test(settledText);
                if (bot) {
                    if (settled) {
                        // F10: the entry's decision cards mirror onto the
                        // canonical Message, so a reload hydrates them.
                        const entry = chatStore.getSnapshot().sessions.find(x => x.id === sid)?.entries.find(e => e.id === aiEntry.id);
                        const cards = entry ? {
                            ...(entry.proposal ? { proposal: entry.proposal } : {}),
                            ...(entry.settlementCorrection ? { settlementCorrection: entry.settlementCorrection } : {}),
                            ...(entry.tradeAction ? { tradeAction: entry.tradeAction } : {}),
                            ...(entry.riskChange ? { riskChange: entry.riskChange } : {}),
                            ...(entry.aiSettingChange ? { aiSettingChange: entry.aiSettingChange } : {}),
                            ...(entry.strategyActivation ? { strategyActivation: entry.strategyActivation } : {}),
                            ...(entry.sessionPlan ? { sessionPlan: entry.sessionPlan } : {}),
                            ...(entry.ruleProposal ? { ruleProposal: entry.ruleProposal } : {}),
                            ...(entry.statsCard ? { statsCard: entry.statsCard } : {}),
                        } : undefined;
                        onBotTurnCommit?.(bot, text, settledText, workedMsFor(soloStartedAt), turnEffort, Object.keys(cards ?? {}).length > 0 ? cards : undefined);
                    }
                } else if (settled && turnConversationId) {
                    // Under the id the pane is ALREADY showing this answer by, so
                    // the Chat thread gains the row and this pane does not double
                    // it — see `onSoloTurnCommit`. `streaming: false` is said here
                    // as well as by the mirror's flush: a host with no mirror must
                    // still settle the row it was given.
                    onSoloTurnCommit?.(
                        { id: aiEntry.id, role: 'ai', text: settledText, streaming: false, workedMs: workedMsFor(soloStartedAt), effort: turnEffort },
                        turnConversationId,
                    );
                }
                // Stops the mirror and flushes the entry's final state — the
                // settled text, or the error and `streaming: false` of a turn
                // that never answered. Nothing may leave a live row in the
                // conversation once this run is over.
                mirror?.stop();
                if (registersConversation && turnConversationId) {
                    // Owned release: a pipeline run that took this conversation
                    // in the meantime keeps its own registration.
                    chatStore.endConversationRunOwned(turnConversationId, controller);
                }
                // The exchange has settled (the row above is `streaming: false`).
                // This only STARTS the model-title call; it returns immediately.
                suggestSessionTitle(sid);
                if (bot && usernameNow) {
                    const answered = chatStore.getSnapshot().sessions
                        .find(x => x.id === sid)?.entries.find(en => en.id === aiEntry.id)?.text ?? '';
                    if (answered.trim()) {
                        void recordBotTurnOutcome(bot, text, answered, {
                            username: usernameNow,
                            trades,
                        });
                    }
                }
            }
            return;
        }

        // ── PANEL: up to 5 models, one request, cross-talk + synthesis ─────
        const seats = panelSeats(session, formatModelDisplayName, id => bots.find(b => b.id === id)?.name);
        if (seats.length < 2) {
            // Say it out loud — a bare return left the user staring at their
            // own message (and leaked the run controller armed above). The
            // user bubble is already painted (optimistic), so just append the
            // notice. A rewind this send committed is undone first: nothing
            // was asked, so nothing may be dropped — the bubble leaves, the
            // turns come back, and the words return to the composer.
            if (committedRevert) {
                mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== userEntry.id) }));
                rollBackRewind();
            }
            mutate(sid, s => ({
                ...s,
                entries: [...s.entries, {
                    id: newId('n'), role: 'ai' as const, text: '',
                    tools: ['This panel has fewer than 2 usable seats — add models or agents in the panel picker above.'],
                    notice: true,
                }],
            }));
            endRunOwned(sid, controller);
            return;
        }
        const mailbox = createPanelMailbox(seats.map(s => s.name));
        const spoken: string[] = [];
        const unavailableNotified = new Set<string>();
        // Seats a prior speaker @mentioned but hasn't talked yet — they jump
        // the round-robin queue so cross-talk actually routes.
        const pull: string[] = [];
        const room: { seatId: string; text: string; synthesis?: boolean }[] = [];
        const nameFor = (seatId: string): string => seats.find(s => s.id === seatId)?.name ?? seatId;
        // The user bubble was already painted optimistically above; seats
        // stream into their own entries appended inside the loop.
        try {
            for (let guard = 0; guard < PANEL_MAX_MODELS + 2; guard += 1) {
                const plan = planPanelTurn(seats, spoken, pull);
                if (!plan.seat) break;
                const seat = plan.seat;
                const seatBot = seat.botId ? bots.find(b => b.id === seat.botId) : undefined;
                // An agent seat answers with its OWN model first: the panel was
                // configured with the model, but the roster may since have
                // moved the bot — the bot's current pair is the truer read.
                const seatConfig = configForSeat(seat.providerId, seat.modelId)
                    ?? (seatBot ? configForSeat(seatBot.providerId, seatBot.modelId) : null);
                if (!seatConfig) {
                    // The seat's provider/model vanished from Settings — say so
                    // in the transcript; a silent skip looked like a hang.
                    // Once per seat (the synthesis pass would repeat it).
                    spoken.push(seat.id);
                    if (!unavailableNotified.has(seat.id)) {
                        unavailableNotified.add(seat.id);
                        mutate(sid, s => ({ ...s, entries: [...s.entries, {
                            id: newId('n'), role: 'ai' as const, text: '', streaming: false, notice: true,
                            speaker: seat.name,
                            tools: [`Seat unavailable — "${seat.name}" is no longer configured (Settings → Providers). Remove it or re-add its model.`],
                        }] }));
                    }
                    continue;
                }
                const roomTranscript = formatRoomTranscript(room, nameFor);
                const turnIntro = plan.isSynthesis
                    ? 'You are the LAST seat. Write ONE final answer for the user that synthesizes the whole panel above: agree where they agree, name where they disagree, and give the single actionable read of this chart. Keep every memory/skill/tool proposal you make explicitly labeled.'
                    : roomTranscript
                        ? 'Answer the user for this chart. Other seats already spoke (shown above) — build on or rebut their read, do not repeat it. You can @Name another seat to pull it into the conversation next, or send_message to a peer seat by name mid-turn to compare a number.'
                        : 'You are the first seat to answer for this chart.';
                const userMsg = composeUserTurnMessage({
                    contextBlock,
                    fileBlocks,
                    extraContext: [turnIntro, roomTranscript].filter(Boolean).join('\n\n'),
                    traderQuestion: text,
                });
                const aiEntry: LiveEntry = {
                    id: newId('a'), role: 'ai', text: '', tools: [], streaming: true,
                    speaker: seat.name,
                    at: Date.now(),
                };
                mutate(sid, s => ({ ...s, entries: [...s.entries, aiEntry] }));
                // An agent seat keeps its own mandate AND the panel's: the seat
                // still has to know it is one voice among N on this chart, which
                // the roster persona alone never says.
                const panelMandate = `You are "${seat.name}" on a ${seats.length}-seat chart panel. Seats: ${seats.map(x => x.name).join(', ')}.`;
                // The panel used to pass a bare string here and drop the
                // screenshot on the floor: the user attached a chart, saw it
                // in their own bubble, and every seat answered without it.
                // Decided per seat, because a panel can mix vision and
                // text-only models, and a seat that cannot see the image is
                // told so rather than left to invent a read of it.
                const seatContent = userContentWithImage(userMsg, imageAttachment, seatConfig.selectedModel);
                const messages: ChatMessage[] = [
                    { role: 'system', content: systemPromptFor(seatBot, panelMandate) },
                    { role: 'user', content: seatContent },
                ];
                let full = '';
                let seatFailed = false;
                // This seat's own clock, from the moment ITS bubble was painted —
                // a panel's seats start at different times, so each reports its
                // own duration rather than the room's.
                const seatStartedAt: number | undefined = aiEntry.at;
                const seatActions: string[] = [];
                try {
                    full = await runSeatTurn({
                        sid,
                        entryId: aiEntry.id,
                        config: seatConfig,
                        messages,
                        mailboxSeat: seat.name,
                        mailbox,
                        hidePass: true,
                        rawTraderQuestion: text,
                        requireTools,
                        onAction: line => seatActions.push(line),
                        onMailSent: info => mutate(sid, s => ({
                            ...s,
                            entries: s.entries.map(e => (e.id === aiEntry.id
                                ? { ...e, tools: [...e.tools, formatDmEventLine({ from: info.from, toLabel: info.to, text: info.text, toKey: info.to.toLowerCase(), round: 0 })] }
                                : e)),
                        })),
                    });
                } catch (e) {
                    // SETTLE THE ROW IN BOTH DIRECTIONS. A seat that threw after
                    // partial text used to keep streaming:true forever — and a
                    // STOPPED seat was skipped entirely by the `!aborted` guard,
                    // so one Stop left a bubble spinning for the rest of the
                    // session and blocked the store from persisting (the 2026-10-27 audit
                    // L-4). A stop is not a failure: it keeps what streamed and
                    // says why the bubble is short.
                    //
                    // Through the ONE settlement rule (utils/rowSettlement.ts),
                    // not a third hand-rolled branch: a Stop is interrupted, a
                    // failure WITH prose is interrupted-with-cause, and a failure
                    // with no prose is the failure row itself — the old
                    // "(this seat failed to answer)" prose read as an answer.
                    seatFailed = true;
                    const msg = e instanceof Error ? e.message : String(e);
                    const aborted = controller.signal.aborted;
                    mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id
                        ? settleDockEntry(
                            {
                                ...en,
                                workedMs: workedMsFor(seatStartedAt),
                                ...(aborted && !en.text ? { text: '(stopped)' } : {}),
                            },
                            aborted ? 'stopped' : 'failed',
                            { ...(aborted ? {} : { error: msg }), hasText: !!en.text },
                        )
                        : en)) }));
                }
                spoken.push(seat.id);
                if (!seatFailed && isPassReply(full)) {
                    // Silence is not a turn: drop the empty bubble and keep
                    // the pass out of the room the peers + synthesis read.
                    mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== aiEntry.id) }));
                    continue;
                }
                // Route this seat's @mentions to the front of the queue.
                for (const mentioned of parsePanelMentions(full, seats, seat.id)) {
                    if (!spoken.includes(mentioned) && !pull.includes(mentioned)) pull.push(mentioned);
                }
                // Peers + the synthesis SEE this seat's memory/skill/tool
                // edits, so the panel co-authorizes its own growth.
                const roomText = seatActions.length > 0
                    ? `${full || '(no answer)'}\n\n[side-effects: ${seatActions.join('; ')}]`
                    : (full || '(no answer)');
                room.push({ seatId: seat.id, text: roomText, synthesis: plan.isSynthesis });
            }
        } finally {
            endRunOwned(sid, controller);
            maybeReviewSessions(learnerCfg, sid);
            // The room has settled: start the (fire-and-forget) title call.
            suggestSessionTitle(sid);
        }
    };

    /** "Run full analysis" — the ensemble pipeline, on the ACTIVE conversation.
     *  It writes no transcript row here: the pipeline appends the question and
     *  its streaming answer to the conversation, and the dock renders that
     *  conversation through `entriesForSession`. What it keeps is the session's
     *  run slot — that flag is what turns the composer's send into Stop and
     *  blocks a second send while the first is still in flight. */
    const runFullAnalysis = async (): Promise<void> => {
        const text = draft.trim();
        // Fresh store read, same double-submit defense as send().
        if (!text || !onRunAnalysis || chatStore.getSnapshot().running[activeId]) return;
        setDraft('');
        const sentAttachments = attachments;
        const images = attachedImages();
        clearAttachments();
        const fileNote = sentAttachments.filter(a => a.kind === 'file')
            .map(a => `\n\n[ATTACHED FILE — ${a.name}]\n${a.payload.slice(0, MAX_FILE_CHARS)}`)
            .join('');
        const sid = activeId;
        const controller = new AbortController();
        chatStore.beginRun(sid, controller);
        try {
            await onRunAnalysis(text + fileNote, images);
        } catch (e) {
            onAnalysisError?.(e instanceof Error ? e.message : String(e));
        } finally {
            chatStore.endRunOwned(sid, controller);
        }
    };

    /** Run one queued harness signal (a level-watch price event) as a model
     *  turn: a notice row shows the event, then the model warns the user.
     *  The signal text is synthesized as the user message — it never renders
     *  as a user bubble. Modelled on runFullAnalysis: it arms its own
     *  controller and bypasses the composer's busy/empty guards (the queue
     *  lives in chatStore, so a hit that lands mid-run or mid-unmount is
     *  never dropped — the drain effect in the shell flushes it when idle). */
    const runHarnessTurn = async (signalText: string): Promise<void> => {
        const sid = chatStore.getActiveId();
        const current = chatStore.getSnapshot();
        if (current.running[sid]) return; // busy — stays queued, flushed on idle
        const session = current.sessions.find(s => s.id === sid);
        if (!session) return;
        // Routes to the ACTIVE session even when the plan belongs to another
        // symbol/session — the dock has one transcript; deliberate v1 scope.
        const bot = bots.find(b => b.id === session.botId);
        const seatModel = session.kind === 'panel' ? session.panelModels?.[0] : undefined;
        const config = (seatModel ? configForSeat(seatModel.providerId, seatModel.modelId) : null)
            ?? (bot ? configForSeat(bot.providerId, bot.modelId) : null)
            ?? provider;
        if (!config) return;
        // The notice is the EVENT's first sentence, machine-tag stripped. The
        // signal's last line is the MODEL'S orders ("Warn the user now…") and
        // must never reach the transcript as an amber row — the composers now
        // put it on its own line, and the sentence cut keeps even an old
        // single-line signal honest (a '. ' cut is price-decimal-safe:
        // "85184.5," has no dot-space).
        const noticeLine = harnessNoticeLine(signalText);
        const noticeEntry: LiveEntry = { id: newId('n'), role: 'ai', text: '', tools: [noticeLine], notice: true, at: Date.now() };
        const aiEntry: LiveEntry = { id: newId('a'), role: 'ai', text: '', tools: [], streaming: true, at: Date.now(), ...(bot ? { speaker: bot.name } : {}) };
        const harnessStartedAt: number | undefined = aiEntry.at;
        mutate(sid, s => ({ ...s, updatedAt: Date.now(), entries: [...s.entries, noticeEntry, aiEntry] }));
        const controller = new AbortController();
        chatStore.beginRun(sid, controller);
        const contextBlock = await buildContextBlock(sid);
        if (controller.signal.aborted) {
            mutate(sid, s => ({ ...s, entries: s.entries.filter(e => e.id !== aiEntry.id) }));
            endRunOwned(sid, controller);
            return;
        }
        const messages: ChatMessage[] = [
            { role: 'system', content: systemPromptFor(bot) },
            ...session.entries.slice(-10).flatMap(e =>
                e.text.trim() && !e.notice ? [{ role: e.role === 'user' ? 'user' : 'assistant', content: e.text } as ChatMessage] : []),
            { role: 'user', content: `${contextBlock}\n\n${signalText}` },
        ];
        try {
            await runSeatTurn({ sid, entryId: aiEntry.id, config, messages, mailboxSeat: '' });
        } catch (e) {
            // A Stop of a harness warning is not a failure to narrate.
            if (!controller.signal.aborted) {
                const message = e instanceof Error ? e.message : String(e);
                // The one settlement rule: the provider's reason is the row's
                // ERROR, not a sentence pasted into its text (which rendered as
                // though the seat had said it). A partial warning keeps its
                // prose and is marked interrupted with the cause.
                mutate(sid, s => ({ ...s, entries: s.entries.map(en => (en.id === aiEntry.id
                    ? settleDockEntry(en, 'failed', { error: message, hasText: !!en.text })
                    : en)) }));
            }
        } finally {
            const stopped = controller.signal.aborted;
            mutate(sid, s => ({
                ...s,
                entries: s.entries
                    // A stopped warning that never produced a word is not a row:
                    // the amber harness notice above it already says the event
                    // happened, and an empty answer bubble says the opposite.
                    .filter(en => !(stopped && en.id === aiEntry.id && !en.text.trim()))
                    .map(en => (en.id === aiEntry.id
                        ? settleDockEntry(
                            { ...en, ...(en.workedMs === undefined ? { workedMs: workedMsFor(harnessStartedAt) } : {}) },
                            stopped ? 'stopped' : 'completed',
                        )
                        : en)),
            }));
            endRunOwned(sid, controller);
        }
    };

    const runAgentChartTool = async (call: DeskToolCall, agent: string): Promise<DeskToolResult> => {
        const sid = chatStore.getActiveId();
        if (!chatStore.getSnapshot().sessions.some(s => s.id === sid)) {
            return { toolCallId: call.id, name: call.name, ok: false, content: `${call.name} rejected: no desk thread is open in August.` };
        }
        // The agent's row: the trader sees who drew, armed or presented, and
        // a plan card has a row to attach to. Never a notice (a card would
        // not render on one), never streaming.
        const entry: LiveEntry = { id: newId('g'), role: 'ai', text: `${agent} (agent) ran ${call.name}.`, tools: [call.name], at: Date.now(), speaker: agent };
        mutate(sid, s => ({ ...s, updatedAt: Date.now(), entries: [...s.entries, entry] }));
        const res = await executePanelTool(call, { sid, entryId: entry.id, symbol, interval }, panelToolDeps);
        return res ?? { toolCallId: call.id, name: call.name, ok: false, content: `${call.name} is not a chart action the desk panel runs.` };
    };

    return { send, runFullAnalysis, runHarnessTurn, runAgentChartTool };
};
