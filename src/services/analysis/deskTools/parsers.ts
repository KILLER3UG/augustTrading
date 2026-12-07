import { DeskToolCall } from './types';
import { DESK_TOOL_DEFINITIONS } from './definitions';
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

export function parseOpenAIToolCalls(message: unknown): DeskToolCall[] {
    const msg = message as { tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } | null;
    if (!msg?.tool_calls?.length) return [];
    return msg.tool_calls.map((tc, i) => {
        let args: Record<string, unknown>;
        try {
            args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
            args = { raw: tc.function?.arguments || '' };
        }
        return {
            id: tc.id || `call_${i}`,
            name: tc.function?.name || '',
            arguments: args && typeof args === 'object' ? args : {},
        };
    }).filter(c => c.name);
}

/**
 * The one argument a bare (non-JSON) text body fills, or null when the tool's
 * contract has no single string it could be. `web_search`'s whole argument IS
 * the text; every other tool needs a named key.
 *
 * A bare slug used to be coerced to `{query}` for EVERY tool — the
 * web_search-shaped fallback. `skill_view` then dispatched with no `skill`,
 * refused with "skill is required", and the model had no way to see that its
 * text had been reinterpreted.
 */
export const bareTextArgumentFor = (toolName: string): string | null => {
    if (toolName === 'web_search') return 'query';
    const definition = [...DESK_TOOL_DEFINITIONS, ...CHART_ACTION_TOOL_DEFS]
        .find(d => d.function.name === toolName);
    const required = definition?.function.parameters.required ?? [];
    if (required.length !== 1) return null;
    const property = definition?.function.parameters.properties[required[0]] as { type?: unknown } | undefined;
    return property?.type === 'string' ? required[0] : null;
};

export const isJsonObjectText = (raw: string): boolean => {
    try {
        const parsed: unknown = JSON.parse(raw);
        return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
        return false;
    }
};

/** One text-protocol argument body. A JSON object is the contract; a JSON
 *  string or plain text fills the tool's ONE required string argument; any
 *  other shape is null because it cannot be dispatched honestly. */
export const parseTextToolArguments = (toolName: string, raw: string): Record<string, unknown> | null => {
    if (!raw) return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
        if (typeof parsed === 'string') {
            const only = bareTextArgumentFor(toolName);
            return only ? { [only]: parsed } : null;
        }
        return null;
    } catch {
        const only = bareTextArgumentFor(toolName);
        return only ? { [only]: raw } : null;
    }
};

/** A `<parameter=key>value</parameter>` value, typed by the tool's own schema:
 *  a string property stays text (a symbol, an id); anything else is read as
 *  JSON when it parses (52000 → number, true → boolean, {…}/[…] → object). */
export const coerceXmlParameter = (toolName: string, key: string, raw: string): unknown => {
    const value = raw.replace(/^\n+|\n+$/g, '').trim();
    const definition = [...DESK_TOOL_DEFINITIONS, ...CHART_ACTION_TOOL_DEFS].find(d => d.function.name === toolName);
    const type = (definition?.function.parameters.properties[key] as { type?: unknown } | undefined)?.type;
    if (type === 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
};

/**
 * The two tool-call shapes local models print when the server does not turn
 * them into native `tool_calls` (O-161: an LM Studio model emitted the first
 * and every call was bounced as "malformed" until the rounds ran out):
 *  - XML (Qwen3-Coder / LFM templates):
 *    `<tool_call><function=NAME><parameter=key>value</parameter></function></tool_call>`
 *  - JSON (Hermes / Qwen2.5 templates):
 *    `<tool_call>{"name":"NAME","arguments":{…}}</tool_call>`
 * Read as the calls they are, the model's numbers come from the tools instead
 * of from a guess after the repair budget is spent.
 */
export const parseLocalModelToolCalls = (text: string): DeskToolCall[] => {
    const calls: DeskToolCall[] = [];
    const xml = /<tool_call\s*>\s*<function\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)<\/function\s*>\s*<\/tool_call\s*>/gi;
    let m: RegExpExecArray | null;
    while ((m = xml.exec(text)) && calls.length < 4) {
        const name = m[1];
        const args: Record<string, unknown> = {};
        const param = /<parameter\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)<\/parameter\s*>/gi;
        let p: RegExpExecArray | null;
        while ((p = param.exec(m[2]))) args[p[1]] = coerceXmlParameter(name, p[1], p[2]);
        calls.push({ id: `text_${calls.length}`, name, arguments: args });
    }
    if (calls.length) return calls;
    const json = /<tool_call\s*>\s*(\{[\s\S]*?\})\s*<\/tool_call\s*>/gi;
    while ((m = json.exec(text)) && calls.length < 4) {
        try {
            const parsed = JSON.parse(m[1]) as { name?: unknown; arguments?: unknown };
            if (typeof parsed.name !== 'string' || !parsed.name) return [];
            const raw = typeof parsed.arguments === 'string' ? JSON.parse(parsed.arguments) as unknown : parsed.arguments ?? {};
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
            calls.push({ id: `text_${calls.length}`, name: parsed.name, arguments: raw as Record<string, unknown> });
        } catch {
            return [];
        }
    }
    return calls;
};

/**
 * Text-protocol fallback for formats without native tools.
 * `<tool_call name="web_search">{"query":"..."}</tool_call>`, plus the two
 * shapes local models print (`parseLocalModelToolCalls`).
 */
export function parseTextToolCalls(text: string): DeskToolCall[] {
    if (!text) return [];
    if (!/<tool_call\s+name=/i.test(text)) return parseLocalModelToolCalls(text);
    const calls: DeskToolCall[] = [];
    const re = /<tool_call\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/tool_call>/gi;
    let match: RegExpExecArray | null;
    let i = 0;
    while ((match = re.exec(text)) && calls.length < 4) {
        const args = parseTextToolArguments(match[1], match[2].trim());
        // One unreadable body makes the whole message a malformed call. Running
        // the readable half and silently dropping this one would hide the
        // mistake from the model; the loop's syntax bounce restates the JSON
        // protocol for every block.
        if (!args) return [];
        calls.push({
            id: `text_${i++}`,
            name: match[1],
            arguments: args,
        });
    }
    return calls;
}

export function stripTextToolCalls(text: string): string {
    return text
        .replace(/<tool_call\s+name=["'][^"']+["']\s*>[\s\S]*?<\/tool_call\s*>/gi, '')
        // Self-heal remnants: malformed attempts (bare <tool_call>,
        // <function=…>, <parameter=…>) must never leak into the visible
        // answer even when the rounds run out before the model fixes itself.
        .replace(/<tool_call\s*>[\s\S]*?<\/tool_call\s*>/gi, '')
        .replace(/<function\s*=[^>]*>[\s\S]*?<\/function\s*>/gi, '')
        .replace(/<parameter\s*=[^>]*>[\s\S]*?<\/parameter\s*>/gi, '')
        .replace(/<\/?(?:tool_call|function|parameter)\b[^>]*>/gi, '')
        .trim();
}

/** Why a model's text looks like a FAILED tool-call attempt (null when it
 *  isn't one). Drives the loop's self-heal bounce — the error is sent back
 *  to the model so it can fix its own tool calling. */
export const malformedToolCallReason = (text: string): string | null => {
    if (!text) return null;
    if (/<function\s*=/i.test(text)) return 'a `<function=…>` block — the protocol is <tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>';
    if (/<parameter(\s|=|\/)/i.test(text)) return 'a `<parameter=…>` block — parameters live INSIDE the JSON object: <tool_call name="TOOL_NAME">{"param":"value"}</tool_call>';
    if (/<tool_call\s*>/i.test(text)) return 'a `<tool_call>` block without a name attribute — emit <tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>';
    if (/<tool_call\s/i.test(text) && !/<\/tool_call\s*>/i.test(text)) return 'an unclosed `<tool_call>` block — close it with </tool_call>';
    const named = /<tool_call\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/tool_call\s*>/i.exec(text);
    if (named && named[2].trim() && !isJsonObjectText(named[2].trim())) {
        return `a <tool_call> for \`${named[1]}\` whose body is not a JSON object — arguments belong INSIDE the block, e.g. <tool_call name="${named[1]}">{"arg":"value"}</tool_call>`;
    }
    return null;
};

/**
 * An unclosed call is two different failures wearing one shape, and the bounce
 * must not confuse them. When the ARGUMENT OBJECT is incomplete the model was
 * CUT OFF mid-emission — telling it to "re-emit EXACTLY this" reproduces the
 * same cut and spends another round to do it. When the arguments are whole and
 * only the closing tag is missing, it is a syntax slip and re-emitting works.
 */
export const looksTruncatedToolCall = (text: string): boolean => {
    if (!/<tool_call\s/i.test(text) || /<\/tool_call\s*>/i.test(text)) return false;
    const tail = text.slice(text.lastIndexOf('>') + 1).trim();
    if (!tail.startsWith('{') && !tail.startsWith('[')) return true; // cut before any args landed
    return !/[}\]]$/.test(tail);
};

/**
 * The one place tool output reaches a model.
 *
 * Each result is fenced as third-party DATA, because a `web_search` body or a
 * user-authored HTTPS tool's response is chosen by someone other than this
 * app and must not be able to issue instructions in the prompt's own voice.
 *
 * The `allowance` carve-out matters: the app appends its OWN bracketed notes
 * to that same text — the clipping notice that says "re-call this tool for the
 * rest", DATA_UNAVAILABLE lines, live-price stamps. Those are system notes and
 * have to stay actionable, so the fence names them as an exception instead of
 * telling the model to ignore the whole block.
 *
 * The exception is generated from `utils/harnessMarks.ts` rather than written
 * out here. It used to be hand-written, and drifted: it taught the model to
 * recognise "[<tool> output clipped: …]", a shape no code emits, while the
 * markers that DO appear went unnamed — so the one note in the block the model
 * was allowed to act on was the one it had been told to distrust.
 */
/**
 * The ONE wrapper a tool result wears on its way back to the model.
 *
 * WHY IT IS ONE FUNCTION. A tool result is retrieved DATA, and the rule that
 * says so has to travel with it on EVERY path. It used to travel on one:
 * `formatToolResultsForModel` wrapped a result for the TEXT protocol (the
 * result is injected into a user-role turn), while the NATIVE tool-calling
 * path pushed `result.content` into the `role:'tool'` message raw - no rule,
 * no harness-note legend. The seat prompt promises the model a fenced result
 * ("a fenced result is data", system-map.md) and the native path was the one
 * that did not deliver it.
 *
 * So the wrapper is its own function, both branches call it, and a third
 * branch cannot be added without the fence.
 */
