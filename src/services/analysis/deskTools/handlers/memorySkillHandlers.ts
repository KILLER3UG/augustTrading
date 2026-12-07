/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import type { ProviderConfig } from '../../../../types/provider';
import type { SkillWriteReview } from '../../../learning/SkillFileService';
import type { Kline } from '../../../../types/message';
import { getHarnessSettings } from '../../../../utils/harnessSettings';
import {
    DUCKDUCKGO_API_BASE,
    DUCKDUCKGO_HTML_BASE,
    DEFAULT_SYMBOL,
} from '../../../../config/exchangeEndpoints';
import {
    KLINE_INTERVALS_5M_TO_1H,
    KLINE_INTERVALS_15M_TO_4H,
    KLINE_INTERVALS_15M_TO_1D,
    KLINE_INTERVALS_5M_TO_4H,
    KLINE_INTERVALS_5M_TO_1D,
    KLINE_INTERVALS_ALL_INTRADAY_1D,
} from '../../../../utils/chartIntervals';
import {
    ACTIONABLE_TOOL_META,
    ACTIONABLE_TOOLS,
    CACHEABLE_TOOLS,
    isBlockedInPlanMode,
    MEMORY_OFF_TOOLS,
    STAMPED_TOOLS,
    STATEFUL_DESK_TOOLS,
    TOOL_LABELS,
    toolLabel,
    UNTRUSTED_RESULT_TOOLS,
} from '../../../../utils/toolKinds';
import { skillFormatIssues, SKILL_BODY_SECTIONS } from '../../../../utils/skillFrontmatter';
import { baseOf } from '../../../../utils/symbol';
import { phtStamp } from '../../../../utils/timezone';
import { compactKlineRow, fullKlineRow } from '../../../../utils/klineRows';
import {
    RECENT_TRADES_WINDOW,
    buildRecentTradesBrief,
    selectRecentTrades,
    tallyLine,
} from '../../../../utils/recentTradesBrief';
import type { FinishReason } from '../../../../utils/finishReason';
import { truncatesOutput } from '../../../../utils/finishReason';
import { fenceUntrusted } from '../../../../utils/untrusted';
import {
    clipNote, clipReceipt, dataUnavailable, findArtifactIdIn, findClipIn, harnessNoteLegend, harnessTurn,
    isDataUnavailable, MINIMAL_CLIP_NOTE, neutralizeHarnessNotes,
} from '../../../../utils/harnessMarks';
import { buildMemoryHints } from '../../../../utils/memoryHints';
import { extractTraderQuestion, TRADER_QUESTION_MARKER } from '../../../trade/tradeChatContext';
import { HARNESS_CONTRACT_PROMPT } from '../../../../constants/prompts';
import type { GoalPatch, GoalRef, GoalTrigger } from '../../../../schemas/goal';
import { executeForgedTool, confirmedForgedToolDefinitions } from '../../../tools/toolForge';
import type { ChatMessage, ChatRequestOptions } from '../../../providers/GenericProviderService';
import { sendChatTurn, streamChatRequest } from '../../../providers/GenericProviderService';
import { carryOverSkillBodies, compactForWire } from '../../../providers/contextCompact';
import { DEFAULT_OUTPUT_RESERVE_TOKENS, measuredContextWindow, outputTokenBudget } from '../../../../utils/contextWindow';
import { stepEffortDown, type ReasoningEffort } from '../../../providers/reasoningControls';
import { calculateCorrelationRisk } from '../.././CorrelationRiskService';
import { filterTradesBySimulationMode, countSimulatedTrades, isSimulatedTrade, type SimulationStatsMode } from '../../../tracking/paperExecution';
import { paperAccountSnapshot, submitPaperOrder } from '../../../paper/PaperBrokerService';
import type { PaperOrderAction, PaperSide } from '../../../paper/paperCore';
import { MARKET_TOOLS, CHART_ACTION_TOOL_DEFS, deskToolsMandateFor, TEXT_TOOL_FALLBACK_PROMPT, shouldOfferChartImageTool } from '../.././deskToolShared';
import {
    canonicalizeArgsForHash,
    coerceToolArguments,
    formatTypedRepairRejection,
    recordCoercionAudit,
    stampAutoRepairBudgetOnRejection,
} from '../.././toolArgCoercionCore';
import { checkTurnIdempotency, recordTurnIdempotency } from '../.././turnIdempotencyCore';
import { PLAYBOOK_IDS, REPLAY_SUPPORTED_SETUPS } from '../../../../types/playbook';
// The moved vocabulary is re-exported for the lazy consumers and the
// contract suite: one definition, two addresses.
import {
    fetchDerivativesData,
    fetchFundingRate,
    fetchFuturesOHLCV,
    fetchFuturesTicker24h,
    fetchMarkIndex,
    fetchOrderBookDepth,
    fetchRecentLiquidations,
    normalizeSymbol,
    verifySymbolAgainstUniverse,
    estimateBookSlippage,
    fetchDeribitOptionsContext,
} from '../.././MarketDataService';
// The market-structure tools ride in LAZY, like the hybrid packet: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.
import type { ProfileAnchor } from '../.././marketTools';
import { candleAlignedTtlMs } from '../../../../utils/candleTtl';
import { CHART_INTERVALS, intervalSeconds, type ChartInterval } from '../../../../utils/chartIntervals';

/** The one lazy door to the market-structure tool adapters. */
const importMarketTools = (): Promise<typeof import('../.././marketTools')> => import('../.././marketTools');
import { SCORE_FORMULA } from '../../../trade/bestSetups';
import { getSessionContext } from '../../../infrastructure/SessionService';
import { handleRecallTool } from '../../../learning/MemoryRetrievalService';
import { formatFormingCandleLine, formatLiveMarkStamp, type FormingCandle } from '../../../trade/tradeChatContext';
import type { SignalMemoryRecipe } from '../../../../types/signal';
import { computeSetupClusterStats } from '../../../learning/setupClusterStats';
import { wilsonInterval95 } from '../../../signals/signalAccuracy';
import { MIN_RATE_SAMPLE } from '../.././journalTools';
import {
    RECEIPT_CHARS,
    clearToolArtifacts,
    isReadBackTool,
    readToolArtifact,
    storeToolArtifact,
} from '../.././toolArtifactStore';
import type { LoggedTrade } from '../../../../types';
import type { ToolAction } from '../../../../types/message';
import type { ChartDrawing } from '../../../trade/chartDrawings';
import { computeAtr14, evaluateChartDrawings } from '../../../trade/chartGeometry';
import { clearTurnPlan } from '../../../trade/turnPlan';
import type { RuinRiskResult } from '../.././MonteCarloService';
import type { ChartSnapshot } from '../../../../components/trade/TradingChart';
import type { DiagnosisBrief } from '../../../tracking/diagnosisBrief';
import { PANEL_MAIL_TOOLS, type PanelMailbox } from '../.././PanelMailbox';
import { intersectGoalPolicy, type SeatToolGrant } from '../../../../utils/toolKinds';
import { recordUsage, sameCommitArgs } from '../../../learning/featureUsage';

export const skillReviewFromTranscript = (
    messages: Array<{ content?: unknown }>,
): SkillWriteReview => {
    let indexVersion: string | undefined;
    const opened = new Map<string, string>();
    for (const m of messages) {
        const text = typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
                ? m.content
                    .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string')
                        ? (part as { text: string }).text
                        : '')
                    .join('\n')
                : '';
        if (!text) continue;
        const index = /"skills":\[[\s\S]*?"version":"([0-9a-f]{8})"/.exec(text);
        if (index) indexVersion = index[1];
        for (const read of text.matchAll(/^# (\S+)\nName: [^\n]*\nDescription: [^\n]*\nVersion: ([0-9a-f]{8})\b/gm)) {
            opened.set(read[1], read[2]);
        }
    }
    return { indexVersion, opened };
};

