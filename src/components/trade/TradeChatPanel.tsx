/**
 * TradeChatPanel — the Chart AI dock on the trade surface. EVERY message
 * carries a freshly fetched, code-calculated market packet, and the model can
 * pull even more itself through the desk tools: get_market_packet (the full
 * hybrid pull), get_all_timeframes (every timeframe + book/funding/OI at
 * once), get_chart_view (candles + live mark + verdict levels + the
 * order book + the user's own drawings), and the GROWTH set —
 * write_memory_note / get_notebook_map / skill_index / skill_write /
 * amend_memory / forge_tool — so the model can create, update and edit its
 * own memory, skills and tools right from this chat (proposals still need the
 * human's approval in Settings / the Learning surface's Coach tab; visible status rows show
 * every side-effect). It can also DRAW on the live chart exactly like the
 * user: mark_trade_levels lays an Entry/SL/TP plan as labeled lines,
 * draw_on_chart adds a trendline/ray/zone, clear_chart_drawings wipes them —
 * the model's marks render on the canvas and flow back into its own context.
 *
 * The composer mirrors the reference agent client: a model selector, a +
 * attach button (files + images), a chart-screenshot button (the model sees
 * the chart as an image AND the image renders in the transcript), and a
 * thinking-effort toggle (Off → Max). AI answers stream with a real
 * collapsible Thinking row and fade in as text lands.
 *
 * Sessions: parallel chats persisted per user (new / switch / delete). A
 * session is SOLO (one model, optionally bound to a roster bot persona),
 * a PANEL (up to 5 models that see each other's turns, can DM each other
 * through the desk mailbox, and close with one synthesized answer), or an
 * ANALYSIS run (the full ensemble pipeline — hybrid intelligence, debate,
 * verdict — launched from this chat and answered back into it). The whole
 * dock is drag-resizable, collapsible to a rail, and expandable full width.
 *
 * The turn orchestration itself (send / runSeatTurn / runFullAnalysis /
 * runHarnessTurn / buildContextBlock / executePanelTool) is service-shaped:
 * it lives in `services/trade/chatTurnRunner.ts` and never touches JSX —
 * this file is the shell that subscribes to the session store, renders the
 * header, transcript and composer, and hands the runner its deps.
 *
 * No order execution — this is the copilot read of the tape, not a button.
 */

import type { RefreshModelsFn } from '../../types/provider';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FollowOutput, VirtuosoHandle } from 'react-virtuoso';
import { Activity, ArrowLeft, ArrowRight, ChevronDown, Crosshair, History, MoreHorizontal, PanelRightOpen, Plus, X } from '../shared/Icons';
import JumpToLatestFab from '../shared/JumpToLatestFab';
import { LoadingFallback } from '../shared/LoadingFallback';
import { ProviderConfig } from '../../types/provider';
import { MessageRole, type LoggedTrade } from '../../types';
import type { Message } from '../../types/message';
import {
    buildSkillsIndexForPrompt,
} from '../../services/trade/tradeChatContext';
import {
    buildTradeChatSystemPrompt,
    formatRiskConstitutionBlock,
    resolveEffectivePromptProfile,
} from '../../constants/prompts/tradingKernel';
import { PAPER_TRADING_PROMPT } from '../../services/analysis/deskToolShared';
import { activeStrategiesBlock } from '../../services/learning/strategyStore';
import { WorkspaceGreeting, WorkspaceStarters } from './WorkspaceHome';
import { setWorkspaceLayout } from '../../utils/workspaceLayout';
import SelectionQuoteBar from './panels/SelectionQuoteBar';
import { formatQuotedSelection } from '../../utils/selectionQuoteCore';
import { useAutoScrollMachine } from '../../hooks/useAutoScrollMachine';
import {
    answerUserInput,
    cancelUserInput,
    listPendingInput,
    subscribeUserInput,
    type AskRequest,
} from '../../services/analysis/askUserInput';
import { AUGUST_ASK_EVENT, consumePendingAsk, isAskDelivered, markAskDelivered } from '../settings/TellAugustBar';
import { deleteSessionDrawings, type ChartDrawing } from '../../services/trade/chartDrawings';
import type { MessageLevelLines } from '../../services/trade/keyLevels';
import type { TradeProposal } from '../../services/trade/proposedTrade';
import type { SettlementCorrectionProposal } from '../../services/trade/settlementCorrection';
import type { TradeActionProposal } from '../../services/trade/tradeActionProposal';
import type { RiskChangeProposal } from '../../services/trade/riskChangeProposal';
import type { AiSettingProposal } from '../../services/trade/aiSettingProposal';
import type { WatchPlan } from '../../services/trade/tradePlanLevels';
import { entriesForSession, PANEL_MAX_MODELS } from '../../services/trade/chatSessions';
import { liveMarkForSymbol } from '../../services/trade/symbolMark';
import * as chatStore from '../../services/trade/chatStore';
import type { LiveEntry } from '../../services/trade/chatStore';
import { createChatTurnRunner } from '../../services/trade/chatTurnRunner';
import { isWorkspaceOpening } from '../../services/trade/workspaceOpening'; import { holdDockSend } from '../../services/trade/queuedFollowUp';
import { setAgentChartSink, wasOpenedByAgent } from '../../services/infrastructure/agentChartSink';
import type { ChatTurnRunnerDeps, PanelTurnContext } from '../../services/trade/chatTurnRunner';
import type { ChartSnapshot } from './TradingChart';
import type { ChartInterval } from '../../utils/chartIntervals';
import { baseOf } from '../../utils/symbol';
import BiasChips from './BiasChips';
import SessionChip from '../shared/SessionChip';
import { saveBot, type AgentBot } from '../../services/agents/agentRoster';
import { resolveAgentContext, SINGLE_AGENT_MEMORY_BUDGET, type ResolvedAgentContext } from '../../services/agents/agentContext';
import { computeChatModelFallback, seatConfig } from '../../utils/providerUtils';
import { skillIndexRows, usableSkillRows } from '../../services/learning/SkillFileService';
import { promptSkillRows } from '../../services/learning/skillManage';
import { getMemoryFiles } from '../../services/learning/MemoryFilesService';
import { buildNotebookTopicsIndex } from '../../services/learning/memoryTopics';
import { indexBudgetFor } from '../../utils/promptIndexBudget';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, resolveContextWindow } from '../../utils/contextWindow';
import { collectContextDiagnostic } from '../../services/trade/diagnosticsRuntime';
import { computeContextRingUsage } from '../../utils/uiFormatting';
import { buildLearningRulesIndex } from '../../utils/learningRulesIndex';
import { storageService } from '../../services/infrastructure/StorageService';
import { buildProfileMemoryIndex } from '../../services/learning/profileMemory';
import { buildCuratedMemoryPromptBlock, getCachedCuratedMemorySnapshot } from '../../services/learning/curatedMemory';
import { buildGoalsIndex } from '../../services/goals/GoalService';
import type { ReasoningEffort } from '../../services/providers/reasoningControls';
import { useChatAttachments, type SendOptions } from '../../hooks/useChatAttachments';
import type { SoloTurnRow } from '../../services/trade/chatTurnMirror';
import { useQueuedFollowUp } from '../../hooks/useQueuedFollowUp';
import { useSessionGuardVerdict } from '../../hooks/useSessionGuard';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import * as watchService from '../../services/trade/watchService';
import * as levelWatch from '../../services/trade/levelWatchService';
import { isLocalSlash, slashTemplateOf, expandSlashTemplate, parsePlanSlashArgs } from '../../utils/composerRefs';
import { buildHandoffCheckpoint } from '../../utils/handoffCheckpoint';
const AutonomyControl = React.lazy(() => import('./panels/AutonomyDrawer').then(m => ({ default: m.AutonomyControl })));
import ChatHistoryPalette from './panels/ChatHistoryPalette';
import ChatTranscriptList from './panels/ChatTranscriptList';
import ChatComposer from './panels/ChatComposer';
import PanelSeatEditor from './panels/PanelSeatEditor';
import { contentVersion } from '../../services/learning/SkillFileService';
import { listProfileMemories } from '../../services/learning/profileMemory';
import {
    cycleTranscriptViewMode,
    getHarnessSettings,
    RISK_CONSTITUTION_MAX_CHARS,
    saveHarnessSettings,
    subscribeHarnessSettings,
} from '../../utils/harnessSettings';
import { isEditableKeyboardTarget } from '../../services/trade/chartDeckCore';
import {
    createNavHistory,
    pushNavHistory,
    stepNavBack,
    stepNavForward,
    type NavHistoryState,
} from '../../services/trade/toolVisualCore';
import ModelPicker from '../shared/ModelPicker';
import NewBotDialog from '../chat/NewBotDialog';
import TurnPlanPill, { useClearTurnPlanOnSettle } from './TurnPlanPill';
import { getActiveUsername } from '../../utils/activeUser';
import { getPaperAccount } from '../../services/paper/PaperBrokerService';

/** The running-turn identity moved beside the orchestrator that mints it
 *  (services/trade/chatTurnRunner); re-exported so the canvas owner
 *  (TradeView) keeps importing it from here. */
export type { PanelTurnContext };
/** Test hooks that moved with their caches — same names, same importers. */
export { __clearPacketCacheForTests } from '../../services/trade/chatTurnRunner';
export { __clearProposalStateForTests } from './panels/ChatTranscriptList';

interface TradeChatPanelProps {
    /** The Settings memory toggle — false strips the notebook-topics block
     *  from the dock seat prompt, the same promise the Agents surface keeps. */
    memoryEnabled?: boolean;
    /** The Settings → Strategies master switch — false strips the active plans
     *  and the uploaded books from this dock seat, the same promise the Chat
     *  surface keeps. */
    strategiesEnabled?: boolean;
    symbol: string;
    symbols?: import('../../services/analysis/MarketDataService').SymbolMeta[];
    onChangeSymbol?: (symbol: string) => void;
    interval: string;
    onChangeInterval?: (interval: ChartInterval) => void;
    providers: ProviderConfig[];
    selectedChatModel: string;
    onSelectChatModel: (modelId: string) => void;
    /** Websocket feed status label for the header hint only — the panel's
     *  context packet is fetched fresh per send regardless. */
    live?: boolean;
    /** Levels currently drawn on the chart (Entry/SL/TP) — forwarded to the
     *  desk tools so get_chart_view can report what the user sees. */
    chartLevels?: { label: string; price: number }[];
    /** The user's own chart drawings (trendlines, zones…) — model-readable. */
    chartDrawings?: ChartDrawing[];
    /** Shapes the MODEL drew via desk tools — merged into what the model
     *  reads (so it sees its own marks) and rendered by the chart. */
    modelDrawings?: ChartDrawing[];
    /** Desk-tool drawing surface (draw_on_chart / mark_trade_levels).
     *  `turn` names the RUNNING turn's session/entry/symbol/interval —
     *  persistence must key off IT, never off whichever session the user
     *  happens to be watching when the tool lands (per-turn identity). */
    addModelDrawings?: (drawings: ChartDrawing[], turn?: PanelTurnContext) => void;
    /** Clear only the model's own shapes (clear_chart_drawings scope=model). */
    clearModelDrawings?: (turn?: PanelTurnContext) => void;
    /** Clear model + user shapes (scope=all — only on the user's request). */
    clearAllDrawings?: (turn?: PanelTurnContext) => void;
    /** Captures the current chart (candles + drawings) as a PNG data URL. */
    onCaptureChart?: () => string | null;
    /** Plain-data snapshot of everything the canvas currently displays
     *  (last bars, mark, levels, drawings) — rides the context block so the
     *  model reads the SAME numbers the user sees, not a re-fetch. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** Roster bots — a session can be bound to one for its persona. */
    bots?: AgentBot[];
    /** The user's logged trade history — feeds the desk tools' recall /
     *  get_setup_history_stats so the model learns from what the user traded. */
    trades?: LoggedTrade[];
    /** Launches the FULL ensemble pipeline from this chat. Absent ⇒ the option
     *  is hidden. It resolves when the run ENDS: the pipeline writes the
     *  question and its streaming answer into the ACTIVE conversation, and this
     *  dock renders that conversation, so nothing is handed back and no entry
     *  needs an App-side message id stamped on it. */
    onRunAnalysis?: (prompt: string, images: Array<{ name: string; dataURL: string }>) => Promise<void>;
    /** Where a run that never started says why ("already running", "no
     *  providers configured") — the failures with no transcript row to carry
     *  them. Absent ⇒ a rejected run is silent, which reads as a dead button. */
    onAnalysisError?: (message: string) => void;
    /** Stop the running analysis (the pipeline's own cancel). The composer's
     *  Stop needs both this and the chat controller: a Full analysis is a chat
     *  turn WHOSE WORK is the pipeline, and aborting only the turn's controller
     *  left the run streaming under a bubble that said it had stopped. */
    onStopRun?: () => void;
    /** Resolve the message id `onRunAnalysis` handed back into the App-side
     *  message, so a settled answer can show what its verdict was built on —
     *  the why-avoid breakdown, the evidence the moderator actually saw, the
     *  stage ladder. Resolved lazily rather than copied into the entry, because
     *  a stored session would otherwise carry a whole `TradeAnalysis` per
     *  answer. Absent ⇒ the audit block does not render. */
    getAnalysisMessage?: (messageId: string) => Message | undefined;
    /** Approve on a decision card → App records it as an OPEN (PENDING)
     *  trade the outcome autopilot later scores, queues the approval-receipt
     *  harness turn and opens the undo window. Returns the journal ROW id on
     *  success (the undo handle), false on a refusal or a cancelled confirm.
     *  Absent ⇒ the Approve button is hidden (no journal attached). */
    onLogProposedTrade?: (proposal: TradeProposal, sessionId?: string) => Promise<string | false> | string | false | void;
    /** Reject on a decision card → App records the decline (the HOLD ledger,
     *  source 'desk') with the card's optional reason. Returns whether the
     *  record landed — false keeps the card live. */
    onRejectProposedTrade?: (proposal: TradeProposal, reason?: string) => boolean;
    /** Undo inside the approval window → App reverses the approval (row
     *  deleted, receipt message removed, plan watch disarmed). */
    onUndoApproval?: (decision: { rowId: string; planId?: string; entryId: string; sessionId?: string }) => void;
    /** Confirm a PROPOSED risk-limit / guard-preset change → App writes it
     *  through the settings writer the trader owns. */
    onConfirmRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void | Promise<void>;
    /** Dismiss a PROPOSED risk change — the setting is untouched. */
    onDismissRiskChange?: (proposal: RiskChangeProposal) => void;
    /** Revert a confirmed change inside its window. */
    onRevertRiskChange?: (proposal: RiskChangeProposal, sessionId?: string) => void | Promise<void>;
    /** Commit 4.7's AI-behavior decision card: confirm writes through the
     *  settings path the trader owns; dismiss and revert never write a new
     *  value. */
    onConfirmAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    onDismissAiSettingChange?: (proposal: AiSettingProposal) => void;
    onRevertAiSettingChange?: (proposal: AiSettingProposal, sessionId?: string) => void;
    /** Report a presented plan to the harness level-watch (TradeView arms
     *  it; a later price touch comes back as a [HARNESS SIGNAL] turn).
     *  `turn` carries the RUNNING turn's identity (see PanelTurnContext). */
    onPlanPresented?: (plan: WatchPlan, turn?: PanelTurnContext) => void;
    /** A message's Key Levels card pushes its resolved lines here so the
     *  canvas can draw them (toggle / pin / hover states already decided);
     *  null clears. Owned by TradeView — the chart stays the single renderer. */
    onChatLevelsChange?: (payload: MessageLevelLines | null) => void;
    /** Group rooms carried into the dock: the room renders INSIDE the session
     *  tabs (App owns the wiring — the dock only shows the slot). Absent ⇒
     *  those session options are hidden. The Coach inbox is not one of them:
     *  it lives on the Learning surface now. */
    renderGroupSurface?: (groupId: string) => React.ReactNode;
    /** Group rooms available to open as a session (title for the tab). */
    groups?: Array<{ id: string; name: string }>;
    /** Imperative scroll-to-entry bridge for App-level affordances ("Jump to
     *  latest analysis", the saved-analyses gallery's Locate). This dock is
     *  the app's only real transcript scroller, so it hands App a function
     *  that brings the entry with that id to the middle of the view; the
     *  cleanup passes null so App never calls into an unmounted dock. The
     *  transcript is virtualized, so the lookup runs over the CONVERSATION and
     *  scrolls by index — the row being asked for is usually not mounted. */
    registerScrollToMessage?: (fn: ((messageId: string) => boolean) | null) => void;
    /** Dock geometry controls, hoisted to the trade layout (drag handle).
     *  There is deliberately no `collapsed` prop: the dock is HIDDEN, not
     *  closed, so this component stays mounted while collapsed and this
     *  never renders a second copy of itself. See ChartAiDockRail below. */
    onToggleCollapsed?: () => void;
    expanded?: boolean;
    onToggleExpanded?: () => void;
    /** Create a group room. The dock could already OPEN rooms and create
     *  bots, but not make a new one — so "groups" in the dock meant
     *  "the groups that already exist elsewhere". The Chat rail owns
     *  both, and the dock is meant to be its compact form, not a
     *  second-class one. */
    onNewGroup?: () => void;
    /** The canonical conversation for the bot this session is bound to,
     *  as rows. LIVE, not a snapshot: App recomputes it whenever
     *  `messages` changes, so a turn said in the Agents surface appears in an
     *  already-open dock session without the trader reopening anything. */
    botThreadRows?: Message[];
    /** The Agents surface's current thread, handed over by the surface that owns
     *  the selection. Used ONLY for a session bound by `conversationId` — the
     *  link that makes one conversation visible in both homes. It is passed in
     *  rather than recomputed here because deciding which rows belong to a
     *  thread is `utils/agentThreads`' job and a second caller of it with its
     *  own arguments would be a second opinion about message ownership. */
    conversationRows?: Message[];
    /** App's active conversation id corresponding to `conversationRows`, so a
     *  session switch never merges stale rows from another conversation. */
    activeConversationId?: string | null;
    /** Unified synchronized new-chat handler owned by App so dock `+`, sidebar
     *  `New chat`, and keyboard shortcuts all create a clean thread in sync. */
    onNewChat?: (opts?: { symbol?: string; interval?: string; effort?: ReasoningEffort; soloModel?: string }) => void;
    /** Commit a bot turn asked HERE into the canonical conversation.
     *  Fired twice, the question first, so it shows in the other surface
     *  while it is still being answered. */
    onBotTurnCommit?: (bot: AgentBot, row: SoloTurnRow) => void;
    /** Commit a SOLO turn asked HERE into the conversation this session is bound
     *  to, keyed by the entry's own id. See `ChatTurnRunnerDeps.onSoloTurnCommit`
     *  — without it the merged thread is readable from this pane but nothing a
     *  trader types here ever reaches the other home. */
    onSoloTurnCommit?: ChatTurnRunnerDeps['onSoloTurnCommit'];
    /** Adopt (or mint) the App conversation a solo dock turn speaks into, and
     *  make the Agents surface show it. Without it a session started on the Trade
     *  screen had no thread at all, so nothing said here could ever appear
     *  there — the two homes were two transcripts wearing one app. */
    onSyncConversation?: ChatTurnRunnerDeps['onSyncConversation'];
    /** Park the turns a committed "Rewind to here" dropped in the conversation
     *  this dock merges with. See `ChatTurnRunnerDeps.onParkConversationRows`. */
    onParkConversationRows?: ChatTurnRunnerDeps['onParkConversationRows'];
    /** Jump straight to the Agents surface from the dock header. Routed
     *  through App's surface select so the directional enter animation
     *  (Chat arrives from the left) fires like every other Chat hop. */
    /** Triggers a fresh discovery of models from configured providers. */
    onRefreshModels?: RefreshModelsFn;
    /** Pin / unpin the signal behind an entry. Only entries that carry an
     *  App-side analysis message id can be pinned — a plain chat answer has no
     *  setup to track, and the Pinned list reads the flag off the message. */
    onToggleWatch?: (messageId: string) => void;
    /** Message ids currently pinned, so the chip shows the real state. */
    pinnedMessageIds?: ReadonlySet<string>;
    /** The top-right header-bar toggle for the collapsed Utility Rail — the
     *  rotated `Available to open` edge strip's replacement (2026-11-23). */
    onToggleUtilityRail?: () => void;
    utilityRailOpen?: boolean;
    /** The dock's decision-card handlers (audit P-6): confirm/dismiss a
     *  PROPOSED settlement fix or trade action. Confirm applies through App's
     *  journal/watch writers — the same path the Chat surface's card takes. */
    onConfirmSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onDismissSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onVoidSettlementCorrection?: (proposal: SettlementCorrectionProposal) => void;
    onConfirmTradeAction?: (proposal: TradeActionProposal) => void;
    onDismissTradeAction?: (proposal: TradeActionProposal) => void;
    /** The workspace's layout mode (Desk | Chat) — the empty state reads it. */
    layoutMode?: 'desk' | 'chat';
    /** Whether the pane holding this dock is on screen. Below lg the dock
     *  pane is display:none-hidden when another mode owns the screen, and the
     *  transcript's virtualizer must unmount in the SAME commit — Virtuoso
     *  against a 0×0 scroller is the infinite-update loop the top boundary
     *  catches. The async ResizeObserver gate (`scrollerVisible`) is the
     *  second net; this prop is the synchronous one. */
    paneVisible?: boolean;
    onConfirmStrategyActivation?: (proposal: import('../../services/trade/strategyActivation').StrategyActivationProposal, sessionId?: string) => void;
    onDismissStrategyActivation?: (proposal: import('../../services/trade/strategyActivation').StrategyActivationProposal) => void;
    onRevertStrategyActivation?: (proposal: import('../../services/trade/strategyActivation').StrategyActivationProposal, sessionId?: string) => void;
    onConfirmSessionPlan?: (proposal: import('../../services/trade/sessionPlan').SessionPlanProposal, sessionId?: string) => void;
    onDismissSessionPlan?: (proposal: import('../../services/trade/sessionPlan').SessionPlanProposal) => void;
    onRevertSessionPlan?: (proposal: import('../../services/trade/sessionPlan').SessionPlanProposal, sessionId?: string) => void;
    onConfirmRuleProposal?: (proposal: import('../../services/learning/candidateRuleLoop').RuleProposal, sessionId?: string) => void;
    onDismissRuleProposal?: (proposal: import('../../services/learning/candidateRuleLoop').RuleProposal) => void;
    onRevertRuleProposal?: (proposal: import('../../services/learning/candidateRuleLoop').RuleProposal, sessionId?: string) => void;
    /** Compact collapsed-rail controls rendered inline in Chat focus mode on Web. */
    leadingChrome?: React.ReactNode;
}

/** Build symbol/timeframe-aware starters for the calm empty state. The chip's
 *  text is what gets sent, byte-for-byte unchanged — no hidden rewrite. */
const buildQuickPrompts = (
    symbol: string,
    interval: string,
): { text: string; Icon: React.FC<{ className?: string }> }[] => {
    const base = baseOf(symbol) || 'BTC';
    const tf = interval || '1h';
    return [
        { text: `Scan top USDT futures setups around ${base}`, Icon: Activity },
        { text: `Audit ${base} ${tf} structure & positioning`, Icon: Crosshair },
        { text: 'Review my recent Trade Log edge', Icon: History },
    ];
};

/**
 * The collapsed Chart AI dock — a 10px column carrying only an expand
 * affordance, the name, and the live/busy light.
 *
 * Extracted from what used to be an early return inside TradeChatPanel so the
 * dock can be HIDDEN rather than closed. That panel used to render itself
 * twice: collapsed it returned this rail, expanded it returned the dock, and
 * React unmounted one to mount the other. Collapsing mid-turn therefore threw
 * away the composer draft, the scroll position and the in-flight stream —
 * the user collapsed the dock to see the chart, and came back to an empty one.
 * Now TradeView mounts the panel exactly once and hides it, so this is
 * presentation only and carries no panel state.
 */
export const ChartAiDockRail: React.FC<{
    onExpand: () => void;
    live: boolean;
}> = ({ onExpand, live }) => (
    <div
        className="flex h-10 w-full shrink-0 flex-row items-center gap-3 border-l border-hairline bg-surface-panel/40 px-3 lg:h-full lg:w-10 lg:flex-col lg:py-3"
        data-testid="trade-chat-rail"
    >
        <button
            type="button"
            onClick={onExpand}
            title="Expand Chart AI"
            aria-label="Expand Chart AI"
            className="rounded-control p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
        >
            <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
        </button>
        <span className="select-none text-ui-xs font-bold text-zinc-500 lg:[writing-mode:vertical-rl]">Chart AI</span>
        {/* `live` only, not `busy`: busy is derived from the chat store's
            running map inside the panel, and reproducing that subscription out
            here to animate one 8px light on a 10px column would be a second
            source of truth for the same fact. One click away is the dock. */}
        <span className={`h-2 w-2 rounded-full ${live ? 'bg-zinc-300' : 'bg-zinc-600'}`} />
    </div>
);

const newId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const TradeChatPanel: React.FC<TradeChatPanelProps> = ({
    memoryEnabled: globalMemoryEnabled, strategiesEnabled, symbol, symbols, onChangeSymbol, interval, onChangeInterval, providers, selectedChatModel, onSelectChatModel,
    chartLevels, chartDrawings, modelDrawings, addModelDrawings, clearModelDrawings, clearAllDrawings,
    onCaptureChart, getChartSnapshot, bots = [], trades = [], onRunAnalysis, onAnalysisError, onStopRun, getAnalysisMessage, onLogProposedTrade, onRejectProposedTrade, onUndoApproval, onConfirmRiskChange, onDismissRiskChange, onRevertRiskChange, onConfirmAiSettingChange, onDismissAiSettingChange, onRevertAiSettingChange, onPlanPresented,
    onChatLevelsChange,
    renderGroupSurface, groups = [],
    registerScrollToMessage,
    onToggleCollapsed, expanded, onToggleExpanded,
    onNewGroup, botThreadRows, conversationRows, activeConversationId, onNewChat, onBotTurnCommit,
    onSoloTurnCommit,
    onSyncConversation,
    onParkConversationRows,
    onToggleWatch, pinnedMessageIds, onToggleUtilityRail, utilityRailOpen,
    onConfirmSettlementCorrection, onDismissSettlementCorrection, onVoidSettlementCorrection,
    onConfirmTradeAction, onDismissTradeAction,
    onConfirmStrategyActivation, onDismissStrategyActivation, onRevertStrategyActivation,
    onConfirmSessionPlan, onDismissSessionPlan, onRevertSessionPlan,
    onConfirmRuleProposal, onDismissRuleProposal, onRevertRuleProposal,
    layoutMode = 'desk',
    paneVisible = true,
    onRefreshModels,
    leadingChrome,
}) => {
    // Session state lives in the module store (chatStore) so an in-flight
    // answer survives switching to another surface tab and back — the panel
    // unmounts, but the run keeps streaming into the store.
    const snap = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    // The session-guard verdict over the journal: whether a NEW trade may be
    // approved right now. The card prints the block; the log writer in App
    // refuses on the same computation, so a replayed card cannot log past it.
    const sessionGuard = useSessionGuardVerdict(trades);
    const sessions = snap.sessions;
    const activeId = snap.activeId;
    const [draft, setDraft] = useState('');
    const [contextAt, setContextAt] = useState<number | null>(null);
    // The same reader the Agents composer uses (hooks/useChatAttachments was
    // lifted out of this file so the second surface could reuse it verbatim).
    const {
        attachments, fileInputRef, attachFiles, add: addAttachment,
        remove: removeAttachment, clear: clearAttachments, images: attachedImages,
    } = useChatAttachments();
    const [showNewMenu, setShowNewMenu] = useState(false);
    // The customization menu is a click-outside popover: Escape closes it
    // wherever focus sits (the ONE dismiss contract, hooks/useEscapeClose).
    useEscapeClose(showNewMenu, () => setShowNewMenu(false));
    /** The reference's Agent-panel header cluster: + / history / ⋯ / ×. The
     *  history button opens a "Past Conversations" palette (search + recent
     *  sessions with relative times); ⋯ opens the Customization popover. */
    const [historyOpen, setHistoryOpen] = useState(false);
    const [historyQuery, setHistoryQuery] = useState('');
    const [historySel, setHistorySel] = useState(0);
    const [historyShowAll, setHistoryShowAll] = useState(false);
    const [showAttachMenu, setShowAttachMenu] = useState(false);
    const [showNewBot, setShowNewBot] = useState(false);
    const [panelPickerFor, setPanelPickerFor] = useState<string | null>(null);
    /** The transcript's scroll box. TWO readers, one node: the imperative
     *  jumps below read the ref, and the virtualized list needs the real
     *  HTMLElement as a PROP (`customScrollParent`) — a ref is null on the
     *  first render and never re-renders anything when it fills, so a callback
     *  ref feeds state as well. The list is mounted only once that state holds
     *  the node; Virtuoso is never handed a null parent to guess about. */
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
    const setScrollerRef = useCallback((node: HTMLDivElement | null): void => {
        scrollRef.current = node;
        setScrollEl(node);
    }, []);
    /** The transcript list's own handle — the only way to reach a row that is
     *  NOT mounted, which is most of a long conversation now. */
    const virtuosoRef = useRef<VirtuosoHandle | null>(null);
    /** Which Key Levels card currently owns the shared chart-levels channel
     *  (message id of the card that last PUSHED). Its unmount may clear the
     *  layer; any other card's clear is dropped — see handleCardLevels. */
    const chatLevelsOwnerRef = useRef<string | null>(null);

    const activeSession = sessions.find(s => s.id === activeId) ?? sessions[0];
    const isPanel = activeSession.kind === 'panel';
    /** The composer's thinking tier — read from the SESSION ROW, not component
     *  state. The dock unmounts when you hop to the Agents surface, so a `useState`
     *  here died with it and the two homes disagreed about what the chat was
     *  asking for. Both now render one chip over one field, and a turn sends
     *  exactly what the chip shows (`chatTurnRunner` → `resolveComposerEffort`). */
    const effort: ReasoningEffort = activeSession.effort ?? 'auto';
    /** Memory for THIS turn: the Settings switch AND the chat's own choice.
     *  Every reader below (prompt blocks, the runner's deps, the tool gate)
     *  takes this one value, so a memory-off chat cannot leak through one of
     *  them. See `ChatSession.memoryOff`. */
    const memoryEnabled = globalMemoryEnabled !== false && activeSession.memoryOff !== true;
    /** A bot session starts EMPTY, and that is correct: a bot's conversation
     *  belongs to `messages`, which this session renders as a view of
     *  (`entriesForSession`). Seeding the session with a copy of it on open
     *  is what made the dock's transcript a stale snapshot — the copy could
     *  never learn anything the canonical store did not already say. */
    const openBotSession = useCallback((botId: string): void => {
        chatStore.addSession({ botId });
    }, []);

    const boundBot = activeSession.botId ? bots.find(b => b.id === activeSession.botId) : undefined;

    // THE STORE CUT. A bot's conversation has exactly one owner — App's
    // `messages`, which is what the Journal, the analyses gallery, the learning
    // loop and the Chat rail all read, and what a bot turn is learned from. A
    // dock session's own `entries` is only a copy, seeded once when the bot was
    // opened, so anything said since was not there and reopening could not fix
    // a copy that was already stale.
    //
    // For a bot session, the session is therefore a VIEW of the canonical
    // conversation plus the row that has no counterpart yet: the answer
    // currently streaming, which joins `messages` only once it settles.
    //
    // ONE merge — `entriesForSession` in `services/trade/chatSessions.ts` — is
    // imported by BOTH readers: this render and the model's own history in
    // `chatTurnRunner`. That is the point: if the trader and the bot could read
    // two different conversations, the store cut would have moved the split
    // rather than closed it. A session with no counterpart passes through
    // untouched — `canonicalRows` is undefined unless this session IS a view of
    // a conversation, which means either a bot session (bound by `botId`) or a
    // Chat-surface session bound by `conversationId`. A chart-side session with
    // neither is a conversation of its own, with its own tool rounds and key
    // levels, and has no counterpart to be a view of.
    const canonicalRows = boundBot
        ? botThreadRows
        : (activeSession.conversationId && (!activeConversationId || activeSession.conversationId === activeConversationId)
            ? conversationRows
            : undefined);
    const entries = useMemo<LiveEntry[]>(
        () => entriesForSession(activeSession.entries, canonicalRows),
        [activeSession.entries, canonicalRows],
    );
    /** Busy in EITHER home. `running` is the dock's own stream; a session bound
     *  to a conversation is also busy while the CHAT surface is answering in it,
     *  because the two homes are one thread and the composer must show Stop (and
     *  refuse a second send) for a run it did not start. The registry is the
     *  pipeline's own — `beginConversationRun` — so this cannot drift from it. */
    const conversationBusy = !!activeSession.conversationId && !!snap.conversationRunning[activeSession.conversationId];
    const busy = !!snap.running[activeId] || conversationBusy;
    // The plan is turn-scoped: the same flag that shows Stop also owns the
    // pill's lifetime. When it flips false, clear this session's checklist so
    // a settled turn cannot leave a stale "In progress" above the composer.
    useClearTurnPlanOnSettle(activeId, busy);

    /** The freshest mark for the levels card's Dist column + "last" divider —
     *  read from the canvas snapshot (the markPrice@1s line), never a re-fetch.
     *  Given a symbol (a decision card's own coin), it answers for THAT coin
     *  only: the canvas mark when the canvas shows it, else that coin's fresh
     *  stream frame, else null — never the viewed coin's price. */
    const getMarkForDist = useCallback((forSymbol?: string): number | null => {
        const snap = getChartSnapshot?.() ?? null;
        if (forSymbol) return liveMarkForSymbol(forSymbol, snap);
        const m = snap?.markPrice ?? null;
        return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : null;
    }, [getChartSnapshot]);

    /** Ownership-arbitrated Key Levels → chart channel. Every Key Levels
     *  card reports (payload, ownerId) through this single dock-owned pipe:
     *  a PUSH always takes ownership (the most-recent card to draw owns the
     *  layer), and a CLEAR only forwards when it comes from the CURRENT
     *  owner — so card A unmounting can no longer null the live lines card
     *  B is still drawing (deep-dive 2026-09-15, KeyLevelsCard). */
    const handleCardLevels = useCallback((payload: MessageLevelLines | null, ownerId?: string): void => {
        if (payload) {
            chatLevelsOwnerRef.current = ownerId ?? null;
            onChatLevelsChange?.(payload);
        } else if (!ownerId || chatLevelsOwnerRef.current === ownerId) {
            chatLevelsOwnerRef.current = null;
            onChatLevelsChange?.(null);
        }
    }, [onChatLevelsChange]);

    /** Compact index of the trader's skill library — rides the system prompt
     *  so the model APPLYs existing skills and strategies instead of
     *  free-styling (the mandate lives in TRADE_CHAT_SYSTEM_PROMPT). Read
     *  FRESH on every prompt build (not a memo): a skill created, updated or
     *  merged mid-session — by `skill_write` or from the library — is in the
     *  next turn's prompt. One sync index read per send, against a network
     *  packet fetch: negligible. */
    const skillsIndexForPrompt = (config: ProviderConfig | null): string => {
        try {
            // The ONE projection (SkillFileService.skillIndexRows), so this
            // surface and the Agents surface name the same skills.
            // The notebook topics ride the same block — listing-first recall,
            // one line per subject, bodies on demand. ONE budget shared with
            // the Agents surface (utils/promptIndexBudget), scaled to the seat's
            // context window, so a small local model gets small indexes in
            // both homes.
            const budget = indexBudgetFor(config ? resolveContextWindow(config).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS);
            const store = getMemoryFiles();
            const topics = memoryEnabled !== false ? buildNotebookTopicsIndex(store.files, store.folders, budget.topics) : '';
            const goals = buildGoalsIndex(budget.goals);
            // The learned rules ride the same block as the Agents surface: they had
            // no reader at all before (the 2026-10-27 audit M-5), and a rule only one of
            // the two homes can see is the drift this file keeps fixing.
            const rules = memoryEnabled !== false
                ? buildLearningRulesIndex(storageService.loadLearningRules().rules, Math.min(6, budget.skills))
                : '';
            return [goals, buildSkillsIndexForPrompt(promptSkillRows(), budget.skills), rules, topics].filter(Boolean).join('\n\n');
        } catch {
            return '';
        }
    };

    /**
     * The ACTIVE strategy plans, injected beside the skills index so a skill
     * that references a plan and the plan itself travel together. Drafts are
     * deliberately excluded: an unapproved plan presented to a seat as
     * guidance is the defect the review flagged, and a store nothing reads is
     * the other half of it.
     */
    const strategiesForPrompt = (): string => {
        try {
            return activeStrategiesBlock(3, { enabled: strategiesEnabled });
        } catch {
            return '';
        }
    };

    // The solo chat model: a `providerId::modelId` selection (the composer's
    // picker is provider-qualified so duplicate model names across providers
    // can't silently route to the wrong one). Legacy bare model ids resolve
    // heuristically; when nothing matches, the first ready provider answers
    // so the dock never dies — but NEVER silently: modelIssue explains it.
    // One computation, shared with the Agents surface composer: a stale pick must
    // read the same in both places.
    const fallback = useMemo(() => computeChatModelFallback(providers, selectedChatModel), [providers, selectedChatModel]);
    const provider = fallback.provider;
    // Panels answer from seats and bots from their own model (this pick answers
    // when that one is gone), so a stale solo pick is not their problem. Either
    // way the fallback must be VISIBLE, never silent.
    const threadBot = activeSession?.botId ? bots?.find(b => b.id === activeSession.botId) : undefined;
    const botIssue = threadBot && !seatConfig(providers, threadBot.providerId, threadBot.modelId)
        ? `${threadBot.name} uses "${threadBot.modelId}", which is no longer configured.` : null;
    const modelIssue = isPanel ? null : activeSession?.botId ? botIssue : fallback.issue;

    /** Frozen session system-prompt cache — keeps the system prompt, Trader
     *  Profile, and Skill Index byte-identical across turns in a session so
     *  provider prefix prompt caching stays intact. Any mid-session skill or
     *  memory additions ride inside the latest user turn wrapper via
     *  `getIndexDeltaNote`. */
    const sessionSystemPromptCacheRef = useRef<Map<string, {
        prompt: string;
        skillSlugs: string[];
        /** slug → description snapshot, so the delta note can name EDITED or
         *  REMOVED skills, not only added ones. */
        skillIndexSnapshot: Record<string, string>;
        memorySig: string;
        /** slug → description snapshot of the frozen memory index. */
        memorySnapshot: Record<string, string>;
        strategiesSig: string;
    }>>(new Map());

    const activePromptCacheKeyRef = useRef<string>('');

    // The trader's Risk Constitution (Settings → Harness): injected FIRST in
    // the frozen prefix, length-capped, and hashed into the cache key — an
    // explicit edit in Settings starts a NEW prefix (never a mid-session
    // mutation by the harness), and no autonomous writer can touch harness
    // settings, so the block is immutable to the model and every loop.
    const riskConstitution = (getHarnessSettings().riskConstitution ?? '').slice(0, RISK_CONSTITUTION_MAX_CHARS);
    const constitutionBlock = formatRiskConstitutionBlock(riskConstitution);
    const constitutionHash = riskConstitution ? contentVersion(riskConstitution) : '';

    /** The system prompt every seat of this session answers under. Frozen per
     *  (session, seat, provider/model, promptProfile, memory/strategy toggle)
     *  so the system prefix never invalidates KV cache mid-session; mid-session
     *  skill/memory edits are surfaced via `getIndexDeltaNote` in the latest user turn. */
    const systemPromptFor = useCallback((bot?: AgentBot, roleNote?: string): string => {
        const promptProfile = resolveEffectivePromptProfile(provider);
        const cacheKey = [
            activeId,
            bot?.id ?? 'solo',
            bot ? symbol : '',
            provider?.id ?? '',
            provider?.selectedModel ?? '',
            promptProfile,
            memoryEnabled !== false ? 'mem1' : 'mem0',
            strategiesEnabled !== false ? 'strat1' : 'strat0',
            constitutionHash,
            roleNote ?? '',
        ].join('|');
        activePromptCacheKeyRef.current = cacheKey;
        const cached = sessionSystemPromptCacheRef.current.get(cacheKey);
        if (cached) return cached.prompt;

        const skillsBlock = skillsIndexForPrompt(provider);
        const strategiesBlock = strategiesForPrompt();
        const memoryBlock = memoryEnabled !== false
            ? buildProfileMemoryIndex(undefined, indexBudgetFor(provider ? resolveContextWindow(provider).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS).memory)
            : '';
        // The FROZEN curated-memory snapshot (USER.md + MEMORY.md), captured
        // once per session key below — mid-session `memory` writes land on
        // disk and answer with receipts, they never rewrite this prefix.
        const curatedMemoryBlock = memoryEnabled !== false
            ? buildCuratedMemoryPromptBlock(getCachedCuratedMemorySnapshot())
            : '';
        let agent: ResolvedAgentContext | null = null;
        if (bot) {
            try {
                const knownCoins = [...new Set(
                    (trades ?? [])
                        .map(t => t?.analysis?.coinName)
                        .filter((a): a is string => typeof a === 'string' && a.length >= 2),
                )];
                agent = resolveAgentContext(bot, { coin: symbol, knownCoins }, SINGLE_AGENT_MEMORY_BUDGET);
            } catch {
                agent = null;
            }
        }
        const persona = [agent?.persona, roleNote].filter(Boolean).join('\n\n');
        const kernelPrompt = buildTradeChatSystemPrompt(promptProfile);
        const base = `${constitutionBlock ? `${constitutionBlock}

` : ''}${kernelPrompt}${skillsBlock ? `\n\n${skillsBlock}` : ''}${strategiesBlock ? `\n\n${strategiesBlock}` : ''}${memoryBlock ? `\n\n${memoryBlock}` : ''}${curatedMemoryBlock ? `\n\n${curatedMemoryBlock}` : ''}${agent?.notes ? `\n\n## Your private notes\n${agent.notes}` : ''}${PAPER_TRADING_PROMPT ? `\n\n${PAPER_TRADING_PROMPT}` : ''}`;
        const skillRows = usableSkillRows(skillIndexRows());
        const skillSlugs = skillsBlock ? skillRows.map(r => r.slug) : [];
        const skillIndexSnapshot = Object.fromEntries(skillRows.map(r => [r.slug, r.description]));
        const memorySnapshot: Record<string, string> = {};
        if (memoryEnabled !== false) {
            try {
                for (const e of listProfileMemories(undefined).filter(e => !e.sensitive)) memorySnapshot[e.slug] = e.description;
            } catch { /* a snapshot miss just weakens the delta note */ }
        }
        const prompt = persona ? `${base}\n\n## Your role\n${persona}` : base;
        if (sessionSystemPromptCacheRef.current.size > 32) {
            const oldest = sessionSystemPromptCacheRef.current.keys().next();
            if (!oldest.done) sessionSystemPromptCacheRef.current.delete(oldest.value);
        }
        sessionSystemPromptCacheRef.current.set(cacheKey, {
            prompt,
            skillSlugs,
            skillIndexSnapshot,
            memorySig: memoryBlock,
            memorySnapshot,
            strategiesSig: strategiesBlock,
        });
        return prompt;
    }, [activeId, symbol, provider, trades, memoryEnabled, strategiesEnabled]);

    /** Compact delta note for skills/memory added or updated AFTER the session
     *  system prompt was frozen — injected into the latest user turn wrapper. */
    const getIndexDeltaNote = useCallback((): string => {
        const key = activePromptCacheKeyRef.current;
        const cached = key ? sessionSystemPromptCacheRef.current.get(key) : undefined;
        if (!cached) return '';
        const notes: string[] = [];
        try {
            // NAMED diffs against the frozen snapshots — a bare "changed" note
            // made the model burn a memory_read round just to learn WHAT
            // changed (the Wave-2 delta ruling).
            const skillRows = usableSkillRows(skillIndexRows());
            const currentSkillMap: Record<string, string> = Object.fromEntries(skillRows.map(r => [r.slug, r.description]));
            const addedSkills = skillRows.map(r => r.slug).filter(sg => !(sg in cached.skillIndexSnapshot));
            const removedSkills = cached.skillSlugs.filter(sg => !(sg in currentSkillMap));
            const editedSkills = skillRows.filter(r => r.slug in cached.skillIndexSnapshot && cached.skillIndexSnapshot[r.slug] !== r.description).map(r => r.slug);
            if (addedSkills.length > 0) notes.push(`New skills since session start: ${addedSkills.slice(0, 8).join(', ')} (call skill_view to read).`);
            if (editedSkills.length > 0) notes.push(`Skills edited since session start: ${editedSkills.slice(0, 8).join(', ')} (re-read with skill_view; the frozen copy is stale).`);
            if (removedSkills.length > 0) notes.push(`Skills removed/merged since session start: ${removedSkills.slice(0, 8).join(', ')} (drop them from your working set).`);
            if (memoryEnabled !== false) {
                const currentMemSlugs: Record<string, string> = {};
                try {
                    for (const e of listProfileMemories(undefined).filter(e => !e.sensitive)) currentMemSlugs[e.slug] = e.description;
                } catch { /* no store: no memory delta */ }
                const addedMem = Object.keys(currentMemSlugs).filter(sg => !(sg in cached.memorySnapshot));
                const removedMem = Object.keys(cached.memorySnapshot).filter(sg => !(sg in currentMemSlugs));
                const editedMem = Object.keys(currentMemSlugs).filter(sg => sg in cached.memorySnapshot && cached.memorySnapshot[sg] !== currentMemSlugs[sg]);
                if (addedMem.length > 0 || removedMem.length > 0 || editedMem.length > 0) {
                    const parts: string[] = [];
                    if (addedMem.length > 0) parts.push(`added: ${addedMem.slice(0, 6).join(', ')}`);
                    if (editedMem.length > 0) parts.push(`edited: ${editedMem.slice(0, 6).join(', ')}`);
                    if (removedMem.length > 0) parts.push(`removed: ${removedMem.slice(0, 6).join(', ')}`);
                    notes.push(`User memory index changed since session start — ${parts.join('; ')} (memory_read the ones that matter).`);
                }
            }
            const currentStrat = strategiesForPrompt();
            if (currentStrat !== cached.strategiesSig) {
                notes.push('Active strategies changed since session start.');
            }
        } catch {
            // Best effort; never break turn assembly
        }
        return notes.join(' ');
    }, [memoryEnabled, provider, strategiesEnabled]);

    /** What the model reads as "the drawings on the chart": the user's own
     *  shapes PLUS the model's marks from earlier turns — so it sees its own
     *  Entry/SL/TP lines and builds on them instead of redrawing. */
    const allDrawings = useMemo(
        () => [...(chartDrawings ?? []), ...(modelDrawings ?? [])],
        [chartDrawings, modelDrawings],
    );

    /** Resolve a `${providerId}:${modelId}` seat to a runnable config. */
    const configForSeat = useCallback((providerId: string, modelId: string) => seatConfig(providers, providerId, modelId), [providers]);

    // ── The chat orchestrator (services/trade/chatTurnRunner) ──────────────
    // send / runFullAnalysis / runHarnessTurn never touch JSX — they run the
    // turns through chatStore plus this deps object. Rebuilt with useMemo over
    // exactly these entries: send's former dep array (the intermediate
    // buildContextBlock / runSeatTurn / maybeReviewSessions callbacks became
    // internal to the factory), with `effort`, `symbol` and `interval` now
    // explicit instead of arriving only transitively through them.
    // The runner is built before the SLASH-AWARE send below: a ref reaches it.
    const slashSendRef = useRef<((raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>) | null>(null);
    const sendQueued = useCallback((raw: string, opts?: SendOptions): Promise<void> | void => slashSendRef.current?.(raw, undefined, opts), []);
    const runner = useMemo(() => createChatTurnRunner({
        symbol,
        interval,
        memoryEnabled,
        effort,
        selectedChatModel,
        chartLevels,
        allDrawings,
        trades,
        getChartSnapshot,
        captureChartPng: onCaptureChart,
        provider,
        configForSeat,
        systemPromptFor,
        getIndexDeltaNote,
        bots,
        activeId,
        draft,
        sessions,
        botThreadRows,
        conversationRows,
        activeConversationId,
        attachments,
        attachedImages,
        clearAttachments,
        setDraft,
        setContextAt,
        addModelDrawings,
        clearModelDrawings,
        clearAllDrawings,
        onPlanPresented,
        onBotTurnCommit,
        onSoloTurnCommit,
        onSyncConversation,
        onParkConversationRows,
        onRunAnalysis,
        onAnalysisError,
        sendQueued,
    }), [symbol, interval, memoryEnabled, effort, selectedChatModel, chartLevels, allDrawings, trades, getChartSnapshot, onCaptureChart, provider, configForSeat, systemPromptFor, getIndexDeltaNote, bots, activeId, draft, sessions, botThreadRows, conversationRows, activeConversationId, attachments, attachedImages, clearAttachments, setDraft, setContextAt, addModelDrawings, clearModelDrawings, clearAllDrawings, onPlanPresented, onBotTurnCommit, onSoloTurnCommit, onSyncConversation, onParkConversationRows, onRunAnalysis, onAnalysisError, sendQueued]);
    const { send: runnerSend, runFullAnalysis, runHarnessTurn } = runner;
    // The agent bridge reaches the live chart through this panel: an external
    // agent's draw / watch / plan-card call runs in the thread on screen with
    // the panel's own executor (services/infrastructure/agentChartSink).
    useEffect(() => setAgentChartSink({ run: runner.runAgentChartTool, getChartSnapshot, symbol, interval, chat: activeId, conversationId: activeConversationId }), [runner, getChartSnapshot, symbol, interval, activeId, activeConversationId]);
    // Slash templates ride HERE, in front of the runner: `/brief /audit /scan`
    // expand to their desk instructions; `/handoff` does NOT send — it mints a
    // fresh session whose first entry is the deterministic checkpoint.
    const send = React.useCallback(async (raw: string, retryOf?: string, opts?: SendOptions): Promise<void> => {
        const waiting = holdDockSend(raw, attachments, () => slashSendRef.current?.(raw, retryOf, { ...opts, held: attachments }));
        if (waiting) { if (!retryOf && provider) { setDraft(''); if (!isLocalSlash(raw)) clearAttachments(); } return waiting; }
        const template = slashTemplateOf(raw);
        if (!template) return runnerSend(raw, retryOf, opts);
        const rest = raw.trim().slice(('/' + template).length);
        if (template === 'plan') {
            // `/plan <request>` runs ONE read-only turn: execution, watches and
            // memory/skill writes are locked for it, then unlocked again. A
            // bare `/plan` is a command still being typed and sends nothing.
            const parsed = parsePlanSlashArgs(rest);
            if (parsed.action === 'empty') return;
            const sid = activeSession.id;
            chatStore.setPlanMode(true, sid);
            try {
                await runnerSend(parsed.request, retryOf, opts);
            } finally {
                chatStore.setPlanMode(false, sid);
            }
            return;
        }
        if (template === 'context') {
            if (!opts?.held) setDraft('');
            const sid = activeSession.id;
            const snapshot = collectContextDiagnostic({
                systemPromptText: systemPromptFor(boundBot),
                entries,
                provider,
            });
            chatStore.mutate(sid, st => ({
                ...st,
                updatedAt: Date.now(),
                entries: [
                    ...st.entries,
                    { id: newId('u'), role: 'user' as const, text: '/context', tools: [], at: Date.now() },
                    {
                        id: newId('a'),
                        role: 'ai' as const,
                        text: '',
                        tools: [`Context · ${snapshot.totalTokens.toLocaleString()} / ${snapshot.windowTokens.toLocaleString()} tokens (${snapshot.pctUsed}%) · 0 LLM tokens`],
                        contextDiagnostic: snapshot,
                        at: Date.now(),
                    },
                ],
            }));
            return;
        }
        if (template === 'compact') {
            if (!opts?.held) setDraft('');
            const [
                { compactConversationEntries },
                { saveCompactUndo },
                { readToolPayload },
            ] = await Promise.all([
                import('../../services/trade/compactCore'),
                import('../../services/trade/compactUndoStore'),
                import('../../services/trade/toolPayloadStore'),
            ]);
            const sid = activeSession.id;
            const priorLocalEntries = [...(activeSession.entries ?? [])];
            const priorCanonical = canonicalRows ? [...canonicalRows] : undefined;
            const boundConversationId = activeSession.conversationId || undefined;
            const priorEntries = [...entries];
            const snap = getChartSnapshot?.();
            const pinnedDrawings = [
                ...(snap?.drawings ?? []),
                ...(modelDrawings ?? []),
            ];
            const armedWatches = levelWatch.getArmedPlans().map(p => ({
                symbol: p.symbol,
                direction: p.direction,
                price: p.entry,
                planId: p.planId,
            }));
            const paperAcct = await getPaperAccount().catch(() => null);
            const result = compactConversationEntries({
                entries: priorEntries,
                keepRecentTurns: 2,
                focus: rest.trim() || undefined,
                activeSymbol: symbol,
                activeInterval: interval,
                pinnedDrawings,
                openPaperPositions: paperAcct?.positions ?? [],
                armedWatches,
                toolPayloadLookup: tid => readToolPayload(tid)?.text ?? null,
            });
            if (!result.compacted) {
                chatStore.mutate(sid, st => ({
                    ...st,
                    updatedAt: Date.now(),
                    entries: [
                        ...st.entries,
                        { id: newId('u'), role: 'user' as const, text: raw.trim(), tools: [], at: Date.now() },
                        {
                            id: newId('a'),
                            role: 'ai' as const,
                            text: '',
                            tools: [`Compact · ${result.reason ?? 'Nothing older to compact'} · 0 LLM tokens`],
                            compactReceipt: result.receipt,
                            at: Date.now(),
                        },
                    ],
                }));
                return;
            }
            const undoId = newId('cmp');
            const nowAt = Date.now();
            const checkpointEntry: LiveEntry = {
                id: newId('a'),
                role: 'ai' as const,
                text: result.checkpointText,
                tools: [],
                compactReceipt: { ...result.receipt, undoId },
                at: nowAt,
            };
            saveCompactUndo(undoId, {
                kind: 'desk',
                targetId: sid,
                entries: priorLocalEntries,
                ...(boundConversationId && priorCanonical
                    ? { conversationId: boundConversationId, messages: priorCanonical }
                    : {}),
            });
            chatStore.mutate(sid, st => ({
                ...st,
                updatedAt: nowAt,
                entries: [checkpointEntry, ...result.retainedEntries],
            }));
            if (boundConversationId && priorCanonical) {
                const keptIds = new Set(result.retainedEntries.map(e => e.id));
                const retainedMessages = priorCanonical.filter(m => keptIds.has(m.id));
                const checkpointMsg: Message = {
                    id: checkpointEntry.id,
                    role: MessageRole.AI,
                    text: result.checkpointText,
                    compactReceipt: checkpointEntry.compactReceipt,
                    createdAt: new Date(nowAt).toISOString(),
                };
                window.dispatchEvent(new CustomEvent('august:undo-compact', {
                    detail: { targetId: boundConversationId, messages: [checkpointMsg, ...retainedMessages] },
                }));
            }
            return;
        }
        if (template === 'doctor') {
            if (!opts?.held) setDraft('');
            const { collectDoctorDiagnostic } = await import('../../services/trade/diagnosticsRuntime');
            const sid = activeSession.id;
            const snap = getChartSnapshot?.();
            const snapshot = await collectDoctorDiagnostic({
                provider,
                effort,
                symbol,
                interval,
                sessionId: sid,
                planMode: chatStore.getPlanMode(sid),
                markPrice: snap?.markPrice ?? null,
                modelDrawings,
            });
            const passCount = snapshot.checks.filter(c => c.status === 'PASS').length;
            chatStore.mutate(sid, st => ({
                ...st,
                updatedAt: Date.now(),
                entries: [
                    ...st.entries,
                    { id: newId('u'), role: 'user' as const, text: '/doctor', tools: [], at: Date.now() },
                    {
                        id: newId('a'),
                        role: 'ai' as const,
                        text: '',
                        tools: [`Doctor · ${snapshot.overall} (${passCount}/${snapshot.checks.length} PASS) · 0 LLM tokens`],
                        doctorDiagnostic: snapshot,
                        at: Date.now(),
                    },
                ],
            }));
            return;
        }
        if (template === 'dream') {
            if (!opts?.held) setDraft('');
            const { runMemoryDream, formatDreamResultSummary, buildDreamUndoPayload } = await import('../../services/learning/memoryDream');
            const { saveToolPayload } = await import('../../services/trade/toolPayloadStore');
            const user = getActiveUsername() || 'default';
            const result = await runMemoryDream({ manual: true, username: user });
            window.dispatchEvent(new Event('august-memory-refresh'));
            const summary = formatDreamResultSummary(result);
            const undoDream = buildDreamUndoPayload(result);
            const dreamCallId = undoDream ? newId('dream') : '';
            if (undoDream) {
                saveToolPayload({
                    toolCallId: dreamCallId,
                    name: 'memory_dream',
                    label: 'Dream',
                    ok: result.ran,
                    artifact: null,
                    text: JSON.stringify({ ok: result.ran, summary, undoDream }),
                });
            }
            const sid = activeSession.id;
            chatStore.mutate(sid, st => ({
                ...st,
                updatedAt: Date.now(),
                entries: [
                    ...st.entries,
                    { id: newId('u'), role: 'user' as const, text: '/dream', tools: [], at: Date.now() },
                    {
                        id: newId('a'),
                        role: 'ai' as const,
                        text: summary,
                        tools: [`Compacted · ${summary}`],
                        ...(dreamCallId ? { toolIds: [dreamCallId] } : {}),
                        at: Date.now(),
                    },
                ],
            }));
            return;
        }
        if (template === 'handoff') {
            const snap = getChartSnapshot?.();
            const plans = levelWatch.getArmedPlans().filter(pl => pl.symbol === symbol);
            const lastUser = [...(activeSession.entries ?? [])].reverse().find(e => e.role === 'user' && e.text.trim());
            const checkpoint = buildHandoffCheckpoint({
                symbol,
                interval,
                markPrice: snap?.markPrice ?? null,
                drawings: (snap?.drawings ?? []).map(d => ({ shortId: d.shortId, label: d.label, kind: d.kind, points: d.points })),
                plans: plans.map(p => ({ planId: p.planId, symbol: p.symbol, direction: p.direction, entry: p.entry })),
                lastUserText: lastUser?.text ?? null,
            });
            const handoffSid = chatStore.addSession({ kind: 'solo', symbol, title: 'Handoff · ' + symbol });
            chatStore.mutate(handoffSid, st => ({
                ...st,
                entries: [...st.entries, { id: newId('u'), role: 'user' as const, text: checkpoint, tools: [], at: Date.now() }],
            }));
            return;
        }
        return runnerSend(expandSlashTemplate(template, { symbol, interval }, rest), retryOf, opts);
    }, [runnerSend, getChartSnapshot, symbol, interval, activeSession, systemPromptFor, boundBot, entries, provider, effort, modelDrawings, attachments, clearAttachments]);
    slashSendRef.current = send;

    // ── Per-session composer memory ─────────────────────────────────────────
    // The thinking tier is a session FIELD and is read straight off it above, so
    // there is nothing to restore here. The solo-model choice still lives in
    // App's state, so switching sessions still has to rebind it — the same way
    // panel sessions restore their seats. Reads the store fresh inside the
    // effect so it fires on SWITCH, not on every streaming patch.
    const soloModelRef = useRef(selectedChatModel);
    soloModelRef.current = selectedChatModel;
    // The composer textarea: focus returns here after a send or a slash pick.
    const composerRef = useRef<HTMLTextAreaElement | null>(null);
    /** Composer model change: keep the app-wide default AND bind it to the
     *  active session so coming back to this chat reselects it. The per-session
     *  half goes through the store's own writer, because the Agents surface's chip
     *  writes the same field and two rules for one row is how the two homes
     *  start answering with different models. */
    const changeSoloModel = useCallback((value: string): void => {
        onSelectChatModel(value);
        chatStore.setActiveSoloModel(value);
    }, [onSelectChatModel]);
    /** One write, on the row both homes read — no component state to keep in
     *  step, so nothing here can go stale while the Agents surface changes it. */
    const changeEffort = useCallback((next: ReasoningEffort): void => {
        chatStore.mutate(activeId, sess => ({ ...sess, effort: next }));
    }, [activeId]);

    // Follow the bottom while the answer streams — UNLESS the user scrolled
    // up to read. Wheel/touch position wins over the auto-follow: scrolling
    // up unpins (returning near the bottom, or sending a message, re-pins).
    //
    // ONE authority: Virtuoso. It measures the box it renders into and reports
    // the bottom on the SAME JUMP_AWAY_PX threshold the FAB uses, so the pin,
    // the control and the scroll can no longer disagree. The hand-rolled
    // ResizeObserver + MutationObserver pair this replaces existed for a real
    // bug — rows grow AFTER the last entry patch (the Key Levels card mounts,
    // markdown and fonts settle, a disclosure opens) and the newest lines were
    // left clipped below the fold with no way back, so the answer read as
    // truncated until a reload. That growth is still followed, from three
    // sides: Virtuoso re-arms its own follow on every output change and on a
    // viewport the composer shrinks; `onAtBottomChange` below catches growth
    // that crosses JUMP_AWAY_PX with no render at all; and
    // `onTotalHeightChanged` catches the growth too small to cross it. What
    // must NOT come back is the MutationObserver: it fires on every RECYCLED
    // row now, so it would fight Virtuoso for the same scrollTop on every
    // flick.
    const stickToBottomRef = useRef(true);
    /** The trader has scrolled away from the newest row — the one state the
     *  follow-the-bottom behaviour will NOT fix on its own, because a
     *  transcript that moves while you read it cannot be read. The jump
     *  control is the way back, and it is the same control the Agents surface
     *  mounts (components/shared/JumpToLatestFab.tsx), on the same threshold:
     *  one rule for both homes, so neither yanks a reader the other one
     *  offered a button for. */
    const [scrolledAway, setScrolledAway] = useState(false);
    /** Whether the scroller can be MEASURED at all. The dock pane below lg is
     *  mounted-hidden (`hidden` class, the chart/AI/Book switch owns the pane),
     *  and Virtuoso cannot survive a 0×0 scroller: its at-bottom math has no
     *  stable answer there, and the flip-flop between publishes is the
     *  infinite-update loop the top boundary catches. The transcript mounts
     *  only when geometry exists; a hidden pane shows nothing anyway, and the
     *  observer remounts the list the moment the pane returns. */
    const [scrollerVisible, setScrollerVisible] = useState(false);
    useEffect(() => {
        // Height alone is not enough: at <lg the whole pane can be display:none
        // (Chart/AI/Book flip), which zeroes offsetParent while a stale height
        // can still be reported. Both signals must agree before Virtuoso mounts.
        const measurable = (el: HTMLElement): boolean => el.clientHeight > 0 && el.offsetParent !== null;
        if (!scrollEl) { setScrollerVisible(false); return; }
        setScrollerVisible(measurable(scrollEl));
        const ro = new ResizeObserver(() => {
            setScrollerVisible(measurable(scrollEl));
        });
        ro.observe(scrollEl);
        return () => ro.disconnect();
    }, [scrollEl]);
    const setPinned = useCallback((pinned: boolean): void => {
        stickToBottomRef.current = pinned;
        const el = scrollRef.current;
        if (el) el.dataset.followPinned = pinned ? 'true' : 'false';
    }, []);
    /** The scroll offset at the last observation — what tells the two reasons
     *  for leaving the bottom apart. A reader who scrolls up MOVES scrollTop;
     *  content that grows underneath leaves it where it was. */
    const lastScrollTopRef = useRef(0);
    /** Grace window (performance.now() deadline) while Virtuoso settles its
     *  initial `initialTopMostItemIndex` heights after mount or session switch.
     *  Height measurement during initial mount can bounce `scrollTop` upward
     *  without any user input; cleared immediately on any real user gesture
     *  (wheel / pointerdown / touchstart / keydown). */
    const initialMountUntilRef = useRef(0);
    const isInitialMountSettling = useCallback((): boolean =>
        typeof performance !== 'undefined' && performance.now() < initialMountUntilRef.current, []);
    /** Newest row, now. 'LAST' resolves against the whole conversation, so
     *  this reaches a row that is not mounted — which a DOM query cannot. */
    const scrollToNewest = useCallback((behavior: 'auto' | 'smooth' = 'auto'): void => {
        virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior });
    }, []);
    /** A follow triggered by Virtuoso's own layout effect must never call back
     *  INTO it synchronously: on the <lg pane flip that re-entry is the loop
     *  the top boundary catches. Defer it one frame, coalesce bursts into one
     *  jump, and cancel any pending frame on unmount. */
    const pendingScrollRafRef = useRef<number | null>(null);
    const scheduleScrollToNewest = useCallback((): void => {
        if (pendingScrollRafRef.current !== null) return;
        pendingScrollRafRef.current = requestAnimationFrame(() => {
            pendingScrollRafRef.current = null;
            // Re-asked at the frame: the reader may have scrolled up between
            // the growth that queued this jump and now.
            if (!stickToBottomRef.current) return;
            const el = scrollRef.current;
            if (el) {
                el.scrollTop = el.scrollHeight;
                lastScrollTopRef.current = el.scrollTop;
            } else {
                scrollToNewest();
            }
        });
    }, [scrollToNewest]);
    useEffect(() => () => {
        if (pendingScrollRafRef.current !== null) {
            cancelAnimationFrame(pendingScrollRafRef.current);
            pendingScrollRafRef.current = null;
        }
    }, []);
    /** ONE definition of "the reader moved", asked by both follow paths, and it
     *  records the observation so the next question compares against now. The
     *  height path needs it as much as the bottom path: Virtuoso reports a
     *  height change for every RE-MEASURE, including rows mounting under an
     *  upward flick, and the pin can still be true at that moment — a move
     *  inside JUMP_AWAY_PX never flips the bottom state, so `onAtBottomChange`
     *  has not run to clear it. Reading the box here is what keeps that flick
     *  from being yanked back. */
    const readerMoved = useCallback((): boolean => {
        const top = scrollRef.current?.scrollTop ?? 0;
        if (isInitialMountSettling()) {
            lastScrollTopRef.current = top;
            return false;
        }
        // Only upward movement means the reader scrolled away from the bottom;
        // scrollTop increasing is programmatic follow or the reader returning
        // to the bottom, and must never unpin the follow.
        const moved = top < lastScrollTopRef.current - 1;
        lastScrollTopRef.current = top;
        return moved;
    }, [isInitialMountSettling]);
    const onAtBottomChange = useCallback((atBottom: boolean): void => {
        // A 0×0 scroller (a mounted-hidden pane) has no meaningful bottom, and
        // Virtuoso's answer there flip-flops between publishes — honouring it
        // is the infinite update the top boundary catches.
        const el = scrollRef.current;
        if (!el || el.clientHeight === 0 || el.offsetParent === null) return;
        const moved = readerMoved();
        if (atBottom) {
            // Virtuoso's `atBottomThreshold` is `JUMP_AWAY_PX` (240px). Never
            // let a flip inside that 240px band re-pin a reader who flicked up
            // 80px — only re-attach at the true bottom (<= 4px, matching
            // `onScroll` and `chatChips.tsx`).
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (dist <= 4) {
                setPinned(true);
                setScrolledAway(prev => (prev ? false : prev));
            }
            return;
        }
        // Left the bottom while pinned, with the offset untouched: the CONTENT
        // grew, or the dock was expanded out of its rail. Follow it — this is
        // the clipped-answer case, and the reader never asked to move.
        if (stickToBottomRef.current && !moved) {
            scheduleScrollToNewest();
            return;
        }
        // The reader scrolled away. Their position wins; the FAB is the way back.
        setPinned(false);
        setScrolledAway(prev => (!prev ? true : prev));
    }, [readerMoved, scheduleScrollToNewest, setPinned]);
    /** Virtuoso's own `followOutput` stays `false`: it is driven by React state
     *  rather than a synchronous ref, so an upward wheel mid-stream unpins the
     *  ref immediately while Virtuoso still holds stale `'auto'` until the next
     *  render and fires `scrollToCallback` on the next chunk resize. This panel
     *  is the single owner of follow-scroll via `stickToBottomRef` (new rows in
     *  the entries effect, height growth in `onTotalHeightChanged`, and bottom
     *  flips in `onAtBottomChange`). */
    const followOutput: FollowOutput = false;
    /** The third follow path: growth that never crosses JUMP_AWAY_PX. A Key
     *  Levels card mounting, a disclosure opening, markdown and fonts settling
     *  — each adds less than the threshold, so `atBottom` stays true, no state
     *  change is published, and Virtuoso's own size-increase trap (which arms
     *  only on that flip, and only for 100ms after an output change) never
     *  runs. The newest lines drift below the fold with no FAB to bring them
     *  back: the clipped answer this follow exists to prevent. Follow the
     *  height itself, on the same two conditions — pinned, and the reader has
     *  not moved the box. */
    const onTotalHeightChanged = useCallback((): void => {
        const el = scrollRef.current;
        // A collapsed rail is a zero-height box. Nothing is clipped because
        // nothing is shown, and Virtuoso's initial-location handshake is
        // waiting for a scroll such a box cannot make; the re-pin above lands
        // on the newest row when the dock is expanded.
        if (!el || el.clientHeight === 0 || el.offsetParent === null) return;
        const moved = readerMoved();
        if (moved || !stickToBottomRef.current) return;
        if (isInitialMountSettling()) {
            scrollToNewest();
        }
        scheduleScrollToNewest();
    }, [isInitialMountSettling, readerMoved, scheduleScrollToNewest, scrollToNewest]);
    /** The newest-message count and session the transcript last followed.
     *  A NEW trader message re-pins the follow even if they had scrolled up
     *  to read — sending is an action, and the answer must not land where
     *  they cannot see it. A retry keeps the same user row, so this counts
     *  user rows rather than comparing array lengths (the retry path drops
     *  the stale answers first, which changes the length without asking). */
    const prevUserCountRef = useRef(0);
    const prevActiveIdRef = useRef(activeId);
    const transcriptMounted = Boolean(scrollEl && scrollerVisible && paneVisible && entries.length > 0);
    const prevTranscriptMountedRef = useRef(false);
    useEffect(() => {
        // Wait until ChatTranscriptList is actually mounted before consuming
        // the initial scroll-to-newest — calling scrollToNewest() while
        // virtuosoRef is still null swallowed the reload jump.
        if (!transcriptMounted) {
            prevTranscriptMountedRef.current = false;
            return;
        }
        let repin = false;
        let newlyMountedOrSwitched = false;
        if (!prevTranscriptMountedRef.current) {
            prevTranscriptMountedRef.current = true;
            if (stickToBottomRef.current) {
                repin = true;
                newlyMountedOrSwitched = true;
            }
        }
        const userCount = entries.reduce((n, e) => n + (e.role === 'user' ? 1 : 0), 0);
        if (userCount > prevUserCountRef.current) repin = true;
        prevUserCountRef.current = userCount;
        if (prevActiveIdRef.current !== activeId) {
            prevActiveIdRef.current = activeId;
            repin = true;
            newlyMountedOrSwitched = true;
        }
        // A retry re-uses the user's row (so the count above does not move) and
        // then paints a fresh empty AI placeholder after it. That is a new
        // question from the trader's point of view, and the answer must be
        // visible even if they had scrolled up to press Retry.
        const last = entries[entries.length - 1];
        const beforeLast = entries[entries.length - 2];
        if (last?.role === 'ai' && last.streaming && !last.text?.trim() && beforeLast?.role === 'user') {
            repin = true;
        }
        if (!repin) return;
        if (newlyMountedOrSwitched && typeof performance !== 'undefined') {
            // Lazy MarkdownRenderer + Virtuoso initial item measurement can
            // settle across multiple frames after a reload or session switch.
            // Cleared immediately on any real user gesture or explicit jump to top.
            initialMountUntilRef.current = performance.now() + 1800;
        }
        setPinned(true);
        lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
        setScrolledAway(prev => (prev ? false : prev));
        // The jump is imperative because Virtuoso's followOutput is disabled
        // and this panel is the single owner of follow-scroll.
        scrollToNewest();
        scheduleScrollToNewest();
    }, [entries, activeId, transcriptMounted, scrollToNewest, scheduleScrollToNewest, setPinned]);
    /** One click returns to the newest row, and re-pins the follow so the next
     *  streamed line keeps arriving where the trader is looking. */
    const jumpToLatest = useCallback((): void => {
        setPinned(true);
        lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
        setScrolledAway(prev => (prev ? false : prev));
        scrollToNewest();
    }, [scrollToNewest, setPinned]);
    /** The reader's own scroll decides, the moment it happens. Comparing
     *  offsets between two Virtuoso callbacks cannot: an upward flick inside
     *  JUMP_AWAY_PX never flips the bottom state, the next height callback
     *  absorbs the new offset, and the token after that yanked the reader back
     *  down mid-read. So: the box moving UP while its content did not shrink
     *  is the reader (wheel, touch, keys or the scrollbar alike) — stop
     *  following at once and drop any queued jump. Reaching the true bottom
     *  again resumes the follow. Programmatic follows only ever move down. */
    useEffect(() => {
        const el = scrollEl;
        if (!el) return;
        el.dataset.followPinned = stickToBottomRef.current ? 'true' : 'false';
        let prevTop = el.scrollTop;
        let prevHeight = el.scrollHeight;
        const clearMountGrace = (): void => {
            initialMountUntilRef.current = 0;
        };
        const onScroll = (): void => {
            const top = el.scrollTop;
            const height = el.scrollHeight;
            const previousTop = prevTop;
            const wentUp = top < previousTop - 1 && height >= prevHeight;
            prevTop = top;
            prevHeight = height;
            if (wentUp) {
                const jumpedToTop = top <= 1 && previousTop > 40;
                if (isInitialMountSettling() && !jumpedToTop) {
                    if (stickToBottomRef.current) {
                        scrollToNewest();
                        scheduleScrollToNewest();
                    }
                    return;
                }
                if (jumpedToTop) clearMountGrace();
                setPinned(false);
                if (pendingScrollRafRef.current !== null) {
                    cancelAnimationFrame(pendingScrollRafRef.current);
                    pendingScrollRafRef.current = null;
                }
                setScrolledAway(prev => (prev ? prev : true));
                return;
            }
            if (!stickToBottomRef.current && height - top - el.clientHeight <= 4) {
                setPinned(true);
                lastScrollTopRef.current = top;
                setScrolledAway(prev => (prev ? false : prev));
            }
        };
        /** The first upward wheel while the follow is pinned is applied HERE,
         *  not by the compositor. Every follow writes an ABSOLUTE scrollTop,
         *  and a write that lands after the compositor applied a wheel but
         *  before the main thread heard of it overwrites that wheel: the flick
         *  vanished, no listener ever saw the box go up, and the next token
         *  kept following. Taking that one wheel on the main thread removes
         *  the race instead of guarding it: unpin, then scroll, in one step,
         *  with no compositor scroll in flight. Once unpinned this returns at
         *  once and the wheel scrolls natively again. */
        const onWheel = (e: WheelEvent): void => {
            clearMountGrace();
            if (e.deltaY >= 0 || e.ctrlKey || !stickToBottomRef.current) return;
            if (el.scrollHeight <= el.clientHeight + 1) return;
            e.preventDefault();
            setPinned(false);
            if (pendingScrollRafRef.current !== null) {
                cancelAnimationFrame(pendingScrollRafRef.current);
                pendingScrollRafRef.current = null;
            }
            setScrolledAway(prev => (prev ? prev : true));
            const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
            el.scrollBy({ top: e.deltaY * unit });
        };
        el.addEventListener('scroll', onScroll, { passive: true });
        el.addEventListener('wheel', onWheel, { passive: false });
        el.addEventListener('pointerdown', clearMountGrace, { passive: true });
        el.addEventListener('touchstart', clearMountGrace, { passive: true });
        el.addEventListener('keydown', clearMountGrace, { passive: true });
        return () => {
            el.removeEventListener('scroll', onScroll);
            el.removeEventListener('wheel', onWheel);
            el.removeEventListener('pointerdown', clearMountGrace);
            el.removeEventListener('touchstart', clearMountGrace);
            el.removeEventListener('keydown', clearMountGrace);
        };
    }, [scrollEl, setPinned, isInitialMountSettling, scrollToNewest, scheduleScrollToNewest]);

    // Pause-on-selection & overflow-anchor guard from autoScrollMachine:
    // complements the wheel unpin above so highlighting text mid-stream
    // immediately freezes auto-scroll without breaking the probe-flick fix.
    const autoScrollMachine = useAutoScrollMachine({
        scrollerRef: scrollRef,
        working: busy,
        onUserInteracted: useCallback(() => {
            setPinned(false);
            if (pendingScrollRafRef.current !== null) {
                cancelAnimationFrame(pendingScrollRafRef.current);
                pendingScrollRafRef.current = null;
            }
            setScrolledAway(prev => (prev ? prev : true));
        }, [setPinned]),
    });
    useEffect(() => {
        if (scrollEl) scrollEl.style.overflowAnchor = autoScrollMachine.overflowAnchor;
    }, [scrollEl, autoScrollMachine.overflowAnchor]);

    // Subscribe to live `ask_user_input` prompts so single-question quick
    // choices dock directly above the composer as a keyboard-navigable strip.
    const [pendingAsks, setPendingAsks] = useState<AskRequest[]>(() => listPendingInput());
    useEffect(() => subscribeUserInput(() => setPendingAsks(listPendingInput())), []);
    const activeQuickChoice = useMemo(() => {
        const req = pendingAsks[0];
        if (!req || req.questions.length !== 1) return null;
        const q = req.questions[0];
        if (!q || q.options.length === 0) return null;
        return {
            prompt: q.question,
            options: q.options.map(o => ({ id: o.id, label: o.label })),
            onSelect: (opt: { id: string; label: string }) => {
                answerUserInput(req.id, { [q.id]: opt.label });
            },
            onDismiss: () => {
                cancelUserInput(req.id);
            },
        };
    }, [pendingAsks]);

    // ── Imperative scroll-to-entry bridge (see registerScrollToMessage) ────
    // The dock owns the only real transcript scroller, so App's affordances
    // ("Jump to latest analysis", the saved-analyses gallery's Locate) route
    // the scroll through this registered function instead of a never-attached
    // handle. It resolves the id against the CONVERSATION and scrolls by index:
    // a `querySelectorAll('[data-entry-id]')` walk only ever saw the mounted
    // window, so Locate on an older analysis silently did nothing — the row it
    // wanted was the one Virtuoso had recycled. Ids are the chatStore entry id
    // (`data-entry-id`) and the App-side analysis message id (`data-message-id`),
    // which `entriesForSession` makes the same string. A miss is a deliberate
    // no-op: the group room renders no transcript, and an analysis card that
    // isn't in THIS dock's session must not yank the user somewhere unrelated.
    //
    // Written during render on purpose (see conventions › two idioms that look
    // like mistakes): App replays a parked Locate the instant this registers,
    // which is before any effect of this pass would have filled the ref.
    const entriesRef = useRef(entries);
    entriesRef.current = entries;
    useEffect(() => {
        if (!registerScrollToMessage) return;
        registerScrollToMessage((messageId: string): boolean => {
            if (!messageId) return false;
            const index = entriesRef.current.findIndex(e => e.id === messageId);
            if (index < 0) return false;
            virtuosoRef.current?.scrollToIndex({ index, align: 'center', behavior: 'smooth' });
            return true;
        });
        return () => { registerScrollToMessage(null); };
    }, [registerScrollToMessage]);

    // The composer's "ctx HH:MM PHT" badge reports when the LAST packet was
    // fetched — a fetch made for a DIFFERENT coin or a DIFFERENT session
    // says nothing about this one. Clear it on any switch so the badge falls
    // back to `SYMBOL · INTERVAL` until the first send under the new setup
    // stamps a real time (the stale previous-coin fetch time was the bug).
    useEffect(() => {
        setContextAt(null);
    }, [symbol, activeId]);

    // Switching sessions (via New chat, history palette, or sidebar) must close
    // transient popovers, reset scroll-away state, and clear composer remnants on
    // an unused empty solo thread. (Not when the opening workspace switched it.)
    const prevSessionSwitchRef = useRef(activeId);
    useEffect(() => {
        if (prevSessionSwitchRef.current === activeId) return;
        prevSessionSwitchRef.current = activeId;
        setShowNewMenu(false);
        setHistoryOpen(false);
        setPanelPickerFor(null);
        setScrolledAway(false);
        if (activeSession.entries.length === 0 && !busy && !isWorkspaceOpening() && !wasOpenedByAgent(activeId)) {
            setDraft('');
            clearAttachments();
        }
    }, [activeId, activeSession.entries.length, busy, clearAttachments]);

    // NOTE: no unmount-abort on purpose. Switching to another surface tab
    // unmounts this panel; the run must keep streaming into the store so
    // returning shows the completed answer. Only an explicit Stop (or
    // deleting a session) aborts.

    // Flush queued harness signals when the session goes idle. takeHarness-
    // Signals emits, so this re-runs with an empty queue and settles.
    // KIND GATE: runHarnessTurn streams into the ACTIVE session's transcript
    // — but the group room renders a different surface the dock
    // never shows chat entries in. Draining into one would consume the queue
    // invisibly (the warning vanishes without ever reaching a model turn).
    // With a non-chat session selected the signals HOLD in the store;
    // switching back to a chat session re-fires this effect and drains.
    // The hold notice logs ONCE per episode — `sessions` is a fresh array on
    // every store emit, so an ungated log would spam the console per tick.
    const heldNoticeRef = useRef<string | null>(null);
    useEffect(() => {
        // Sentinel notices (drawing-cross / candle-close watchdog evaluations)
        // queue in the isolated sentinel loop while a stream may be running;
        // an idle dock drains them into the SAME harness-signal queue the
        // level hits use, so the wake path below is the ONE path into a turn.
        if (!busy) watchService.drainIdleSentinelNotices(true, activeId);
        if (busy || snap.signals.length === 0) { heldNoticeRef.current = null; return; }
        const session = sessions.find(s => s.id === activeId) ?? sessions[0];
        if (session && session.kind !== 'solo' && session.kind !== 'panel') {
            if (heldNoticeRef.current !== session.id) {
                heldNoticeRef.current = session.id;
                console.info(`[Chart AI] holding ${snap.signals.length} harness signal(s): the active session is a ${session.kind}, not a chat — it will drain when a chat session is selected.`);
            }
            return;
        }
        heldNoticeRef.current = null;
        // HAND EACH WAKE TO ITS OWN THREAD. The queue records which session armed
        // a watch or owns the plan; the panel takes the signals for the session on
        // screen, and when the only queued ones belong to another CHAT session it
        // switches there and lets this effect drain them. Before this, a wake for
        // one chart was answered in whichever thread was on screen
        // (the 2026-10-27 audit L-7).
        const forActive = chatStore.takeHarnessSignals(activeId);
        if (forActive.length > 0) {
            void runHarnessTurn(forActive.map(s => s.text).join('\n\n'), forActive.some(s => s.fullAnalysis));
            return;
        }
        const owned = snap.signals.find(s => s.sid && sessions.some(x => x.id === s.sid && (x.kind === 'solo' || x.kind === 'panel')));
        if (owned?.sid && owned.sid !== activeId) {
            chatStore.setActiveId(owned.sid);
            return; // this effect re-runs with the owning session active
        }
        // Unbound signals (a level hit from a conversation, or a watch armed before
        // the field existed) still drain to the active session.
        const unbound = chatStore.takeHarnessSignals('unbound');
        if (unbound.length > 0) void runHarnessTurn(unbound.map(s => s.text).join('\n\n'));
    }, [busy, snap.signals, runHarnessTurn, activeId, sessions]);

    // ── Session management ──────────────────────────────────────────────────
    /** `botId` used to be a second parameter here, which made this a THIRD way
     *  to open a bot — one that silently skipped the history adoption in
     *  `openBotSession`. Every bot now comes in through that one helper, and
     *  the parameter is gone rather than merely unused, so it cannot be
     *  reintroduced by a call site that "just needs a quick session". */
    const addSession = useCallback((kind: 'solo' | 'panel' = 'solo'): void => {
        setShowNewMenu(false);
        setHistoryOpen(false);
        setPanelPickerFor(null);
        setScrolledAway(false);
        setDraft('');
        clearAttachments();
        if (kind === 'solo' && onNewChat) {
            onNewChat({
                symbol,
                interval,
                effort,
                ...(selectedChatModel ? { soloModel: selectedChatModel } : {}),
            });
            return;
        }
        // A new session starts bound to the chart + composer state on screen,
        // so coming back to it restores exactly this setup (send re-stamps on
        // every turn; a bot-bound session takes its model from the bot).
        const id = chatStore.addSession({
            kind,
            symbol,
            interval,
            effort,
            ...(kind === 'solo' && selectedChatModel ? { soloModel: selectedChatModel } : {}),
        });
        if (kind === 'panel') setPanelPickerFor(id);
    }, [symbol, interval, effort, selectedChatModel, onNewChat, clearAttachments]);

    const removeSession = useCallback((id: string): void => {
        // Abort the session's runs FIRST: chatStore.removeSession kills the
        // in-flight controllers, and a tool response already being processed
        // could otherwise save drawings after the delete and rebuild the
        // store (the delete-vs-flush resurrection the review found).
        chatStore.removeSession(id);
        // The session's drawings die WITH it — user's and the model's alike.
        // Without this, every deleted chat left a drawings store orphaned in
        // the store directory forever (the audit's session-delete finding).
        void deleteSessionDrawings(id);
    }, []);

    // ── Attachments ─────────────────────────────────────────────────────────
    // Reading files in is the shared hook's job (see useChatAttachments); the
    // chart snapshot is the one image that never came off the picker.

    const captureChart = (): void => {
        const png = onCaptureChart?.() ?? null;
        if (!png) return;
        addAttachment({ kind: 'image', name: 'chart.png', payload: png });
    };

    const ready = !!provider && (activeSession.kind !== 'panel' || (activeSession.panelModels?.length ?? 0) >= 2);
    useQueuedFollowUp(activeSession, ready, { symbol, interval, conversationId: activeConversationId }, send);
    /** Journal's one-tap stats trigger (P-5): the analytics tab's button asks
     *  the desk here, where the tools live, and the VERIFIED StatsCard renders
     *  from the tool receipt — the card the parity probe walks, never a
     *  second computation in the Journal. A read-only desk question, so the
     *  send needs no confirmation; a busy dock simply stays quiet (the button
     *  is a convenience, not a command). */
    useEffect(() => {
        const onDeskStats = (): void => {
            if (busy || !ready) return;
            void send('Show my setup stats: win rate with the Wilson 95% CI, per-playbook attribution, and the recent trade log rows.');
        };
        window.addEventListener('august:desk-stats', onDeskStats);
        return () => window.removeEventListener('august:desk-stats', onDeskStats);
    }, [send, busy, ready]);
    /** The settlement/strategy doors (P-6 + ruling #12): the Journal's trade
     *  detail, the watchlist's rows and the plan library each carry ONE tap
     *  that asks the desk to PROPOSE through its card — the card is the only
     *  writer, and the tap works from every surface because the dock hears
     *  them all. */
    useEffect(() => {
        const onDeskCorrect = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ tradeId?: string; symbol?: string; at?: string | number }>).detail ?? {};
            const when = detail.at ? new Date(detail.at as string | number).toISOString().slice(0, 16) : 'the logged time';
            void send(`Propose the settlement correction for the ${detail.symbol ?? 'logged'} trade recorded around ${when} (id ${detail.tradeId ?? 'unknown'}) — read the tape and my note, then propose the correction (or the void) through your card.`);
        };
        const onDeskSettle = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ messageId?: string }>).detail ?? {};
            void send(`Settle the watched signal (message ${detail.messageId ?? 'unknown'}): read the tape since it fired, decide the outcome, and propose it through your settlement card.`);
        };
        const onDeskStrategy = (ev: Event): void => {
            if (busy || !ready) return;
            const detail = (ev as CustomEvent<{ name?: string; action?: 'activate' | 'retire' }>).detail ?? {};
            void send(`Propose ${detail.action === 'retire' ? 'retiring' : 'activating'} my "${detail.name ?? 'trade plan'}" plan through your activation card.`);
        };
        const onDeskSetting = (ev: Event): void => {
            if (busy || !ready) return;
            // Settings' read-only status rows use askDesk('setting', …). The
            // desk owns the wording; this listener only delivers the request,
            // and the gated card applies nothing until the trader confirms.
            const detail = (ev as CustomEvent<{ target?: string; label?: string; next?: boolean }>).detail ?? {};
            void send(`Propose toggling ${detail.label ?? detail.target ?? 'an AI setting'} ${detail.next ? 'ON' : 'OFF'} via your setting confirmation card.`);
        };
        const onAugustAsk = (ev: Event): void => {
            if (busy || !ready) return;
            const text = (ev as CustomEvent<{ text?: string }>).detail?.text?.trim();
            if (!text) return;
            // The Settings modal's bar: the text IS the trader's message to the
            // desk. Consume the park (whichever path is delivering) and send.
            consumePendingAsk();
            if (isAskDelivered(text)) return;
            markAskDelivered(text);
            void send(text);
        };
        // The bar parks its text AND schedules the broadcast 400ms after
        // goto-workspace. A dock that mounted LATE — the broadcast already
        // fired at nobody — delivers the parked text HERE, in the same effect
        // that owns the listener, so either arrival order hands the desk the
        // ask exactly once (isAskDelivered collapses the overlap).
        const parkedAsk = consumePendingAsk();
        if (parkedAsk && !isAskDelivered(parkedAsk)) {
            markAskDelivered(parkedAsk);
            void send(parkedAsk);
        }
        window.addEventListener('august:desk-correct', onDeskCorrect);
        window.addEventListener('august:desk-settle', onDeskSettle);
        window.addEventListener('august:desk-strategy', onDeskStrategy);
        window.addEventListener('august:desk-setting', onDeskSetting);
        window.addEventListener(AUGUST_ASK_EVENT, onAugustAsk);
        return () => {
            window.removeEventListener('august:desk-correct', onDeskCorrect);
            window.removeEventListener('august:desk-settle', onDeskSettle);
            window.removeEventListener('august:desk-strategy', onDeskStrategy);
            window.removeEventListener('august:desk-setting', onDeskSetting);
            window.removeEventListener(AUGUST_ASK_EVENT, onAugustAsk);
        };
    }, [send, busy, ready]);

    // Past Conversations palette rows: newest first, title-filtered, capped
    // at 8 until "Show N more…" (the reference's exact behavior).
    const historyFiltered = [...sessions]
        .filter(s => !historyQuery.trim() || s.title.toLowerCase().includes(historyQuery.trim().toLowerCase()))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    const historyRows = historyShowAll ? historyFiltered : historyFiltered.slice(0, 8);
    const historyHidden = historyFiltered.length - historyRows.length;


    const isChatFocus = layoutMode === 'chat';
    /** The empty Chat canvas groups greeting + composer + starters in the
     *  vertical center (Claude-style); the composer moves to the bottom the
     *  moment the first message exists. */
    const emptyCentered = isChatFocus && entries.length === 0 && !panelPickerFor;
    const quickPrompts = useMemo(() => buildQuickPrompts(symbol, interval), [symbol, interval]);
    /** ONE composer element, mounted in the centered group while the canvas is
     *  empty (Chat layout) and below the transcript otherwise. */
    const activePlanMode = snap.planMode[activeId] === true;
    const handleUnlockPlanMode = useCallback((): void => {
        chatStore.setPlanMode(false, activeId);
    }, [activeId]);
    const handleRunContext = useCallback((): void => {
        void send('/context');
    }, [send]);
    const handleUndoCompact = useCallback((undoId: string): void => {
        void import('../../services/trade/compactUndoStore').then(({ takeCompactUndo }) => {
            const rec = takeCompactUndo(undoId);
            if (!rec) return;
            if (rec.kind === 'desk' && Array.isArray(rec.entries)) {
                chatStore.mutate(rec.targetId, st => ({
                    ...st,
                    updatedAt: Date.now(),
                    entries: rec.entries as LiveEntry[],
                }));
                if (rec.conversationId && Array.isArray(rec.messages)) {
                    window.dispatchEvent(new CustomEvent('august:undo-compact', {
                        detail: { targetId: rec.conversationId, messages: rec.messages },
                    }));
                }
                return;
            }
            if (rec.kind === 'chat' && Array.isArray(rec.messages)) {
                window.dispatchEvent(new CustomEvent('august:undo-compact', {
                    detail: { targetId: rec.targetId, messages: rec.messages },
                }));
            }
        });
    }, []);

    useEffect(() => {
        const queued = chatStore.consumePendingSlashCommand();
        if (queued) void send(queued);
        const onRunSlash = (ev: Event): void => {
            const cmd = chatStore.consumePendingSlashCommand()
                ?? (ev as CustomEvent<{ command?: string }>).detail?.command;
            if (cmd) void send(cmd);
        };
        const onFloatingSend = (ev: Event): void => {
            const text = (ev as CustomEvent<{ text?: string }>).detail?.text;
            if (text && text.trim()) void send(text.trim());
        };
        const onComposerInject = (ev: Event): void => {
            if (!paneVisible) return;
            const detail = (ev as CustomEvent<{ text?: string; focus?: boolean }>).detail;
            if (!detail?.text) return;
            const snippet = detail.text.trim();
            if (!snippet) return;
            setDraft(prev => (prev.trim() ? `${prev.trim()} ${snippet} ` : `${snippet} `));
            if (detail.focus !== false) {
                window.setTimeout(() => composerRef.current?.focus(), 0);
            }
        };
        const onAttachPng = (ev: Event): void => {
            const dataUrl = (ev as CustomEvent<{ dataUrl?: string; name?: string }>).detail?.dataUrl;
            if (!dataUrl) return;
            addAttachment({
                kind: 'image',
                name: `${symbol}-${interval}.png`,
                payload: dataUrl,
            });
            window.setTimeout(() => composerRef.current?.focus(), 0);
        };
        window.addEventListener('august:run-slash', onRunSlash);
        window.addEventListener('august:floating-send', onFloatingSend);
        window.addEventListener('august:composer-inject', onComposerInject);
        window.addEventListener('august:composer-attach-png', onAttachPng);
        return () => {
            window.removeEventListener('august:run-slash', onRunSlash);
            window.removeEventListener('august:floating-send', onFloatingSend);
            window.removeEventListener('august:composer-inject', onComposerInject);
            window.removeEventListener('august:composer-attach-png', onAttachPng);
        };
    }, [send, addAttachment, symbol, interval, paneVisible]);

    // Throttle context-ring token counting during active streaming: recompute
    // on stream start/settle, when entry count changes, or at most every 1500ms
    // while streaming — eliminating O(N) estimateTokens spikes on every token.
    const entriesForRingRef = useRef(entries);
    entriesForRingRef.current = entries;
    const [contextRingTick, setContextRingTick] = useState(0);
    useEffect(() => {
        if (!busy) return;
        const id = window.setInterval(() => setContextRingTick(t => t + 1), 1500);
        return () => window.clearInterval(id);
    }, [busy]);
    const contextRingEntriesKey = busy ? entries.length : entries;
    const contextRing = useMemo(() => {
        void contextRingTick;
        const diag = collectContextDiagnostic({
            systemPromptText: systemPromptFor(boundBot),
            entries: entriesForRingRef.current,
            provider,
        });
        return computeContextRingUsage({ totalTokens: diag.totalTokens, windowTokens: diag.windowTokens });
    }, [contextRingEntriesKey, busy, contextRingTick, provider, boundBot, systemPromptFor]);

    const composerNode = (
        <>
        <SelectionQuoteBar
            containerRef={scrollRef}
            onQuote={selected => {
                setDraft(prev => formatQuotedSelection(selected, prev));
                composerRef.current?.focus();
            }}
        />
        <ChatComposer
            layoutMode={layoutMode}
            embedded={emptyCentered}
            sessionId={activeId}
            quickChoice={activeQuickChoice}
            symbol={symbol}
            symbols={symbols}
            onChangeSymbol={onChangeSymbol}
            interval={interval}
            onChangeInterval={onChangeInterval}
            isPanel={isPanel}
            ready={ready}
            busy={busy}
            draft={draft}
            setDraft={setDraft}
            send={send}
            runFullAnalysis={runFullAnalysis}
            onRunAnalysis={onRunAnalysis}
            onStopRun={onStopRun}
            effort={effort}
            changeEffort={changeEffort}
            modelIssue={modelIssue}
            provider={provider}
            selectedChatModel={selectedChatModel}
            changeSoloModel={changeSoloModel}
            providers={providers}
            onRefreshModels={onRefreshModels}
            attachments={attachments}
            removeAttachment={removeAttachment}
            fileInputRef={fileInputRef}
            attachFiles={attachFiles}
            showAttachMenu={showAttachMenu}
            setShowAttachMenu={setShowAttachMenu}
            captureChart={captureChart}
            onCaptureChart={onCaptureChart}
            composerRef={composerRef}
            panelCount={activeSession.panelModels?.length ?? 0}
            pickerOpen={panelPickerFor === activeId}
            onTogglePicker={() => setPanelPickerFor(panelPickerFor === activeId ? null : activeId)}
            botName={boundBot ? boundBot.name : null}
            contextAt={contextAt}
            contextRing={contextRing}
            onRunContext={handleRunContext}
            chatMemory={{
                off: activeSession.memoryOff === true,
                // `entries` includes the bound conversation's rows, which the
                // store alone cannot see — an Agents-surface chat is locked too.
                locked: chatStore.isMemoryChoiceLocked(activeSession.id, entries.length > 0),
                globallyOff: globalMemoryEnabled === false,
                onToggle: () => { chatStore.setActiveMemoryOff(activeSession.memoryOff !== true, entries.length > 0); },
            }}
        />
        </>
    );

    const { transcriptViewMode } = useSyncExternalStore(
        subscribeHarnessSettings,
        getHarnessSettings,
        getHarnessSettings,
    );
    const cycleViewMode = useCallback((): void => {
        const current = getHarnessSettings().transcriptViewMode;
        saveHarnessSettings({ transcriptViewMode: cycleTranscriptViewMode(current) });
    }, []);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent): void => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
            if (e.key.toLowerCase() !== 'o') return;
            const target = e.target as HTMLElement | null;
            if (isEditableKeyboardTarget(target?.tagName, target?.isContentEditable)) return;
            e.preventDefault();
            cycleViewMode();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [cycleViewMode]);

    // Back / Forward session navigation history stack
    const [navHistory, setNavHistory] = useState<NavHistoryState>(() => createNavHistory(activeId));
    const navSteppingRef = useRef(false);
    useEffect(() => {
        if (!activeId) return;
        if (navSteppingRef.current) {
            navSteppingRef.current = false;
            return;
        }
        setNavHistory(prev => pushNavHistory(prev, activeId));
    }, [activeId]);
    const canNavBack = navHistory.index > 0;
    const canNavForward = navHistory.index >= 0 && navHistory.index < navHistory.stack.length - 1;
    const handleNavBack = useCallback((): void => {
        setNavHistory(prev => {
            const { next, targetId } = stepNavBack(prev);
            if (targetId && sessions.some(s => s.id === targetId)) {
                navSteppingRef.current = true;
                chatStore.setActiveId(targetId);
            }
            return next;
        });
    }, [sessions]);
    const handleNavForward = useCallback((): void => {
        setNavHistory(prev => {
            const { next, targetId } = stepNavForward(prev);
            if (targetId && sessions.some(s => s.id === targetId)) {
                navSteppingRef.current = true;
                chatStore.setActiveId(targetId);
            }
            return next;
        });
    }, [sessions]);

    return (
        <div
            className={`relative flex h-full min-h-0 flex-col ${isChatFocus ? 'bg-transparent' : 'bg-surface-panel/25'}`}
            data-testid="trade-chat-panel"
        >
            {/* Header — borderless tonal bar. In Chat focus mode it runs flush
                across the workspace with an interactive thread title switcher;
                in Desk mode it stays compact above the market context row. */}
            <div className={`@container flex shrink-0 items-center gap-1 ${
                isChatFocus
                    ? 'bg-transparent px-6 py-3'
                    : 'bg-transparent px-3 py-2.5'
            }`}>
                {isChatFocus && leadingChrome}
                {(isChatFocus || canNavBack || canNavForward) && (
                    <div className="flex shrink-0 items-center gap-0.5">
                        <button
                            type="button"
                            onClick={handleNavBack}
                            disabled={!canNavBack}
                            aria-label="Previous conversation"
                            title="Previous conversation"
                            data-testid="nav-history-back"
                            className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-30"
                        >
                            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            onClick={handleNavForward}
                            disabled={!canNavForward}
                            aria-label="Next conversation"
                            title="Next conversation"
                            data-testid="nav-history-forward"
                            className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-30"
                        >
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    </div>
                )}
                <button
                    type="button"
                    onClick={() => { setHistoryOpen(v => !v); setHistoryQuery(''); setHistorySel(0); setHistoryShowAll(false); }}
                    aria-expanded={historyOpen}
                    title={`${activeSession.title} — switch conversation`}
                    className="group flex min-w-0 flex-1 items-center gap-1 rounded-control px-1.5 py-1 text-left transition-colors hover:bg-white/[0.05]"
                >
                    <span className="min-w-0 truncate text-ui-sm font-medium tracking-[-0.01em] text-zinc-100">
                        {activeSession.title}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-300" aria-hidden="true" />
                </button>
                <div className="ml-auto flex shrink-0 items-center gap-0.5">
                    <React.Suspense fallback={<LoadingFallback variant="control" />}>
                        <AutonomyControl providers={providers} />
                    </React.Suspense>
                    <button type="button" onClick={() => addSession('solo')} aria-label="New chat" title="New chat"
                        className="hit-target flex items-center justify-center rounded-control p-1.5 text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-100">
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button type="button" onClick={() => { setHistoryOpen(v => !v); setHistoryQuery(''); setHistorySel(0); setHistoryShowAll(false); }}
                        aria-label="Past conversations" aria-expanded={historyOpen} title="Past conversations"
                        className={`hit-target flex items-center justify-center rounded-control p-1.5 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 ${historyOpen ? 'bg-white/[0.07] text-zinc-100' : 'text-zinc-500'}`}>
                        <History className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <div className="relative">
                        <button type="button" onClick={() => setShowNewMenu(v => !v)} aria-label="Customization" aria-expanded={showNewMenu} title="Customization"
                            className={`hit-target flex items-center justify-center rounded-control p-1.5 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 ${showNewMenu ? 'bg-white/[0.07] text-zinc-100' : 'text-zinc-500'}`}>
                            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        {showNewMenu && (
                            <>
                                {/* z-shield for backdrop and panel alike (the
                                    panel renders after, so it paints above) —
                                    the ONE click-outside rung, index.css
                                    --z-shield. */}
                                <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setShowNewMenu(false)} />
                                <div className="motion-popover-down absolute right-0 top-9 z-shield max-h-96 w-56 overflow-y-auto rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated" data-testid="chat-new-menu">
                                    {/* Minimal header (2026-12-16): the transcript mode and the
                                        Utility Rail trigger live here, not as two more header
                                        controls. The mode keeps Ctrl+O; this item cycles it and
                                        leaves the menu open so Normal · Audit · Calm can be stepped. */}
                                    <button type="button" onClick={cycleViewMode}
                                        data-testid="transcript-view-mode-pill"
                                        data-view-mode={transcriptViewMode}
                                        aria-label={`Transcript view mode: ${transcriptViewMode}`}
                                        className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                        <span>Transcript · <span className="font-figure text-zinc-400">{transcriptViewMode}</span></span>
                                        <span className="text-ui-2xs text-zinc-600">Ctrl+O</span>
                                    </button>
                                    <button type="button" onClick={() => { setShowNewMenu(false); onToggleUtilityRail?.(); }}
                                        aria-label={utilityRailOpen ? 'Close utility panel' : 'Open utility panel'}
                                        aria-expanded={!!utilityRailOpen}
                                        data-testid="utility-rail-open"
                                        className="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                        <PanelRightOpen className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" />
                                        {utilityRailOpen ? 'Close utility panel' : 'Utility panel'}
                                    </button>
                                    <div className="my-1 border-t border-hairline" aria-hidden="true" />
                                    {isPanel && (
                                        <button type="button" onClick={() => { setShowNewMenu(false); setPanelPickerFor(activeId); }}
                                            className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                            Panel models <span className="text-zinc-600">· {activeSession.panelModels?.length ?? 0}/{PANEL_MAX_MODELS}</span>
                                        </button>
                                    )}
                                    {/* The re-run that used to be the top-level ⟳
                                        button. Same behaviour, fresh context, one
                                        level deeper where it does not compete
                                        with getting to Chat. */}
                                    {(() => {
                                        const lastUser = [...entries].reverse()
                                            .find(x => x.role === 'user' && x.text && x.text !== '(chart screenshot)');
                                        return (
                                            <button type="button"
                                                onClick={() => { setShowNewMenu(false); if (lastUser) void send('', lastUser.id); }}
                                                disabled={!ready || busy || !lastUser}
                                                data-testid="dock-rerun"
                                                className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06] disabled:opacity-40">
                                                Re-run last question
                                            </button>
                                        );
                                    })()}
                                    {/* Gated on its handler like Collapse is: the
                                        Agents surface's pane passes none, and a row
                                        reading "Expand over chart" in a host with
                                        no chart is a promise plus a dead press. */}
                                    {onToggleExpanded && layoutMode !== 'chat' && (
                                        <button type="button" onClick={() => { setShowNewMenu(false); onToggleExpanded(); }}
                                            className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                            {expanded ? 'Shrink back' : 'Expand over chart'}
                                        </button>
                                    )}
                                    {/* The jump OUT of the dock. Stage 3 moved it
                                        here from a dedicated header icon: it is a
                                        route, not a frequent toggle, and the
                                        header lost its last chrome row. */}
                                    <div className="my-1 border-t border-hairline" />
                                    <p className="px-2 py-0.5 text-ui-2xs text-zinc-600">{isChatFocus ? 'Multi-model & rooms' : 'Start'}</p>
                                    <button type="button" onClick={() => addSession('panel')} className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                        New panel <span className="text-zinc-600">· up to {PANEL_MAX_MODELS} models</span>
                                    </button>
                                    <button type="button" onClick={() => { setShowNewMenu(false); setShowNewBot(true); }}
                                        data-testid="new-agent-option"
                                        className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                        New agent <span className="text-zinc-600">· create a roster bot</span>
                                    </button>
                                    {onNewGroup && (
                                        <button type="button" onClick={() => { setShowNewMenu(false); onNewGroup(); }}
                                            data-testid="new-group-option"
                                            className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                                            New room <span className="text-zinc-600">· create a group</span>
                                        </button>
                                    )}
                                    {renderGroupSurface && groups.length > 0 && groups.slice(0, 6).map(g => (
                                        <button key={g.id} type="button"
                                            onClick={() => { setShowNewMenu(false); const existing = sessions.find(s => s.groupId === g.id); if (existing) { chatStore.setActiveId(existing.id); return; } chatStore.addSession({ kind: 'group', title: g.name, groupId: g.id }); }}
                                            className="block w-full truncate rounded-control px-2 py-1 text-left text-ui-dense text-zinc-400 hover:bg-white/[0.06]" title={g.name}>
                                            {g.name} <span className="text-zinc-600">· room</span>
                                        </button>
                                    ))}
                                    {bots.length > 0 && bots.slice(0, 6).map(b => (
                                        <button key={b.id} type="button" onClick={() => openBotSession(b.id)}
                                            className="block w-full truncate rounded-control px-2 py-1 text-left text-ui-dense text-zinc-400 hover:bg-white/[0.06]" title={b.name}>
                                            {b.name} <span className="text-zinc-600">· as bot</span>
                                        </button>
                                    ))}
                                </div>
                            </>
                        )}
                    </div>
                    {/* Collapse is a lg+ affordance: below lg the owner passes no
                        handler (the dock is the session's whole surface), and the
                        old unguarded ✕ was a dead control that also armed the
                        desktop rail when the window later grew (audit R6 #22). */}
                    {onToggleCollapsed && (
                        <button type="button" onClick={onToggleCollapsed} aria-label="Collapse Chart AI" title="Collapse"
                            className="rounded-control p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100">
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    )}
                </div>
            </div>

            {/* Past Conversations palette — the reference's history command:
                search box, "Recent" rows with relative times, keyboard nav. */}
            {historyOpen && (
                <ChatHistoryPalette
                    rows={historyRows}
                    hidden={historyHidden}
                    sel={historySel}
                    query={historyQuery}
                    activeId={activeId}
                    canDelete={sessions.length > 1}
                    onQueryChange={v => { setHistoryQuery(v); setHistorySel(0); }}
                    onSelChange={setHistorySel}
                    onSelect={id => { chatStore.setActiveId(id); setHistoryOpen(false); }}
                    onDelete={id => removeSession(id)}
                    onShowAll={() => setHistoryShowAll(true)}
                    onClose={() => setHistoryOpen(false)}
                />
            )}

            {/* Panel seat editor (while a panel is still short of 2 seats). */}
            {panelPickerFor && (
                <PanelSeatEditor
                    sessionId={panelPickerFor}
                    sessions={sessions}
                    bots={bots}
                    provider={provider}
                    renderSeatPicker={({ onChange, disabledValues }) => (
                        <ModelPicker providers={providers} value="" mode="provider-model" onChange={onChange} compact
                            disabledValues={disabledValues}
                            onRefreshModels={onRefreshModels}
                            placeholder="+ add model" />
                    )}
                    onClose={() => setPanelPickerFor(null)}
                />
            )}

            {/* Group room: the roster surface the dock embeds (App owns the
                wiring) instead of the chat transcript. The Coach inbox used to
                render here too, behind a Chat | Coach switch; it is the Learning
                surface's own tab now. */}
            {activeSession.kind === 'group' && (
                <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar" data-testid="chat-group-surface">
                    <div
                        data-testid={isChatFocus ? 'chat-reading-column' : undefined}
                        className={isChatFocus ? 'mx-auto flex min-h-full w-full min-w-0 max-w-[740px] flex-col' : 'flex min-h-full min-w-0 flex-col'}
                    >
                        {renderGroupSurface?.(activeSession.groupId ?? '')}
                    </div>
                </div>
            )}
            {activeSession.kind !== 'group' && (
            <>
            {/* The market context line: the code-calculated bias read, and —
                beside it — the session chip the content bar used to carry
                (owner 1.3.1): "is it Asia or London right now" reads where
                the market context already is. The chips truncate first, so
                the disclosure trigger stays reachable at the dock's floor.
                CHAT layout hides it: the desk's market read is chart
                context, and a pure-chat pane carries no chart to be bearish
                about (the UI audit's dock-bias-in-chat defect). The rest of
                the pane — transcript, jump control, composer — renders in
                both layouts. */}
            {layoutMode !== 'chat' && (
            <div className="flex min-w-0 items-center" data-testid="bias-row">
                <div className="min-w-0 flex-1">
                    <BiasChips symbol={symbol} interval={interval as ChartInterval} />
                </div>
                <div className="shrink-0 pr-2">
                    <SessionChip />
                </div>
            </div>
            )}
            {/* The transcript's own box. The 40px bottom gutter is RESERVED
                for the jump control: it is outside the scrolling viewport, so
                a partially-scrolled last line can never sit under the button.
                The gutter ends at the composer, which is where the control
                belongs. */}
            <div className="relative flex min-h-0 flex-1 flex-col pb-10">
            <div ref={setScrollerRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain custom-scrollbar"
                role="log" aria-live="polite" aria-busy={entries.some(e => e.streaming)}
                aria-label="Chart AI conversation">
                <div
                    data-testid={isChatFocus ? 'chat-reading-column' : undefined}
                    className={isChatFocus
                        ? 'mx-auto flex min-h-full w-full min-w-0 max-w-[740px] flex-col px-6 pt-7 pb-16'
                        : 'flex min-h-full w-full min-w-0 flex-col px-4 pt-5 pb-12'}
                >
                {entries.length === 0 && !panelPickerFor && (
                    <div className={`flex flex-1 flex-col ${isChatFocus ? 'items-center justify-center gap-5 py-10' : 'justify-end gap-3'}`}>
                        <WorkspaceGreeting compact={!isChatFocus} />
                        {/* The composer rides IN the centered group while the
                            canvas is empty — greeting, composer and starters
                            are one unit — and moves to the bottom as soon as
                            the first message lands (see `emptyCentered`). */}
                        {isChatFocus && <div className="w-full max-w-[740px] text-left">{composerNode}</div>}
                        {isChatFocus && (
                            <>
                                {/* A starter sends when a model is ready; with
                                    none it drops into the composer so the
                                    trader sees the question, not a dead click. */}
                                <WorkspaceStarters onPick={text => {
                                    if (ready) { void send(text); return; }
                                    setDraft(text);
                                    composerRef.current?.focus();
                                }} />
                                {/* Chat stays chart-free (owner ruling); the
                                    chart is one quiet click away, never forced. */}
                                <button
                                    type="button"
                                    data-testid="welcome-show-chart"
                                    onClick={() => setWorkspaceLayout('desk')}
                                    className="inline-flex h-6 items-center rounded-control px-2 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                                >
                                    Show chart
                                </button>
                            </>
                        )}
                        {!isChatFocus && (
                            <div
                                className="-mx-2 flex flex-col"
                                data-testid="dock-quick-prompts"
                            >
                                {quickPrompts.map(({ text, Icon }) => (
                                    <button key={text} type="button" disabled={!ready} aria-label={text} onClick={() => void send(text)}
                                        className="group inline-flex min-h-9 w-full items-center gap-2.5 rounded-control px-2 py-1.5 text-left text-ui-sm text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:text-zinc-600 disabled:hover:bg-transparent"
                                    >
                                        <Icon className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-200 group-disabled:text-zinc-600" aria-hidden="true" />
                                        {/* No truncate: a starter's full text is
                                            the affordance — "Audit BTC 1h
                                            structure & positioning" never clips
                                            to "…" on desktop widths. */}
                                        <span className="min-w-0 flex-1">{text}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
                {scrollEl && scrollerVisible && paneVisible && entries.length > 0 && (
                    <ChatTranscriptList
                        key={activeId}
                        layoutMode={layoutMode}
                        entries={entries}
                        scrollParent={scrollEl}
                        virtuosoRef={virtuosoRef}
                        followOutput={followOutput}
                        onAtBottomChange={onAtBottomChange}
                        onTotalHeightChanged={onTotalHeightChanged}
                        send={send}
                        setDraftText={setDraft}
                        getAnalysisMessage={getAnalysisMessage}
                        resolveVerdictByIdentity={!!activeSession.conversationId}
                        symbol={symbol}
                        interval={interval}
                        onChangeSymbol={onChangeSymbol}
                        getMark={getMarkForDist}
                        onChatLevels={handleCardLevels}
                        onToggleWatch={onToggleWatch}
                        pinnedMessageIds={pinnedMessageIds}
                        sessionId={activeId}
                        onLogProposedTrade={onLogProposedTrade}
                        onRejectProposedTrade={onRejectProposedTrade}
                        onUndoApproval={onUndoApproval}
                        onConfirmRiskChange={onConfirmRiskChange}
                        onDismissRiskChange={onDismissRiskChange}
                        onRevertRiskChange={onRevertRiskChange}
                        onConfirmAiSettingChange={onConfirmAiSettingChange}
                        onDismissAiSettingChange={onDismissAiSettingChange}
                        onRevertAiSettingChange={onRevertAiSettingChange}
                        trades={trades}
                        sessionGuard={sessionGuard}
                        onConfirmSettlementCorrection={onConfirmSettlementCorrection}
                        onDismissSettlementCorrection={onDismissSettlementCorrection}
                        onVoidSettlementCorrection={onVoidSettlementCorrection}
                        onConfirmTradeAction={onConfirmTradeAction}
                        onDismissTradeAction={onDismissTradeAction}
                        onConfirmStrategyActivation={onConfirmStrategyActivation}
                        onDismissStrategyActivation={onDismissStrategyActivation}
                        onRevertStrategyActivation={onRevertStrategyActivation}
                        onConfirmSessionPlan={onConfirmSessionPlan}
                        onDismissSessionPlan={onDismissSessionPlan}
                        onRevertSessionPlan={onRevertSessionPlan}
                        onConfirmRuleProposal={onConfirmRuleProposal}
                        onDismissRuleProposal={onDismissRuleProposal}
                        onRevertRuleProposal={onRevertRuleProposal}
                        planMode={activePlanMode}
                        onUnlockPlanMode={handleUnlockPlanMode}
                        onUndoCompact={handleUndoCompact}
                    />
                )}
                </div>
            </div>
            {/* The jump control: it appears when the trader has scrolled away
                from the newest row, and while a turn is running it shows the
                INDETERMINATE ring — the answer is arriving down there. */}
            <JumpToLatestFab
                visible={scrolledAway || entries.some(e => e.streaming)}
                running={entries.some(e => e.streaming)}
                onJump={jumpToLatest}
            />
            </div>

            {/* The turn's docked Progress X/Y drawer sits immediately above the
                composer in BOTH layouts — this panel is the dock and the Chat
                composer. It renders nothing until the seat calls update_plan. */}
            <div className={isChatFocus ? 'mx-auto w-full max-w-[740px] px-6' : 'px-4'}>
                <TurnPlanPill sessionId={activeId} />
            </div>
            {/* Composer — the reference's layout: a workspace-style section
                header (symbol · panel seats · bot · packet age), then one
                rounded-bubble card holding the input and its toolbar, then a plain
                sentence-case disclaimer. Generous padding, no hard divider.
                While the Chat canvas is empty the composer sits IN the centered
                group instead of here (`emptyCentered`), so the three move as
                one unit. */}
            {!emptyCentered && composerNode}
            </>
            )}
            {/* New agent: the roster's create dialog, launched from this dock.
                Creating saves the bot and opens its bound session immediately. */}
            {showNewBot && (
                <NewBotDialog
                    open
                    onClose={() => setShowNewBot(false)}
                    providers={providers}
                    onCreate={draft => {
                        const bot: AgentBot = { ...draft, id: `bot-${Date.now()}`, createdAt: new Date().toISOString() };
                        saveBot(bot);
                        setShowNewBot(false);
                        // A brand-new bot has no history to adopt, but it goes
                        // through the same helper so there is exactly ONE way a
                        // bot session comes into existence.
                        openBotSession(bot.id);
                    }}
                />
            )}
        </div>
    );
};

export default React.memo(TradeChatPanel);
