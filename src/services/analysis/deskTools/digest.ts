import { asString } from './internal';
import { DeskToolResult } from './types';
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


/**
 * Classify a desk-tool result into a persisted model side-effect:
 * proposal tools (forge_tool / amend_memory) and custom_ tools become
 * ToolAction rows the transcript renders as status rows. Data lookups stay
 * out — they're reads, not changes. ok = the proposal was accepted as a
 * pending candidate; the reject text of both proposal tools starts with
 * `<tool> rejected:`.
 */
export const toolActionFromResult = (name: string, ok: boolean, content: string, speaker: string): ToolAction | null => {
    const isProposal = ACTIONABLE_TOOLS.has(name);
    const isCustom = name.startsWith('custom_');
    if (!isProposal && !isCustom) return null;
    const at = new Date().toISOString();
    const verbFor = (tool: string): string => ACTIONABLE_TOOL_META[tool]?.verb ?? 'created';
    if (!ok) {
        return { at, speaker, tool: name, ok: false, verb: verbFor(name), label: 'rejected', review: '' };
    }
    let label: string;
    let review = '';
    let verb = verbFor(name);
    try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        if (name === 'emit_signal') {
            label = `${parsed.coin ?? 'signal'} ${String(parsed.direction ?? '').toLowerCase()} · ${parsed.rr ?? '?'}R`;
            review = 'Journal → Signals (recorded — settles against the tape)';
            verb = 'emitted';
        } else if (name === 'forge_tool') {
            label = String(parsed.id ?? parsed.name ?? 'tool');
            review = 'Skills → Forged tools';
            verb = 'proposed';
        } else if (name === 'amend_memory') {
            label = `notebook/${parsed.file ?? parsed.id ?? 'amendment'}`;
            review = 'Settings → Memory (log · Undo available)';
            verb = 'amended';
        } else if (name === 'skill_write') {
            label = String(parsed.slug ?? 'skill');
            review = parsed.created ? 'Skills (created)' : 'Skills (updated)';
            verb = parsed.created ? 'created' : 'updated';
        } else if (name === 'propose_strategy') {
            // A plan is saved as a draft file, so the trader should be told
            // WHERE it went — otherwise a model can quietly fill the notebook.
            label = String(parsed.strategy ?? 'strategy');
            review = 'Skills → Trade plans (draft — nothing acts on it until you activate it)';
        } else if (name === 'write_memory_note') {
            label = `${String(parsed.where ?? parsed.file ?? 'note')}${parsed.tag === 'observed' ? ' · observed' : ''}`;
            review = parsed.tag === 'observed'
                ? 'Settings → Memory (context only — never a rule)'
                : 'Settings → Memory';
        } else if (name === 'remember' || name === 'memory_add') {
            label = `${parsed.kind ?? 'memory'}/${parsed.slug ?? 'entry'}`;
            review = 'your memory index';
        } else if (name === 'memory') {
            label = `${parsed.target === 'user' ? 'USER.md' : 'MEMORY.md'}`;
            review = `curated memory (${parsed.applied ?? 0} op · undo available)`;
            verb = 'saved';
        } else if (name === 'skill_manage') {
            label = String(parsed.slug ?? 'skill');
            review = `skill ${parsed.action ?? 'manage'} · status ${parsed.status ?? 'probation'} (undo available)`;
            verb = parsed.action === 'create' ? 'created' : parsed.action === 'archive' ? 'archived' : parsed.action === 'unarchive' ? 'restored' : 'updated';
        } else if (name === 'memory_update') {
            label = String(parsed.slug ?? 'entry');
            review = 'your memory index (previous value in the audit trail)';
        } else if (name === 'forget' || name === 'memory_delete') {
            label = String(parsed.slug ?? 'entry');
            review = 'your memory index';
        } else {
            label = String(parsed.name ?? parsed.id ?? name);
        }
    } catch {
        // Non-JSON receipt — keep the generic label.
        label = name;
    }
    return { at, speaker, tool: name, ok: true, verb, label, review };
};

/** Proposals + custom tools, for the loop's per-result classification. */
export const isActionableToolResult = (r: DeskToolResult): boolean =>
    ACTIONABLE_TOOLS.has(r.name) || r.name.startsWith('custom_');

export { TOOL_LABELS, toolLabel };

/** One-line digest of a tool result for the transcript's tool rows — always
 *  self-labeled ("order book · buy wall …") so a row reads without context.
 *  When the call targeted a symbol OTHER than the chart's, the coin is
 *  inserted ("order book · ETHUSDT · buy wall …") so a mixed BTC/ETH turn
 *  stays unambiguous. */
/** Words for the store's machine code. A transcript row must never print an
 *  identifier as its label, and the service's own reason tokens are exactly that. */
export const UNAVAILABLE_WORD: Record<string, string> = {
    source_retired: 'the exchange retired this endpoint',
    fetch_failed: 'the feed did not answer',
};

/**
 * Was this result actually READ?
 *
 * `ok` is the wrong question. A market service that could not reach the exchange
 * returns a SHAPE with `available:false` and `ok:true` — deliberately not a
 * failure, because "the desk is broken" is the belief that makes a seat retry a
 * retired endpoint for the rest of the run — and `web_search` returns a
 * `DATA_UNAVAILABLE:` sentinel inside an `ok:true` result. Both then fell through
 * to the numeric digest and printed what an empty read looks like:
 * `liquidations · 0 recent events · $0k`, `order book · buy wall — · sell wall —`,
 * `web search · ok` (all three reproduced in the browser, the 2026-10-27 audit T-2). The
 * seat re-reads that line every later round and argued from a tape that was never
 * fetched.
 *
 * A real zero must still print a zero, which is why this reads the store's own
 * `available` flag rather than inferring unavailability from emptiness.
 */
export const unavailableDigest = (content: string): string | null => {
    if (isDataUnavailable(content)) return 'not read';
    if (!content.trim().startsWith('{')) return null;
    try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        if (parsed?.available !== false) return null;
        const reason = typeof parsed.unavailableReason === 'string' ? parsed.unavailableReason : '';
        return UNAVAILABLE_WORD[reason] ?? 'not read';
    } catch {
        return null;
    }
};

export const digestToolResult = (name: string, ok: boolean, content: string, foreignSymbol?: string | null): string => {
    const label = toolLabel(name);
    const coin = foreignSymbol ? ` · ${foreignSymbol}` : '';
    if (!ok) return `${label}${coin} · failed`;
    const unavailable = unavailableDigest(content);
    if (unavailable) return `${label}${coin} · unavailable — ${unavailable}`;
    // Tell the operator what the seat was actually shown. A debate that reaches
    // a verdict from 4 of 118 characters of order book is a different result
    // from one that read the whole book, and the transcript used to look
    // identical either way.
    const clipped = findClipIn(content);
    const tail = clipped ? ` · clipped ${clipped.kept}/${clipped.total}` : '';
    return `${label}${coin} · ${rawToolDigest(name, content)}${tail}`;
};

/** Detail-only digest (no label/coin prefix). */
export const rawToolDigest = (name: string, content: string): string => {
    try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        if (name === 'get_order_book') {
            const top = (arr: unknown): { price?: unknown; usdValue?: unknown } | null =>
                Array.isArray(arr) && arr.length > 0
                    ? [...arr].sort((a, b) => (Number((b as { usdValue?: unknown })?.usdValue) || 0) - (Number((a as { usdValue?: unknown })?.usdValue) || 0))[0] as { price?: unknown; usdValue?: unknown }
                    : null;
            const buy = top(parsed.buyWalls);
            const sell = top(parsed.sellWalls);
            const fmt = (w: { price?: unknown; usdValue?: unknown } | null): string =>
                w ? `$${Math.round(Number(w.usdValue) / 1000)}k @ ${Number(w.price).toLocaleString()}` : '—';
            return `buy wall ${fmt(buy)} · sell wall ${fmt(sell)}`;
        }
        if (name === 'get_liquidations') {
            const events = Array.isArray(parsed.recentEvents) ? parsed.recentEvents : [];
            const totalUsd = events.reduce((s, e) => s + (Number((e as { usdValue?: unknown })?.usdValue) || 0), 0);
            return `${events.length} recent events · $${Math.round(totalUsd / 1000)}k`;
        }
        if (name === 'get_derivatives') {
            const funding = parsed.fundingRate ?? parsed.funding;
            // `openInterest` is CONTRACTS; `openInterestValue` is USDT. The
            // digest used to prefer the contract count and label it `$M`,
            // which read as a ~$0M book on a liquid perp.
            const oiUsd = Number(parsed.openInterestValue ?? parsed.openInterestUsd);
            const bits = [
                funding != null && Number.isFinite(Number(funding))
                    ? `funding ${(Number(funding) * 100).toFixed(4)}%`
                    : '',
                Number.isFinite(oiUsd) && oiUsd > 0 ? `OI $${Math.round(oiUsd / 1e6)}M` : '',
            ].filter(Boolean);
            return bits.length > 0 ? bits.join(' · ') : 'ok';
        }
        if (name === 'get_price_snapshot') {
            const price = parsed.lastPrice ?? parsed.price ?? parsed.close;
            return price != null ? `price ${Number(price).toLocaleString()}` : 'ok';
        }
        if (name === 'get_indicators') {
            // Human trading labels, not the payload's own JSON keys: the
            // transcript used to read "checkedAt, data_quality, regime,
            // momentum" — metadata the trader cannot act on. Metadata keys are
            // dropped, snake_case is spoken as words, and the symbol+interval
            // lead so a multi-symbol scan reads at a glance.
            const META_KEYS = new Set(['symbol', 'interval', 'bars', 'error', 'checkedAt', 'data_quality', 'available', 'unavailableReason']);
            const studies = Object.keys(parsed).filter(k => !META_KEYS.has(k)).map(k => k.replace(/_/g, ' '));
            const head = [asString(parsed.symbol), asString(parsed.interval)].filter(Boolean).join(' ');
            if (studies.length === 0) return typeof parsed.error === 'string' ? String(parsed.error) : (head || 'ok');
            const rsi = (parsed.core as { rsi?: { rsi14?: number } } | undefined)?.rsi?.rsi14;
            return `${head ? `${head} · ` : ''}${studies.join(', ')}${typeof rsi === 'number' ? ` · RSI ${Math.round(rsi)}` : ''}`;
        }
        if (name === 'get_setup_history_stats') {
            const sample = typeof parsed.sample === 'number' ? parsed.sample : 0;
            if (sample <= 0) return 'no logged trades';
            // The tool body already returns `winRate` as a 0–100 percent; the
            // digest multiplied it by 100 again (55 → 5500% win).
            const wr = typeof parsed.winRate === 'number' ? `${Math.round(parsed.winRate)}% win` : '';
            return `${parsed.wins}W/${parsed.losses}L${wr ? ` (${wr})` : ''}`;
        }
        if (name === 'get_trade_log') {
            const returned = typeof parsed.returned === 'number' ? parsed.returned : 0;
            if (returned === 0) return 'no journal rows matched';
            const scope = typeof parsed.coin === 'string' ? parsed.coin
                : typeof parsed.outcome === 'string' ? parsed.outcome
                    : 'journal';
            return `${returned} logged ${returned === 1 ? 'trade' : 'trades'} · ${scope}`;
        }
        if (name === 'get_key_levels') {
            if (typeof parsed.error === 'string') return parsed.error;
            const r = Array.isArray(parsed.resistance) ? parsed.resistance.length : 0;
            const s = Array.isArray(parsed.support) ? parsed.support.length : 0;
            const v = parsed.vwap && typeof parsed.vwap === 'object' ? ' · VWAP' : '';
            return `${r} resistance · ${s} support${v}`;
        }
        if (name === 'remember' || name === 'memory_add' || name === 'memory_update' || name === 'memory_delete' || name === 'forget') {
            // The live digest names WHAT was remembered — "remember · ok" gave
            // a model rewriting a fact a line that named nothing.
            const slug = typeof parsed.slug === 'string' ? parsed.slug : '';
            if (name === 'memory_update' && typeof parsed.mode === 'string') return `${slug} · ${parsed.mode}`;
            return slug ? `${slug}${parsed.created === false ? ' · updated in place' : ''}` : 'ok';
        }
        if (name === 'load_tools') {
            const loaded = Array.isArray(parsed.loaded) ? parsed.loaded.length : 0;
            const unknown = Array.isArray(parsed.unknown) ? parsed.unknown.length : 0;
            return unknown > 0
                ? `${loaded} loaded · ${unknown} unknown`
                : `${loaded} tool${loaded === 1 ? '' : 's'} loaded`;
        }
    } catch {
        // Not JSON — fall through to the generic line.
    }
    // recall_chat returns a plain-text digest, not JSON — summarize by length.
    if (name === 'recall_chat') {
        return content.startsWith('No matching') ? 'no past sessions matched' : `${Math.min(content.split('\n').length, 5)} past passages found`;
    }
    // Mail tools: receipts and inbox reads.
    if (name === 'send_message') {
        const to = content.match(/^Delivered to (.+?)\./)?.[1];
        return to ? `→ ${to}` : 'message not delivered';
    }
    if (name === 'read_message') {
        if (content.startsWith('Inbox empty')) return 'inbox empty';
        return `${content.split('From ').length - 1} direct message${content.split('From ').length - 1 === 1 ? '' : 's'} read`;
    }
    return 'ok';
};