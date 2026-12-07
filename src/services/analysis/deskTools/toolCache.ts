import { DeskToolCall } from './types';
/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import type { ProviderConfig } from '../../../types/provider';
import type { SkillWriteReview } from '../../learning/SkillFileService';
import type { Kline } from '../../../types/message';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import {
    DUCKDUCKGO_API_BASE,
    DUCKDUCKGO_HTML_BASE,
    DEFAULT_SYMBOL,
} from '../../../config/exchangeEndpoints';
import {
    KLINE_INTERVALS_5M_TO_1H,
    KLINE_INTERVALS_15M_TO_4H,
    KLINE_INTERVALS_15M_TO_1D,
    KLINE_INTERVALS_5M_TO_4H,
    KLINE_INTERVALS_5M_TO_1D,
    KLINE_INTERVALS_ALL_INTRADAY_1D,
} from '../../../utils/chartIntervals';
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
} from '../../../utils/toolKinds';
import { skillFormatIssues, SKILL_BODY_SECTIONS } from '../../../utils/skillFrontmatter';
import { baseOf } from '../../../utils/symbol';
import { phtStamp } from '../../../utils/timezone';
import { compactKlineRow, fullKlineRow } from '../../../utils/klineRows';
import {
    RECENT_TRADES_WINDOW,
    buildRecentTradesBrief,
    selectRecentTrades,
    tallyLine,
} from '../../../utils/recentTradesBrief';
import type { FinishReason } from '../../../utils/finishReason';
import { truncatesOutput } from '../../../utils/finishReason';
import { fenceUntrusted } from '../../../utils/untrusted';
import {
    clipNote, clipReceipt, dataUnavailable, findArtifactIdIn, findClipIn, harnessNoteLegend, harnessTurn,
    isDataUnavailable, MINIMAL_CLIP_NOTE, neutralizeHarnessNotes,
} from '../../../utils/harnessMarks';
import { buildMemoryHints } from '../../../utils/memoryHints';
import { extractTraderQuestion, TRADER_QUESTION_MARKER } from '../../trade/tradeChatContext';
import { HARNESS_CONTRACT_PROMPT } from '../../../constants/prompts';
import type { GoalPatch, GoalRef, GoalTrigger } from '../../../schemas/goal';
import { executeForgedTool, confirmedForgedToolDefinitions } from '../../tools/toolForge';
import type { ChatMessage, ChatRequestOptions } from '../../providers/GenericProviderService';
import { sendChatTurn, streamChatRequest } from '../../providers/GenericProviderService';
import { carryOverSkillBodies, compactForWire } from '../../providers/contextCompact';
import { DEFAULT_OUTPUT_RESERVE_TOKENS, measuredContextWindow, outputTokenBudget } from '../../../utils/contextWindow';
import { stepEffortDown, type ReasoningEffort } from '../../providers/reasoningControls';
import { calculateCorrelationRisk } from '.././CorrelationRiskService';
import { filterTradesBySimulationMode, countSimulatedTrades, isSimulatedTrade, type SimulationStatsMode } from '../../tracking/paperExecution';
import { paperAccountSnapshot, submitPaperOrder } from '../../paper/PaperBrokerService';
import type { PaperOrderAction, PaperSide } from '../../paper/paperCore';
import { MARKET_TOOLS, CHART_ACTION_TOOL_DEFS, deskToolsMandateFor, TEXT_TOOL_FALLBACK_PROMPT, shouldOfferChartImageTool } from '.././deskToolShared';
import {
    canonicalizeArgsForHash,
    coerceToolArguments,
    formatTypedRepairRejection,
    recordCoercionAudit,
    stampAutoRepairBudgetOnRejection,
} from '.././toolArgCoercionCore';
import { checkTurnIdempotency, recordTurnIdempotency } from '.././turnIdempotencyCore';
import { PLAYBOOK_IDS, REPLAY_SUPPORTED_SETUPS } from '../../../types/playbook';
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
} from '.././MarketDataService';
// The market-structure tools ride in LAZY, like the hybrid packet: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.
import type { ProfileAnchor } from '.././marketTools';
import { candleAlignedTtlMs } from '../../../utils/candleTtl';
import { CHART_INTERVALS, intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';

/** The one lazy door to the market-structure tool adapters. */
const importMarketTools = (): Promise<typeof import('.././marketTools')> => import('.././marketTools');
import { SCORE_FORMULA } from '../../trade/bestSetups';
import { getSessionContext } from '../../infrastructure/SessionService';
import { handleRecallTool } from '../../learning/MemoryRetrievalService';
import { formatFormingCandleLine, formatLiveMarkStamp, type FormingCandle } from '../../trade/tradeChatContext';
import type { SignalMemoryRecipe } from '../../../types/signal';
import { computeSetupClusterStats } from '../../learning/setupClusterStats';
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { MIN_RATE_SAMPLE } from '.././journalTools';
import {
    RECEIPT_CHARS,
    clearToolArtifacts,
    isReadBackTool,
    readToolArtifact,
    storeToolArtifact,
} from '.././toolArtifactStore';
import type { LoggedTrade } from '../../../types';
import type { ToolAction } from '../../../types/message';
import type { ChartDrawing } from '../../trade/chartDrawings';
import { computeAtr14, evaluateChartDrawings } from '../../trade/chartGeometry';
import { clearTurnPlan } from '../../trade/turnPlan';
import type { RuinRiskResult } from '.././MonteCarloService';
import type { ChartSnapshot } from '../../../components/trade/TradingChart';
import type { DiagnosisBrief } from '../../tracking/diagnosisBrief';
import { PANEL_MAIL_TOOLS, type PanelMailbox } from '.././PanelMailbox';
import { intersectGoalPolicy, type SeatToolGrant } from '../../../utils/toolKinds';
import { recordUsage, sameCommitArgs } from '../../learning/featureUsage';

export const TOOL_CACHE_TTL_MS = 30_000;

/** One page of a spilled tool result. Sized to stay inside the 12,000-char
 *  default budget WITH its continuation pointer, so a read-back never has to
 *  clip the body and can always say truthfully what remains. */
export const READ_PAGE_CHARS = 2000;
export const toolCache = new Map<string, { at: number; ttl: number; content: string }>();
/** The TTL check only skipped STALE reads; it never removed them, so the Map
 *  grew unbounded over a long session (23 tools × symbols × arg variants).
 *  Cap it and drop the oldest-inserted keys when full. */
export const TOOL_CACHE_MAX = 200;
export const cacheTool = (key: string, content: string, ttl: number = TOOL_CACHE_TTL_MS): void => {
    if (toolCache.size >= TOOL_CACHE_MAX && !toolCache.has(key)) {
        const oldest = toolCache.keys().next();
        if (!oldest.done) toolCache.delete(oldest.value);
    }
    toolCache.set(key, { at: Date.now(), ttl, content });
};

/** Machine-readable "the source failed" sentinel, and the clipping notes below,
 *  are owned by `utils/harnessMarks.ts` — one definition for the whole family so
 *  the fence legend that teaches a model to tell them apart cannot drift from
 *  the text actually emitted. A failed fetch must reach the model as UNKNOWN —
 *  prose like "no results" reads as evidence of absence ("there is no news"),
 *  which is a fabricated conclusion built on an outage. Never cache a sentinel;
 *  it would freeze an outage into the TTL. Re-exported from this module because
 *  this is where tool results are built, and cache and evidence guards already
 *  import the predicate from here. */
export const toolCacheKey = (call: DeskToolCall, scope?: string): string =>
    `${call.name}@${scope || 'anysymbol'}:${JSON.stringify(call.arguments ?? {}, Object.keys(call.arguments ?? {}).sort())}`;

/** Prepended to a cached payload so a replay can never read as a fresh read.
 *  Without it the model has no way to tell "the market has not moved" from
 *  "the desk refused to look" — and a confirming tool call that returns the
 *  same numbers is the difference between evidence and an echo. */
export const cacheAgeNote = (ageMs: number, ttlMs: number = TOOL_CACHE_TTL_MS): string =>
    `[DESK CACHE — this payload was fetched ${Math.round(ageMs / 1000)}s ago and is being replayed for the ${Math.round(ttlMs / 1000)}s window; the price stamp below (when present) is live.]`;

/** Steering line for a call this turn has already been answered. Deliberately
 *  NOT phrased as a failure: an `ok: false` here would read as "the desk is
 *  broken", which is exactly the belief that makes a seat try a third time.
 *  Named here rather than inlined because the run's repeat guard, the seat's
 *  tool-event line and any future transcript render have to agree on the wording. */
export const repeatCallNotice = (name: string, label: string, ageMs: number): string =>
    `ALREADY FETCHED — ${label} was called ${Math.round(ageMs / 1000)}s ago in this turn `
    + 'with these exact arguments and its full result is in your context above; it is '
    + 'not repeated here. '
    + `This is not a failure, and within the ${TOOL_CACHE_TTL_MS / 1000}s desk-cache window `
    + 'the data has not changed. Answer from the result you '
    + `already have — calling ${name} again with the same arguments returns this note, `
    + 'not the data.';

/** CACHE POLICY (2026-09-14 inverted): ONLY the pure network market reads
 *  cache — the whole reason the cache exists is sparing the exchange from N
 *  seats re-fetching identical prices within 30s. Everything else must run
 *  every call: a `remember` must be visible to the next `read_memory`, a
 *  re-issued write must actually write, and a read of local state right
 *  after a write must see the write. The old deny-list covered only the
 *  collaboration-memory trio, so `write_memory_note` → `get_notebook_map`
 *  replayed the PRE-WRITE cached map ("the notebook map has no such file")
 *  and the model retracted writes that had landed, then duplicated them
 *  under new names. These local reads are cheap; nothing is lost. */
/** \`\${SESSION_ID}\` fallback when a caller passes no sessionId: stable for
 *  this boot, never a fabricated cross-session identity. */
export const DESK_BOOT_SESSION_ID = `desk-${new Date().toISOString().slice(0, 10)}`;

/** Candle-aligned freshness for the KLINE-BACKED cache entries (the two
 *  STAMPED tools — both carry 5m→1d series). The flat 30s window was honest
 *  only by accident: the SHORTEST series inside the payload is the first to
 *  go stale, so the window is the time remaining before the current 5m bar
 *  closes (floored and capped exactly like KlineService's rule). A closed
 *  bar never changes; a forming one stops being servable the moment its
 *  close prints. Pure so check:contracts pins the bounds; the price stamp on
 *  a hit stays live regardless, because the body is re-stamped per call. */
export const klineBackedCacheTtlMs = (now: number): number => candleAlignedTtlMs('5m', now);

export const cacheableResult = (name: string): boolean =>
    CACHEABLE_TOOLS.has(name) || name.startsWith('custom_');

/**
 * Whether a REPEAT of this tool's call may be answered with a pointer to the
 * earlier result instead of the bytes.
 *
 * Exactly the tools whose second call is provably the same answer: cached
 * (byte-stable inside the TTL) and not re-stamped. A STAMPED tool caches its
 * body but re-appends this call's live mark price, so its repeat genuinely
 * carries new information — gating it would hide a price move, which is the one
 * thing a seat re-checks for. Exported so the rule is testable as a rule rather
 * than being inferred from a payload the test harness can hardly satisfy.
 */
export const isRepeatGatedTool = (name: string): boolean =>
    // CACHEABLE_TOOLS, not cacheableResult: the latter admits `custom_*`, and a
    // forged POST performs a WRITE. Gating it would answer the second call with
    // a success receipt for an action that never ran — the exact lie
    // toolForge's GET-only cache exists to prevent, and this gate short-
    // circuits before that cache is ever consulted. A repeated read recipe now
    // costs one extra fetch, which is the safe direction.
    CACHEABLE_TOOLS.has(name) && !STAMPED_TOOLS.has(name);

export const clearDeskToolCache = (): void => {
    toolCache.clear();
    // Artifacts are NOT cleared here: this runs at the START of a turn, and a
    // concurrent dock/Chat turn would lose the payloads its model is still
    // paging through. Each turn clears only its own owner token when it ends.
};

/** Cap on one tool result's injected size. It exists to stop a runaway payload
 *  compounding across a turn, not to ration the model: at 2 400 chars a 300-bar
 *  studies read was cut mid-fact, which is the "truncated evidence" the seat
 *  then reasons over. 12 000 fits a full studies read plus the level table;
 *  the artifact spill below is what keeps genuinely huge output pageable. */
