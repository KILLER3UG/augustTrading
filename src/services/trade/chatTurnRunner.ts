/**
 * chatTurnRunner — the Chart AI dock's chat orchestrator, extracted from
 * TradeChatPanel. Every function here is the service-shaped core of the
 * dock: it never touches JSX and reads/writes the conversation entirely
 * through the module store (chatStore) plus the deps object the shell hands
 * in — `createChatTurnRunner(deps)`.
 *
 * What lives here:
 * - `executePanelTool` — the desk-tool surface that touches the LIVE canvas
 *   (drawings, trade plans, the watch/schedule harness).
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
 */

import type { LoggedTrade } from '../../types';
import type { Message } from '../../types/message';
import type { ProviderConfig } from '../../types/provider';
import type { ChatMessage, ContentPart } from '../providers/GenericProviderService';
import type { DeskToolCall, DeskToolResult } from '../analysis/DeskToolsService';
// LAZY: the hybrid packet machinery (and its whole market-data subtree)
// loads on first use, not at boot (O-146). Type-only import stays free.
import type { HybridDataPacket } from '../analysis/HybridIntelligenceService';
const hybridService = (): Promise<typeof import('../analysis/HybridIntelligenceService')> => import('../analysis/HybridIntelligenceService');
import { DESK_TOOL_NAMES, isBlockedInPlanMode, PLAN_MODE_MANDATE } from '../../utils/toolKinds';
import { collectLiveMarketContextForSymbol, collectScopedRulesForSymbol } from './scopedRulesRuntime';
import { evaluateScopedRules, formatLiveTapeHeader, type LiveTapeDrawingDistance } from './scopedRules';
import { settleDockEntry } from '../../utils/rowSettlement';
import { maybeRunAgentLearningPass, maybeRunMemoryDreamIfDue } from '../learning/learningPassWiring';
import { CHART_ACTION_TOOL_DEFS, isMarketReadTool } from '../analysis/deskToolShared';
import { chartDrawGroundingNotice, FULL_ANALYSIS_MANDATE, groundingNotice, shouldRequireTools } from './chatSurfaceTurn';
import { plausibilityNotice } from './replyPlausibility';
import { focusedGoal } from '../goals/GoalService';
import { buildTier0UserTurnContext, buildTradeChatContext, composeUserTurnMessage, describeChartSnapshotForModel, extractTraderQuestion } from './tradeChatContext';
import {
    describeDrawingsForModel, drawingFromChartTool, drawingsFromDetectedPattern, drawingsFromLevelTool, type ChartDrawing,
} from './chartDrawings';
import { computeAtr14, computeChartRevision, evaluateChartDrawings } from './chartGeometry';
import { drawToolLevelsFromCall } from './drawToolLevels';
import { DEFAULT_MAX_HISTORY_IMAGES, pruneHistoryImages } from '../providers/contextCompact';
import { runPresentTrade } from './presentTradeTool';
import { runToolTurn, type CaptureSnapshot, type ToolTurnEvents, type ToolTurnRequest } from './toolTurn';
import { scoreDrawnShape, levelAccuracy, describeLevelAccuracyForModel } from './tradePlanLevels';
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
import { parseComposerRefs, focusLineForRefs, parseSlashSkillInvocation } from '../../utils/composerRefs';
import * as levelWatch from './levelWatchService';
import { describePlanForModel, planValidityMs, type WatchPlan } from './tradePlanLevels';

import { recordBotTurnOutcome } from '../agents/botLearning';
import * as watchService from './watchService';
import { parsePriceWatch, parseTimeWake, describeWatchesForModel } from './chartTriggers';
import { phtClock } from '../../utils/timezone';
import { truncationNotice, withTruncationWindow } from '../../utils/finishReason';
import { sanitizeErrorText } from '../../utils/runStatus';
import { ensureNotifyPermission } from '../infrastructure/notify';
import { runTraderLearner } from '../learning/traderLearner';
import { getActiveUsername } from '../../utils/activeUser';
import { baseOf, quoteOf } from '../../utils/symbol';
import { isPassReply } from '../agents/groupRounds';
import {
    titleFromMessage, entriesForSession, PANEL_MAX_MODELS,
} from './chatSessions';
import { generateSessionTitle, modelTitleMayReplace } from './sessionTitle';
import { saveToolPayload } from './toolPayloadStore';
import * as chatStore from './chatStore';
import type { LiveEntry, LiveSession } from './chatStore';
import { startEntryMirror, type SoloTurnRow } from './chatTurnMirror';
import {
    panelSeats, planPanelTurn, formatRoomTranscript, parsePanelMentions, panelCouldStillBePass,
} from './chatPanel';
import { createPanelMailbox, formatDmEventLine } from '../analysis/PanelMailbox';
import type { ChartSnapshot } from '../../components/trade/TradingChart';
import { intervalSeconds } from '../../utils/chartIntervals';
import type { AgentBot } from '../agents/agentRoster';
import { formatModelDisplayName } from '../../utils/providerUtils';
import { isVisionModel } from '../../utils/modelUtils';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { resolveComposerEffort, type ReasoningEffort } from '../providers/reasoningControls';
import type { Attachment } from '../../hooks/useChatAttachments';
import { recordToolTurnUsage } from '../../utils/sessionUsage';
import { noteTraderTurn } from '../learning/featureUsage';
import { createDeltaCoalescer } from '../../utils/streamCoalescerCore';

/** Identity of a RUNNING model turn, captured the moment it starts. Every
 *  side-effect of a panel tool (proposal card attach, drawing persistence,
 *  level-watch arming) must resolve WHO IT BELONGS TO from this object —
 *  never from the panel's render-snapshot view state (`activeId`, or a
 *  shared "current entry" ref). A harness turn or a background session's
 *  turn keeps running while the user switches sessions/symbols; keying its
 *  output off the VIEWED session made proposals and drawings land in the
 *  wrong transcript (deep-dive 2026-09-15, per-turn identity class).
 *  Re-exported by TradeChatPanel so the canvas owner (TradeView) can
 *  persist against it too. */
export interface PanelTurnContext {
    /** The session the turn runs in. */
    sid: string;
    /** The streaming AI entry the turn writes into. */
    entryId: string;
    /** The chart the turn started under. */
    symbol: string;
    interval: string;
}

/** The dock seat's tool allow-list — the desk set PLUS the seven chart actions.
 *
 *  Naming them here is not a widening, it is what makes the offer work at all.
 *  `DeskToolsService` lists a chart-action definition only when the caller owns
 *  a live canvas AND `seatAllows(allowedTools, name)` names it, and a NON-EMPTY
 *  list is by definition a restricted one. So a list that omits them empties the
 *  chart set at that filter, and the widening step two lines later — which adds
 *  `extraDefs` back to the allow-list — has nothing left to add: the two rules
 *  cancelled each other out. This is the dock, the one home whose executor
 *  actually dispatches these calls (`executePanelTool` below, and the canvas it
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

/** Downscale a captured chart data-URL so the tool result stays inside a
 *  sane wire budget. Best-effort: any failure (node, private mode, a decode
 *  error) resolves the ORIGINAL — the receipt is honest either way. */
const shrinkChartImageDataUrl = (dataUrl: string, maxDim = 1280): Promise<string> =>
    new Promise(resolve => {
        try {
            if (typeof document === 'undefined' || dataUrl.length < 400_000) return resolve(dataUrl);
            const img = new Image();
            img.onload = () => {
                try {
                    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(img.width * scale));
                    canvas.height = Math.max(1, Math.round(img.height * scale));
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return resolve(dataUrl);
                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                    const out = canvas.toDataURL('image/png');
                    resolve(out.length > 0 ? out : dataUrl);
                } catch {
                    resolve(dataUrl);
                }
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        } catch {
            resolve(dataUrl);
        }
    });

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
    /** Launches the FULL ensemble pipeline from this chat. It writes its rows
     *  into the ACTIVE conversation — the same thread the Agents surface renders —
     *  so this resolves when the run ends and carries no answer text. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Where a run that never started says why. The pipeline writes its own
     *  error bubble once it is running, so the only silent failures left are the
     *  pre-flight ones, and a button that does nothing reads as broken. */
    onAnalysisError?: (message: string) => void;
}

/** The three entry points the shell drives: the composer's send (and the
 *  retry chips' re-send), the Full-analysis button, and the harness-signal
 *  drain effect. */
export interface ChatTurnRunner {
    send: (raw: string, retryOf?: string) => Promise<void>;
    runFullAnalysis: () => Promise<void>;
    runHarnessTurn: (signalText: string) => Promise<void>;
}

/**
 * The human notice line for a harness signal: the EVENT's first sentence,
 * machine-tag stripped. The signal's last line is the MODEL'S orders
 * ("Warn the user now…") and must never reach the transcript as an amber row
 * (the all-caps instruction defect stage 3 closed).
 */
export const harnessNoticeLine = (signalText: string): string => {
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
        clearModelDrawings, clearAllDrawings, onPlanPresented, onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onRunAnalysis, onAnalysisError,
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

    /** Desk-tool drawing surface. draw_on_chart / mark_trade_levels /
     *  clear_chart_drawings land here — the market executor never sees
     *  them (they touch the live canvas). Bars-ago anchors resolve against
     *  the chart's newest candle so a line the model draws at "10 bars ago"
     *  lands where the user is looking.
     *  `turn` is the RUNNING turn's identity (captured by runSeatTurn when
     *  the stream starts) — every attach/persist keys off it, never off
     *  the view state, so a background or harness turn's output lands in
     *  ITS OWN session even after the user switched away. */
    /** `planCapture` — the per-turn holder for the plan a `present_trade`
     *  minted, written by the structured sink callbacks and read by
     *  `ToolTurnRequest.capturePlan` at turn end (the training recorder's
     *  join key, from the structured path). */
    const executePanelTool = async (call: DeskToolCall, turn: PanelTurnContext, planCapture?: { planId: string | null; symbol: string | null; playbookId: string | null; snapshot: CaptureSnapshot | null }): Promise<DeskToolResult | null> => {
        const name = call.name;
        if (chatStore.getPlanMode(turn.sid) && isBlockedInPlanMode(name)) {
            return {
                toolCallId: call.id,
                name,
                ok: false,
                content: JSON.stringify({
                    ok: false,
                    error: 'plan_mode_locked',
                    tool: name,
                    reason: `${name} is locked while Plan Mode (read-only) is active. Exit Plan Mode (/plan off or Shift+Tab) to execute or write.`,
                }),
            };
        }
        if (name !== 'draw_on_chart' && name !== 'draw_detected' && name !== 'draw_tool_levels' && name !== 'mark_trade_levels' && name !== 'clear_chart_drawings'
            && name !== 'present_trade' && name !== 'watch_price' && name !== 'wake_me' && name !== 'cancel_watch'
            && name !== 'inspect_chart_image'
            && name !== 'correct_trade_outcome' && name !== 'update_trade' && name !== 'close_trade' && name !== 'propose_risk_change'
            && name !== 'propose_strategy_activation' && name !== 'propose_ai_setting_change'
            && name !== 'propose_session_plan' && name !== 'propose_rule_change'
            && !(name === 'propose_self_change' && call.arguments?.kind === 'setting')
            && name !== 'get_setup_history_stats' && name !== 'playbook_attribution' && name !== 'get_trade_log' && name !== 'risk_state') return null;
        const args = call.arguments ?? {};
        const receipt = (ok: boolean, content: string): DeskToolResult => ({ toolCallId: call.id, name, ok, content });
        // The chart snapshot is shared by every drawing branch: its live mark
        // is stamped onto each shape (drawnPrice) so describeDrawingsForModel
        // can later tell the model how far price has moved since the shape was
        // made — the difference between a fresh level and a stale one.
        const snap = getChartSnapshot?.() ?? null;
        const drawnPrice = snap?.markPrice ?? null;
        // CANVAS HONESTY (residual of the per-turn identity refactor): the
        // snapshot is the VIEWED canvas, but a turn keeps running after the
        // user switches instruments. When the two disagree, every stamp taken
        // from it — drawnPrice, the bars-ago anchor, the arm-time stale call —
        // is NOT the turn's coin's live data. Say so in the receipt instead of
        // silently stamping the viewed coin's numbers onto another coin's
        // turn (the text-level half of the identity class; the canvas itself
        // stays owned by TradeView).
        const canvasSymbol = snap && typeof snap.symbol === 'string' && snap.symbol ? snap.symbol : '';
        const crossCanvas = !!canvasSymbol && !!turn.symbol && canvasSymbol !== turn.symbol;
        const canvasNote = crossCanvas
            ? ` NOTE: the canvas shows ${canvasSymbol}; this snapshot was taken while the turn was on ${turn.symbol} — treat its prices/bar times as stale for ${turn.symbol}, not as its live mark.`
            : '';
        // ── inspect_chart_image — the model's VISUAL read of the live canvas ──
        // Offered only for vision-capable active models with a wired capture
        // (see the chartDefs filter); the PNG rides back as a real image part
        // on the follow-up turn, next to the deterministic data.
        if (name === 'inspect_chart_image') {
            const png = captureChartPng?.();
            if (!png) {
                return receipt(false, 'inspect_chart_image: no chart canvas is available to capture right now — the chart may not be mounted on this surface.');
            }
            const image = await shrinkChartImageDataUrl(png);
            if (!image || !image.startsWith('data:image')) {
                return receipt(false, 'inspect_chart_image: the canvas capture failed — nothing was attached.');
            }
            return {
                toolCallId: call.id,
                name,
                ok: true,
                content: `Chart image captured (${Math.max(1, Math.round(image.length / 1024))} KB, candles + studies + every committed drawing, yours included) — it is attached below for visual inspection alongside the deterministic numbers.`,
                imagePart: { type: 'image_url', image_url: { url: image } },
            };
        }
        // ── Watch / schedule harness (model arms a price trigger or a time
        //    wake-up; the harness wakes it back up when the condition holds).
        if (name === 'watch_price' || name === 'wake_me') {
            const makeId = (): string => `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            const nowMs = Date.now();
            // Arming a watch is an explicit "alert me later" — request the OS
            // notification permission NOW so the grant exists when the trigger
            // fires minutes/hours from now (a permission prompt at fire time
            // would be too late, or silently dropped).
            void ensureNotifyPermission();
            if (name === 'watch_price') {
                const { watch, error } = parsePriceWatch(args, { symbol: turn.symbol, makeId, nowMs });
                if (error || !watch) return receipt(false, `watch_price rejected: ${error ?? 'invalid'}`);
                // The canvas mark is only this watch's price when the canvas is
                // the same coin AND the turn has not drifted off it (canvasNote).
                // Otherwise the service decides from its own feed.
                const markHint = !crossCanvas && canvasSymbol === watch.symbol ? drawnPrice : null;
                // The wake belongs to the thread that armed it.
                watch.sid = turn.sid;
                if (watchService.arm(watch, markHint) === 'refused') {
                    // The refusal IS the answer: say what is already true instead
                    // of arming a trigger that would only announce history.
                    return receipt(false, `watch_price refused: ${watch.symbol} already satisfies "${watch.condition} ${watch.price}" at the live mark, so there is nothing to watch and no alert will ever come. Tell the user that condition is here NOW (read the tape if you need the fresh number), or arm a level the market has not reached.`);
                }
                return receipt(true, `Watch ${watch.id} armed: ${watch.symbol} ${watch.condition} ${watch.price}, expires ${phtClock(watch.expiresAt)} PHT. The harness will wake you with a [HARNESS TRIGGER] the first time it holds — then it lapses. Tell the user you are watching for it.`);
            }
            const { wake, error } = parseTimeWake(args, { symbol: turn.symbol, makeId, nowMs });
            if (error || !wake) return receipt(false, `wake_me rejected: ${error ?? 'invalid'}`);
            wake.sid = turn.sid;
            watchService.arm(wake);
            return receipt(true, `Scheduled wake ${wake.id} at ${phtClock(wake.atMs)} PHT (in ${Math.round((wake.atMs - nowMs) / 60_000)}m). The harness will signal you then to re-check ${wake.symbol}: "${wake.note}".`);
        }
        if (name === 'cancel_watch') {
            const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
            let n = 0;
            for (const id of ids) if (watchService.cancel(id)) n += 1;
            if (args.allForSymbol) {
                // The SAME canonicalization chartTriggers applies at arm time
                // (baseOf+quoteOf: 'BTC' → 'BTCUSDT'). Plans now live under the
                // normalized full form, so a raw toUpperCase() target could
                // never match a watch the model armed as bare 'BTC' — compare
                // canonically on BOTH sides to stay robust to legacy rows.
                const target = String(args.symbol ?? turn.symbol).trim();
                const canon = target ? `${baseOf(target)}${quoteOf(target)}` : '';
                n += watchService.cancelWhere(w => (w.symbol.trim() ? `${baseOf(w.symbol)}${quoteOf(w.symbol)}` : w.symbol) === canon);
            }
            const left = watchService.list().map(w => w.id);
            return receipt(true, n > 0
                ? `Cancelled ${n} watch${n === 1 ? '' : 'es'}. Still armed: ${left.join(', ') || 'none'}.`
                : `Nothing to cancel (ids: ${ids.join(', ') || '—'}). Still armed: ${left.join(', ') || 'none'}.`);
        }
        // ── The decision-card tools (audit P-6; plan principle 5) ──────────
        // correct_trade_outcome / update_trade / close_trade only RECORD a
        // proposal in their own stores (the shared executor validates and
        // stores; neither writes a journal row nor touches the watch). This
        // sink then attaches the pending proposal to THIS turn's entry — the
        // same patch chatSurfaceTurn makes onto the canonical row — so the
        // dock renders the confirm card. The card holds no authority: the
        // write happens only when the trader confirms, through App's journal
        // and watch handlers.
        if (name === 'correct_trade_outcome' || name === 'update_trade' || name === 'close_trade' || name === 'propose_risk_change' || name === 'propose_strategy_activation' || name === 'propose_ai_setting_change'
            || name === 'propose_session_plan' || name === 'propose_rule_change'
            || (name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
            const { executeDeskTool } = await import('../analysis/DeskToolsService');
            const result = await executeDeskTool(call, {
                defaultSymbol: turn.symbol ?? null,
                allowedTools: TRADE_TOOLS,
                trades,
            });
            if (result.ok && turn.entryId) {
                if (name === 'correct_trade_outcome') {
                    const { pendingSettlementCorrection } = await import('./settlementCorrection');
                    // The store keys by the TRIMMED id (checkSettlementCorrection
                    // trims), so the read-back must trim too — a padded id would
                    // store the proposal and then miss it here.
                    const tradeId = typeof call.arguments?.tradeId === 'string' ? call.arguments.tradeId.trim() : '';
                    const proposal = pendingSettlementCorrection(tradeId);
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, settlementCorrection: proposal } : en)),
                        }));
                    }
                } else if (name === 'propose_risk_change') {
                    const { pendingRiskChange } = await import('./riskChangeProposal');
                    const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                    const proposal = pendingRiskChange(target as never);
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, riskChange: proposal } : en)),
                        }));
                    }
                } else if (name === 'propose_ai_setting_change' || (name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
                    const { pendingAiSettingChange } = await import('./aiSettingProposal');
                    const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                    const proposal = pendingAiSettingChange(target as never);
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, aiSettingChange: proposal } : en)),
                        }));
                    }
                } else if (name === 'propose_session_plan') {
                    const { pendingSessionPlan } = await import('./sessionPlan');
                    const proposal = pendingSessionPlan();
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, sessionPlan: proposal } : en)),
                        }));
                    }
                } else if (name === 'propose_rule_change') {
                    const { pendingRuleProposal } = await import('../learning/candidateRuleLoop');
                    // Key on the proposed pattern, not the oldest pending map
                    // slot — a second proposal for another pattern must attach
                    // ITS OWN card to this turn's entry.
                    const key = typeof args.patternKey === 'string' ? args.patternKey : undefined;
                    const proposal = pendingRuleProposal(key);
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, ruleProposal: proposal } : en)),
                        }));
                    }
                } else if (name === 'propose_strategy_activation') {
                    const { pendingStrategyActivation } = await import('./strategyActivation');
                    const slug = typeof call.arguments?.slug === 'string' ? call.arguments.slug : '';
                    const proposal = pendingStrategyActivation(slug.trim());
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, strategyActivation: proposal } : en)),
                        }));
                    }
                } else {
                    const { pendingTradeAction } = await import('./tradeActionProposal');
                    const planId = typeof call.arguments?.planId === 'string' ? call.arguments.planId.trim() : '';
                    const proposal = pendingTradeAction(planId);
                    if (proposal) {
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, tradeAction: proposal } : en)),
                        }));
                    }
                }
            }
            return result;
        }
        // present_trade: draw the plan, arm the harness level-watch, and surface a
        // "Log this trade" card on the streaming entry. The TRANSITION lives in
        // services/trade/presentTradeTool — the Agents surface presents the same plan
        // P-5's rendering half: the stats tools are READS whose output must
        // reach the trader as a CARD, not as prose the model restates.
        // Parse the receipt into a snapshot and attach it to THIS turn's
        // entry — the card holds the receipt's own fields, so it can never
        // disagree with the tool (a failed parse attaches nothing: prose from
        // a non-JSON receipt stays prose).
        if (name === 'get_setup_history_stats' || name === 'playbook_attribution' || name === 'get_trade_log' || name === 'risk_state') {
            const { executeDeskTool } = await import('../analysis/DeskToolsService');
            const result = await executeDeskTool(call, {
                defaultSymbol: turn.symbol ?? null,
                allowedTools: TRADE_TOOLS,
                trades,
            });
            if (result.ok && turn.entryId) {
                const { statsCardFromReceipt } = await import('./statsCard');
                const card = statsCardFromReceipt(name, result.content);
                if (card.ok) {
                    chatStore.mutate(turn.sid, st => ({
                        ...st,
                        entries: st.entries.map(en => (en.id === turn.entryId ? { ...en, statsCard: card.snapshot } : en)),
                    }));
                }
            }
            return result;
        }
        // through the same rules — so everything below is the DOCK'S SINK: four
        // writes onto the running entry, plus the canvas and the watch only this
        // surface owns.
        if (name === 'present_trade') {
            const planModeActive = chatStore.getPlanMode(turn.sid);
            let mintedPlanId = '';
            const mintedRef: { proposal: import('./proposedTrade').TradeProposal | null } = { proposal: null };
            const result = await runPresentTrade(
                { call, symbol: turn.symbol, trades, drawnPrice, crossCanvas, canvasNote, watchable: !planModeActive, planMode: planModeActive },
                {
                    setProposal: p => {
                        mintedPlanId = p.planId ?? '';
                        mintedRef.proposal = p;
                        // THE turn's entry — not "whatever is streaming in the viewed
                        // session": the card must land in this run's transcript even if
                        // the user switched sessions mid-stream.
                        if (turn.entryId) chatStore.mutate(turn.sid, s => ({ ...s, entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, proposal: p } : en)) }));
                    },
                    setGate: gate => {
                        // Patch only while this exact row still carries this plan. If the
                        // turn was stopped, the session closed, or the user cancelled the
                        // card, the map finds nothing and the late answer is a no-op.
                        if (!mintedPlanId) return;
                        chatStore.mutate(turn.sid, s => ({
                            ...s,
                            entries: s.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                                ? { ...en, proposal: { ...en.proposal, gate } } : en)),
                        }));
                    },
                    ...(addModelDrawings ? { addDrawings: (list: ChartDrawing[]) => addModelDrawings(list, turn) } : {}),
                    ...(!planModeActive && onPlanPresented ? { armPlan: (plan: WatchPlan) => onPlanPresented(plan, turn) } : {}),
                    // A Stop on this run kills the scan too: an answer that arrives for a
                    // turn the user already cancelled must not resurrect its card.
                    onAbort: fn => { chatStore.getController(turn.sid)?.signal.addEventListener('abort', fn, { once: true }); },
                    // The training corpus hears the plan from the structured
                    // path (see ToolTurnRequest.capturePlan) — not from a regex
                    // over this receipt's prose.
                    ...(planCapture ? {
                        onCapturePlan: p => {
                            planCapture.planId = p.planId;
                            planCapture.symbol = p.symbol;
                            planCapture.playbookId = p.playbookId;
                        },
                        onCaptureSnapshot: snap => { planCapture.snapshot = snap; },
                    } : {}),
                },
            );
            // Conditional verification loop (D2): run the bounded 1-pass LLM
            // adversary critique ONLY when >= 2 deterministic conflict flags
            // fire. When < 2 flags fire, skip the LLM call completely (zero
            // extra latency/tokens), stamp a deterministic clear verdict, and
            // arm the watch immediately (unless Plan Mode is active).
            if (mintedRef.proposal?.planId && !planModeActive && typeof result.content === 'string') {
                // O-26: the receipt states the entry window and how the desk's
                // presented plans have filled, so the next plan is made knowing
                // how many of its entries were never reached.
                const fills = levelWatch.planFillStats();
                const n = fills.filled + fills.expired;
                result.content += `
Entry window: ${Math.round(planValidityMs(turn.interval) / 3_600_000)} h; untouched by then the plan expires as a no-fill. Presented plans so far: ${fills.filled} reached entry, ${fills.expired} expired untouched${fills.fillRate !== null ? ` (fill rate ${Math.round(fills.fillRate * 100)}% of ${n})` : ' (too few to read a rate)'}.`;
            }
            if (mintedRef.proposal?.planId) {
                const reviewedProposal = mintedRef.proposal;
                const conflictFlags = reviewedProposal.conflictFlags ?? [];
                const reviewedPlan = {
                    planId: reviewedProposal.planId!,
                    symbol: reviewedProposal.symbol,
                    direction: reviewedProposal.direction,
                    entry: reviewedProposal.entry,
                    stopLoss: reviewedProposal.stopLoss,
                    takeProfits: reviewedProposal.takeProfits,
                };
                if (conflictFlags.length < 2) {
                    const clearAdversary = {
                        verdict: 'APPROVE' as const,
                        objections: [] as string[],
                        invalidationCheck: 'Deterministic 5-check conflict sensor clear (<2 flags); LLM critique skipped.',
                        at: Date.now(),
                        plan: reviewedPlan,
                    };
                    if (onPlanPresented && !chatStore.getPlanMode(turn.sid)) {
                        onPlanPresented(reviewedPlan, turn);
                    }
                    chatStore.mutate(turn.sid, st => ({
                        ...st,
                        entries: st.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                            ? { ...en, proposal: { ...en.proposal!, adversary: clearAdversary } } : en)),
                    }));
                } else {
                    const snap = getChartSnapshot?.() ?? null;
                    void import('./adversaryReview').then(ar => ar.runAdversaryReview({
                        plan: reviewedPlan,
                        markPrice: snap?.markPrice ?? null,
                        atr: snap?.atr14 ?? null,
                        candles: snap?.evalCandles ?? [],
                        calibration: null,
                        conflictFlags,
                    })).then(review => {
                        const adversary = { ...review, plan: reviewedPlan };
                        if (review.verdict !== 'VETO' && onPlanPresented && !chatStore.getPlanMode(turn.sid)) {
                            onPlanPresented(reviewedPlan, turn);
                        }
                        chatStore.mutate(turn.sid, st => ({
                            ...st,
                            entries: st.entries.map(en => (en.id === turn.entryId && en.proposal?.planId === mintedPlanId
                                ? { ...en, proposal: { ...en.proposal!, adversary } } : en)),
                        }));
                    }).catch(() => { /* an absent review is the honest state */ });
                }
            }
            return result;
        }

        if (name === 'clear_chart_drawings') {
            const scope = args.scope === 'all' ? 'all' : 'model';
            if (!clearModelDrawings && !clearAllDrawings) return receipt(false, 'clear_chart_drawings: no chart is attached to this session.');
            if (scope === 'all') clearAllDrawings?.(turn);
            else clearModelDrawings?.(turn);
            return receipt(true, scope === 'all'
                ? 'Cleared ALL drawings (the model\'s marks and the user\'s own shapes) from the chart.'
                : 'Cleared the model\'s own drawings from the chart (the user\'s shapes were kept).');
        }
        if (!addModelDrawings) return receipt(false, `${name}: no chart is attached to this session.`);
        // Whether a drawn shape is actually ON SCREEN. repaint() clips to the
        // plot rect, so a price outside the visible scale is discarded
        // silently and a trend anchored past the window never appears — and the
        // receipt used to say "The user sees it now" either way. The model was
        // told its work landed, and had no way to learn otherwise.
        const vis = snap?.visibleRange ?? null;
        const inView = (p: number): boolean =>
            vis ? p >= vis.priceLow && p <= vis.priceHigh : true;
        /** Only claims visibility when it is known; never guesses either way. */
        const visibility = (drawings2: { points: { p: number }[] }[]): string => {
            if (!vis) return '';
            const off = drawings2.filter(d => !d.points.every(pt => inView(pt.p)));
            if (off.length === 0) return ' The user sees these now.';
            if (off.length === drawings2.length) {
                return ` WARNING: every price is OUTSIDE the visible range ${Math.round(vis.priceLow)}–${Math.round(vis.priceHigh)} — repaint() clips there, so the user will NOT see this until the chart is scrolled or zoomed out.`;
            }
            return ` WARNING: ${off.length} of ${drawings2.length} shapes fall outside the visible range ${Math.round(vis.priceLow)}–${Math.round(vis.priceHigh)} and will be clipped until the user scrolls or zooms out.`;
        };
        // How the model's OWN earlier levels have done. A seat could put twenty
        // levels on this chart and every one would be unmeasured forever, so a
        // model that draws nonsense and one that draws structure were
        // indistinguishable — and the model never learned which it was. This
        // closes that loop on the receipt it already receives.
        const drawnLevelStanding = (s: ChartSnapshot | null): string => {
            if (!s) return '';
            // The GENERALIZED scorer (scoreDrawnShape), not the hline-only
            // one: every judgeable shape the model drew — lines, diagonals,
            // channels, zones, fibs, position levels — reports how the tape
            // has treated it since it was drawn. Silence while nothing is
            // judgeable: a standing score over two fresh bars is noise, and a
            // model that learns to trust it would be learning a habit, not a
            // fact.
            const shapes = (s.modelDrawings ?? []).filter(
                (x) => x.points.length > 0
                    && (x.kind === 'hline' || x.kind === 'trend' || x.kind === 'ray'
                        || x.kind === 'channel' || x.kind === 'rect' || x.kind === 'fib'
                        || x.kind === 'long_position' || x.kind === 'short_position'),
            );
            if (shapes.length === 0) return '';
            const bars = (s.evalCandles && s.evalCandles.length >= 30 ? s.evalCandles : s.candles) as never;
            const scores = shapes.map((x) =>
                scoreDrawnShape(x, bars, {
                    barSeconds: intervalSeconds(s.interval),
                    priceScaleMode: s.priceScaleMode,
                }),
            );
            if (levelAccuracy(scores).judged === 0) return '';
            return ` ${describeLevelAccuracyForModel(scores)}`;
        };
        if (name === 'mark_trade_levels') {
            const { drawings, error } = drawingsFromLevelTool(args, {
                drawnPrice,
                symbol: turn.symbol,
                interval: turn.interval,
                existing: allDrawings,
            });
            if (error) return receipt(false, `mark_trade_levels rejected: ${error}`);
            addModelDrawings(drawings, turn);
            const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label} ${d.points[0].p}`).join(', ');
            return receipt(true, `Marked on the chart: ${listed}.${visibility(drawings)}${canvasNote}`);
        }
        // draw_detected — the model NAMES the structure, the detector's own
        // anchors place it. This removes the round trip where a pattern reached
        // the model as the sentence "Shoulders at ~62150.00" and the model
        // passed 62150 back as a price, so the level was wrong by construction
        // whenever the read or the restatement lost a digit. Nothing could
        // catch that, because the drawing and the pattern were never related.
        if (name === 'draw_detected') {
            const wanted = String(args.pattern ?? '').trim().toLowerCase();
            if (!wanted) return receipt(false, 'draw_detected rejected: "pattern" is required — name a structure from the packet geometry table.');
            let packet: HybridDataPacket | undefined;
            try {
                packet = await (await hybridService()).fetchHybridData(symbol);
            } catch (e) {
                return receipt(false, `draw_detected could not reach the detector: ${e instanceof Error ? e.message : 'fetch failed'}. Draw it by hand with draw_on_chart instead.`);
            }
            const perTf = packet?.chartPatterns ?? {};
            const available = Object.entries(perTf).flatMap(([tf, list]) =>
                (list ?? []).map(p => ({ tf, p }))
            );
            if (available.length === 0) {
                return receipt(false, 'draw_detected: the detector found no structures on this chart right now. Nothing to draw.');
            }
            const hit = available.find(({ p }) => p.name.toLowerCase() === wanted)
                ?? available.find(({ p }) => p.name.toLowerCase().includes(wanted));
            if (!hit) {
                const names = [...new Set(available.map(({ p }) => p.name))].join(', ');
                return receipt(false, `draw_detected: no structure named "${args.pattern}". The detector currently sees: ${names}.`);
            }
            const { drawings, error } = drawingsFromDetectedPattern(hit.p, {
                drawnPrice,
                symbol: turn.symbol,
                interval: hit.tf || turn.interval,
                existing: allDrawings,
            });
            if (error) return receipt(false, `draw_detected rejected: ${error}`);
            addModelDrawings(drawings, turn);
            const confirmed = hit.p.touches >= 3;
            return receipt(
                true,
                `Drew the detected ${hit.p.name} (${hit.tf}) at the measured anchors: ${drawings.map(x => x.points.map(pt => pt.p).join('→')).join(', ')}. `
                + `The market reached that line ${hit.p.touches} time${hit.p.touches === 1 ? '' : 's'} — ${confirmed ? 'confirmed' : 'NOT confirmed; treat it as an assumption, not a setup'}.`
                + `${visibility(drawings)}${canvasNote}`
            );
        }
        // draw_tool_levels — the market tools' chart half. The model NAMES the
        // tool (and optionally which labels it wants); the app RE-RUNS the
        // tool fresh and draws at the computed prices. Same rule as
        // draw_detected: the drawing and the computation cannot disagree,
        // because the model never restates a number.
        if (name === 'draw_tool_levels') {
            // The ONE shared core (also used by the Chat surface's store-backed
            // executor): re-run the named tool FRESH and draw at its prices.
            const { drawings: drawings2, error, tool: wantedTool } = await drawToolLevelsFromCall(args, {
                symbol: turn.symbol,
                interval: turn.interval,
                existing: allDrawings,
                visibleRange: snap?.visibleRange ?? null,
                lastBarTime: snap && snap.candles.length > 0 ? snap.candles[snap.candles.length - 1].time : undefined,
                drawnPrice,
            });
            if (error) return receipt(false, `draw_tool_levels rejected: ${error}`);
            addModelDrawings(drawings2, turn);
            const listed = drawings2.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label}${d.kind === 'rect' ? ' (zone)' : ''} @ ${d.points[0].p}`).join(', ');
            return receipt(true, `Drew ${wantedTool}'s computed levels at the tool's own prices: ${listed}.${visibility(drawings2)}${canvasNote}`);
        }
        // draw_on_chart — resolve bars-ago anchors against the newest candle.
        const lastBarTime = snap && snap.candles.length > 0
            ? snap.candles[snap.candles.length - 1].time
            : Math.floor(Date.now() / 1000);
        const { drawings, error, note } = drawingFromChartTool(args, {
            lastBarTime,
            barSeconds: intervalSeconds(turn.interval as never),
            drawnPrice,
            klines: snap?.candles,
            symbol: turn.symbol,
            interval: turn.interval,
            existing: allDrawings,
        });
        if (error) return receipt(false, `draw_on_chart rejected: ${error}`);
        addModelDrawings(drawings, turn);
        const d = drawings[0];
        const described = describeDrawingsForModel([d]).split('\n').slice(1).join(' ').trim();
        return receipt(true, `Drew on the chart: ${described || d.kind}.${note || ''}${visibility([d])}${drawnLevelStanding(snap)}${canvasNote}`);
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
        const planCapture: { planId: string | null; symbol: string | null; playbookId: string | null; snapshot: CaptureSnapshot | null } = { planId: null, symbol: null, playbookId: null, snapshot: null };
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
            executePanelTool: call => executePanelTool(call, turnCtx, planCapture),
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
                    takeSteering: () => chatStore.takeSteering(sid),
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
        const implausible = !cutOff
            ? plausibilityNotice({
                answer: outcome.text,
                mark: collectLiveMarketContextForSymbol(symbol, { interval })?.markPrice ?? sendSnap?.markPrice ?? null,
                symbol,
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
        // Two-speed input tail: a follow-up (Alt+Enter) queued while the turn
        // ran delivers NOW as its own turn. A steering typed during a turn
        // that never polled (no tool rounds) delivers as the next turn rather
        // than sitting in the queue forever.
        if (!outcome.interrupted) {
            const followUp = chatStore.takeFollowUp(sid);
            const unpollutedSteer = outcome.steered ? null : chatStore.takeSteering(sid);
            const next = followUp ?? unpollutedSteer;
            if (next) void send(next);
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
        const retryIdx = retryEntry ? conversation.findIndex(e => e.id === retryEntry.id) : -1;
        const history = retryIdx >= 0 ? conversation.slice(0, retryIdx) : conversation;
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
            const systemPrompt = systemPromptFor(bot);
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
            // notice.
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

    return { send, runFullAnalysis, runHarnessTurn };
};
