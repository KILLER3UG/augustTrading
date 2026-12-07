import { DeskToolCall, DeskToolResult } from './types';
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

export const MAX_DESK_TOOL_ROUNDS = 8;

/**
 * Wall-clock ceiling for ONE seat's whole tool-using turn, and the point where
 * the seat is told once, in words, to wrap up.
 *
 * `MAX_DESK_TOOL_ROUNDS` bounds the number of rounds; nothing bounded the
 * TIME. A seat spending a minute per round could sit in eight rounds for a
 * quarter of an hour with no signal to it or to the user. The notice rides the
 * newest tool result rather than a new message, so it cannot break the
 * assistant/tool pairing a provider validates.
 */
export const DESK_TURN_BUDGET_MS = 180_000;
export const DESK_TURN_WRAPUP_AT = 0.8;

/** Wall-clock ceiling for ONE tool call, and the reason a Stop is answered at
 *  once instead of when a socket feels like giving up.
 *
 * `MAX_DESK_TOOL_ROUNDS` counts rounds and `DESK_TURN_BUDGET_MS` bounds the
 * turn, but neither sees a call that never returns: the round simply awaits it,
 * the transcript stays on "calling…", and a Stop click does nothing until the
 * fetch dies on its own. Stage 20 puts this loop in front of a human watching a
 * live bubble, so a stuck tool reads as a hung app. Must stay well under
 * `DESK_TURN_BUDGET_MS`, or one lookup spends the entire turn. */
export const DESK_TOOL_TIMEOUT_MS = 20_000;

/** A lookup that outlives this says so on its own row. Two seconds is the
 *  threshold the mission sets for "anything over about 2 seconds". */
export const SLOW_CALL_NOTICE_MS = 2_000;
/**
 * Output budget for ONE tool round, and why it is no longer 4096.
 *
 * A round's job is a tool call, so it used to get a quarter of the answer's
 * room. On a reasoning route that number is spent INSIDE THE CHAIN OF THOUGHT:
 * thinking counts against `max_tokens` on DeepSeek, GLM, Anthropic and the
 * o-family, so a seat asked to decide at `high` or `max` could reach the ceiling
 * mid-thought and return a message with no call and no text. The loop read that
 * as "the seat chose not to call a tool", ended the turn, and the trader got an
 * empty answer wearing a "THE PROVIDER STOPPED EARLY" line — the bug this
 * constant is the front half of.
 *
 * 8192 is `TASK_BUDGETS.chat`: the same room the final answer gets, because a
 * thinking model needs the room to think AND emit. Still clamped by the
 * caller's own budget, so a 400-token clarification turn stays 400. The back
 * half of the fix is the empty-round repair in the loop (`thinkingRepairs`):
 * when even this runs out, the round is re-asked with doubled room, and then
 * with the thinking channel and the tools removed — never returned as nothing.
 */
export const DESK_ROUND_MAX_TOKENS = 8192;

/**
 * Run one desk-tool call inside its own deadline and under the seat's Stop.
 *
 * Neither exit throws past the batch: an assistant turn that asked for a tool
 * must be answered by a tool result or a provider rejects the transcript, so a
 * timed-out or stopped call comes back as a `DATA_UNAVAILABLE:` receipt naming
 * what the seat did not get. The loop's round-top abort check then ends the turn
 * honestly, and `toolTurn` marks it interrupted rather than failed.
 */
export async function withinToolDeadline(
    call: DeskToolCall,
    /** Receives a signal that aborts when the deadline passes or the turn is
     *  stopped. A tool that cannot honour it is not cancelled — it is only
     *  REPORTED as failed, which is the lie this parameter exists to stop a tool
     *  from having to tell (the 2026-10-27 audit T-1). */
    work: (signal: AbortSignal) => Promise<DeskToolResult>,
    signal?: AbortSignal,
    timeoutMs: number = DESK_TOOL_TIMEOUT_MS,
    onSlow?: (label: string) => void,
): Promise<DeskToolResult> {
    const label = toolLabel(call.name);
    const stopped = (reason: string): DeskToolResult => ({
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: dataUnavailable(label, reason, 'Answer from what you already have and name what you did not get.'),
    });
    // Already-stopped beats starting work that cannot be reported back.
    if (signal?.aborted) return stopped('the turn was stopped before this lookup ran');

    return new Promise<DeskToolResult>(resolve => {
        let settled = false;
        const finish = (r: DeskToolResult): void => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            window.clearTimeout(slowTimer);
            signal?.removeEventListener('abort', onAbort);
            resolve(r);
        };
        // One "still working" line per slow call. Not a spinner: the transcript
        // row already exists, so this is the only thing a seat (and the trader)
        // can be told without inventing a percentage.
        const slowTimer = window.setTimeout(() => {
            if (!settled) onSlow?.(label);
        }, SLOW_CALL_NOTICE_MS);
        // ONE child controller per call. The receipt and the work must agree about
        // whether the lookup is over: before this, a timed-out fetch kept running
        // (and a mutating tool kept mutating) after the seat had already been told
        // it failed. Aborting is best-effort — an executor that ignores the signal
        // still cannot outlive the receipt's meaning, it just cannot be stopped.
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            try { controller.abort(); } catch { /* older runtimes */ }
            finish(stopped(`did not answer within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        const onAbort = (): void => {
            try { controller.abort(); } catch { /* older runtimes */ }
            finish(stopped('the turn was stopped while this lookup ran'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        work(controller.signal).then(finish, () => finish(stopped('the lookup threw before it returned')));
    });
}

/**
 * A seat repeating itself is a different failure from a seat running long, and
 * the round cap cannot see it: an `A,B,A,B` replay burns every remaining round
 * while learning nothing, because each result is served from the 30s cache.
 * Three identical calls, or an alternating pair seen twice, ends the turn.
 */
export const STALL_REPEAT_LIMIT = 3;

/** A seat replaying its own calls is not making progress, and a round cap alone
 *  cannot see it: an `A,B,A,B` alternation spends every remaining round while
 *  each result comes back byte-identical out of the 30s cache. Returns a repeat
 *  count when the tail is a loop, 0 when it is not. */
export const detectStalledLoop = (history: string[]): number => {
    if (history.length < 2) return 0;
    const last = history[history.length - 1];
    if (history.slice(-STALL_REPEAT_LIMIT).filter(h => h === last).length >= STALL_REPEAT_LIMIT) return STALL_REPEAT_LIMIT;
    const t = history.slice(-4);
    if (t.length === 4 && t[0] === t[2] && t[1] === t[3] && t[0] !== t[1]) return 2;
    return 0;
};

/**
 * A refused/failing call is a different stall from a repeated SUCCESS. The
 * generic loop detector needs three identical calls (or an A,B alternation),
 * so a seat that retries the SAME rejected write twice burns two more rounds
 * before the guard sees it. Normalize the tool name + canonical args, then
 * stop on the SECOND consecutive failure of that exact call and hand the seat
 * a structured notice instead of another identical refusal.
 */
export interface ToolCallOutcome {
    name: string;
    args: string;
    ok: boolean;
    refused: boolean;
    /** The loop round that produced the outcome. Two identical failures in one
     *  round are not a retry — the model never saw the first result. */
    round?: number;
    /** A transient DATA_UNAVAILABLE receipt is a retryable lookup miss, not a
     *  structural refusal; it must not trip the permanent stall exit. */
    dataUnavailable?: boolean;
}

export const detectConsecutiveToolFailures = (history: ToolCallOutcome[]): ToolCallOutcome | null => {
    if (history.length < 2) return null;
    const last = history[history.length - 1];
    const prev = history[history.length - 2];
    const failed = (r: ToolCallOutcome): boolean => !r.dataUnavailable && (!r.ok || r.refused);
    if (!failed(last) || !failed(prev)) return null;
    if (last.name !== prev.name || last.args !== prev.args) return null;
    // Legacy callers without round info keep the original semantics; within
    // the loop, two failures in the SAME round must not register as a retry.
    if (last.round !== undefined && prev.round !== undefined && last.round === prev.round) return null;
    return last;
};

/** Attach a harness notice to the newest message the seat is about to read,
 *  preferring the tool result it just got. A NEW message here would land between
 *  an assistant `tool_calls` turn and its replies on some transports and get the
 *  seat 400'd, so this rides the message that already exists — and replaces it
 *  rather than mutating an object the caller may still hold. */
export const appendTurnNotice = (messages: ChatMessage[], text: string): void => {
    const idx = messages.length - 1;
    const last = messages[idx];
    if (!last) return;
    if (last.role === 'tool') {
        messages[idx] = { ...last, content: `${String(last.content ?? '')}\n\n${text}` };
        return;
    }
    if (last.role === 'user' && typeof last.content === 'string') {
        // Marked because a seat reads an unmarked harness line as the trader
        // changing the subject mid-turn.
        messages[idx] = { ...last, content: `${last.content}\n\n${harnessTurn(text)}` };
    }
};

/**
 * Fit an outbound array to THIS model's context window before it goes on the
 * wire, and say out loud what was cut.
 *
 * A tool turn grows its own request: every round adds an assistant call plus a
 * market payload per call, and the Agents surface hands in the whole stored
 * conversation. Nothing used to look at the running total, so the turn died as
 * either a provider 400 or a `finish_reason: length` answer with no answer in
 * it — both of which the trader experiences as "it never replied".
 * `services/providers/contextCompact.ts` holds the policy; this is the channel
 * that reports it, on the same tool-event line the transcript already paints.
 */
export interface CompactedOutbound {
    messages: ChatMessage[];
    maxTokens: number;
    /** The window and what the compacted request costs, so a skill restoration
     *  can be sized against the room that is actually left. */
    windowTokens: number;
    ceilingTokens: number;
    afterTokens: number;
    /** Stage-1 microcompaction savings for THIS round (see contextCompact). */
    microCompactChars: number;
}

export const compactOutbound = (
    config: ProviderConfig,
    messages: ChatMessage[],
    maxTokens: number | undefined,
    report?: (line: string) => void,
): CompactedOutbound => {
    const requested = maxTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    // A rejection-measured hard ceiling outranks any user-entered window on
    // the wire path: a genuine 32k model must compact to 32k even when the
    // stored override says 1M. resolveContextWindow itself keeps override-wins
    // semantics for prompt-budget callers (contract pinned).
    const measured = measuredContextWindow(config.id ?? '', config.selectedModel);
    const result = compactForWire(config, messages, {
        outputReserveTokens: requested,
        ...(measured ? { windowTokens: measured } : {}),
    });
    // Report the cut OR the failure to cut. A window too small for the mandate
    // plus the current turn leaves the compactor nothing to do, and that is the
    // one case where silence reads as "the request is fine" right before the
    // provider refuses it.
    if (report && (result.changed || result.stillOver > 0) && result.notice) report(result.notice);

    // The prompt fitting is only half the request: `max_tokens` is counted
    // against the SAME window, and the old path sent 8192 output tokens no
    // matter how little room the prompt left. A 4k/8k local model was therefore
    // handed a request that could never fit. Size the output to what is left,
    // and refuse a request that cannot hold even a short reply rather than send
    // it and let the provider answer with an opaque 400.
    const available = outputTokenBudget(result.windowTokens, result.afterTokens);
    if (available < 128) {
        const line = `CONTEXT WINDOW TOO SMALL: ${result.windowTokens.toLocaleString()} tokens cannot hold this prompt plus a reply`
            + ` (${result.afterTokens.toLocaleString()} estimated prompt tokens, ${result.ceilingTokens.toLocaleString()}-token ceiling).`
            + ' Raise the provider context window or shorten the conversation.';
        report?.(line);
        throw new Error(line);
    }
    const effective = Math.min(requested, available);
    if (report && effective < requested) {
        report(`OUTPUT BUDGET: ${requested.toLocaleString()} output tokens requested, ${effective.toLocaleString()} fit the ${result.windowTokens.toLocaleString()}-token window.`);
    }
    return {
        messages: result.messages,
        maxTokens: effective,
        windowTokens: result.windowTokens,
        ceilingTokens: result.ceilingTokens,
        afterTokens: result.afterTokens,
        microCompactChars: result.microCompactChars,
    };
};



/**
 * Per-run tool cache — every Floor seat gets the same desk tools, so a debate
 * can call get_price_snapshot / get_derivatives once per seat per turn. Market
 * data this fresh is identical for 30s; serve repeat calls from cache instead
 * of re-hitting the exchange (zero extra network calls, faster tool rounds).
 */
