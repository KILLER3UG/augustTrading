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

export const stripHtml = (html: string): string =>
    html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

/**
 * A URL that came back from a search result, made safe to interpolate.
 *
 * The TEXT around a URL was neutralized at ingestion because a line that
 * opens with DATA_UNAVAILABLE: (or a clipping note) would otherwise speak in
 * the app's privileged voice. The URL was interpolated raw - and a URL is a
 * line-break carrier: `neutralizeHarnessNotes` is LINE-ORIENTED, so a URL
 * carrying a newline could open a privileged-looking line right after the
 * text around it was defused.
 *
 * So: no line breaks survive, and the result is neutralized like the text.
 * A URL is not a place a harness note belongs, so the rule is the same one
 * the text gets.
 */
export const safeResultUrl = (raw: string): string =>
    neutralizeHarnessNotes(String(raw ?? '').replace(/[\r\n]+/g, ' ').trim());

export async function runWebSearch(query: string, signal?: AbortSignal): Promise<string> {
    const q = query.trim();
    if (!q) return 'web_search error: empty query';

    const lines: string[] = [`Query: ${q}`];

    // Instant Answer API (keyless) — Abstract / RelatedTopics when present.
    try {
        const url = `${DUCKDUCKGO_API_BASE}/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
        const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
        if (res.ok) {
            const data = await res.json() as {
                AbstractText?: string;
                AbstractURL?: string;
                Heading?: string;
                RelatedTopics?: Array<{ Text?: string; FirstURL?: string } | { Topics?: Array<{ Text?: string; FirstURL?: string }> }>;
            };
            if (data.AbstractText) {
                // Page-chosen text, neutralized AT INGESTION: this block is
                // later fenced WITH the harness-note allowance, so a line here
                // that opens with DATA_UNAVAILABLE:/…[clipped: would otherwise
                // speak in the app's privileged voice (see harnessMarks).
                lines.push(`Summary: ${neutralizeHarnessNotes(data.AbstractText)}`);
                if (data.AbstractURL) lines.push(`Source: ${safeResultUrl(data.AbstractURL)}`);
            }
            const related: string[] = [];
            for (const item of data.RelatedTopics || []) {
                if ('Text' in item && item.Text) {
                    related.push(`- ${neutralizeHarnessNotes(item.Text)}${item.FirstURL ? ` (${safeResultUrl(item.FirstURL)})` : ''}`);
                } else if ('Topics' in item && Array.isArray(item.Topics)) {
                    for (const sub of item.Topics.slice(0, 3)) {
                        if (sub.Text) related.push(`- ${neutralizeHarnessNotes(sub.Text)}${sub.FirstURL ? ` (${safeResultUrl(sub.FirstURL)})` : ''}`);
                    }
                }
                if (related.length >= 6) break;
            }
            if (related.length) {
                lines.push('Related:');
                lines.push(...related.slice(0, 6));
            }
        } else {
            lines.push(dataUnavailable('web_search:instant-answer', `HTTP ${res.status}`));
        }
    } catch (e) {
        lines.push(dataUnavailable('web_search:instant-answer', e instanceof Error ? e.message : String(e)));
    }

    // HTML lite scrape for headline-style results when Instant Answer is thin.
    if (lines.length < 3) {
        try {
            const htmlUrl = `${DUCKDUCKGO_HTML_BASE}/html/?q=${encodeURIComponent(q)}`;
            const res = await fetch(htmlUrl, {
                signal,
                headers: { Accept: 'text/html', 'User-Agent': 'AugustDesk/1.0' },
            });
            if (res.ok) {
                const html = await res.text();
                const results: string[] = [];
                const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
                let match: RegExpExecArray | null;
                while ((match = re.exec(html)) && results.length < 5) {
                    const href = match[1];
                    const title = stripHtml(match[2]);
                    if (title) results.push(`- ${neutralizeHarnessNotes(title)}${href ? ` | ${safeResultUrl(href)}` : ''}`);
                }
                if (results.length) {
                    lines.push('Headlines:');
                    lines.push(...results);
                }
            } else {
                lines.push(dataUnavailable('web_search:headlines', `HTTP ${res.status}`));
            }
        } catch (e) {
            lines.push(dataUnavailable('web_search:headlines', e instanceof Error ? e.message : String(e)));
        }
    }

    // Nothing but the query line survived (or every non-query line is itself
    // a failure sentinel) — collapse to ONE machine-readable sentinel rather
    // than a prose sentence a model can read as "there was no news".
    const substantive = lines.slice(1).filter(l => !isDataUnavailable(l));
    if (substantive.length === 0) {
        return dataUnavailable('web_search', `no reachable results for "${q}"`);
    }
    return lines.join('\n');
}

export async function runDerivatives(symbol: string, signal?: AbortSignal): Promise<string> {
    void signal;
    // Futures ticker — this result sits next to funding/OI, so the headline
    // price must be perp-side or the model reads the spot basis as a move.
    const [market, funding, derivatives] = await Promise.all([
        fetchFuturesTicker24h(symbol),
        fetchFundingRate(symbol),
        fetchDerivativesData(symbol),
    ]);
    return JSON.stringify({
        symbol,
        price: market.currentPrice,
        change24hPct: market.priceChangePercent24h,
        // null = the rate could not be fetched — the model must read that as
        // unknown, not as a settled 0% (a 0 is a legitimate funding rate).
        fundingRate: funding,
        openInterest: derivatives.openInterest,
        openInterestValue: derivatives.openInterestValue,
        longShortRatio: derivatives.longShortRatio,
        topTraderRatio: derivatives.topTraderRatio,
        takerBuySell: derivatives.takerBuySell,
        overallSentiment: derivatives.overallSentiment,
        sentimentScore: derivatives.sentimentScore,
        available: derivatives.available,
        ...(derivatives.unavailableReason ? { unavailableReason: derivatives.unavailableReason } : {}),
        checkedAt: new Date().toISOString(),
    }, null, 2);
}

export async function runOrderBook(symbol: string, notionalUsd?: number, side: 'buy' | 'sell' = 'buy'): Promise<string> {
    const book = await fetchOrderBookDepth(symbol);
    // Emit a compact, bounded JSON object that stays cleanly inside the 2,400-char
    // budget without mid-JSON truncation: leading `checkedAt`, summary metrics,
    // top 5 walls by USD value, top 8 best bids/asks, and total depth counts.
    const topWalls = (arr: typeof book.buyWalls, n = 5) =>
        [...(arr ?? [])]
            .sort((a, b) => (b.usdValue || 0) - (a.usdValue || 0))
            .slice(0, n);
    const totalBidLevels = Array.isArray(book.bids) ? book.bids.length : 0;
    const totalAskLevels = Array.isArray(book.asks) ? book.asks.length : 0;
    // L2 impact: walk the ladder for the requested notional — what a
    // market/stop order of $N actually costs on THIS book. The point-in-time
    // cache TTL is 5s, so a served snapshot is ≤5s old by construction; a read
    // older than that (or too thin) refuses rather than quoting a fantasy fill.
    const bookAgeMs = book.fetchedAt ? Date.now() - book.fetchedAt : null;
    const bookFresh = bookAgeMs !== null && bookAgeMs <= 5000 && (book.bids?.length ?? 0) > 0;
    const impact = notionalUsd !== undefined
        ? bookFresh
            ? estimateBookSlippage(book.bids, book.asks, side, notionalUsd)
            : {
                side, notionalUsd, available: false,
                reason: `book snapshot is ${bookAgeMs === null ? 'missing a fetch timestamp' : `${bookAgeMs}ms old`} (> 5s point-in-time TTL) or empty — refusing to price a fill against a stale book`,
                referencePrice: null, referenceSource: 'unavailable' as const,
                vwapFillPrice: null, slippageVsMidBps: null, impactVsTopBps: null, worstFillPrice: null,
                levelsConsumed: 0, baseQuantity: 0, notionalFilledUsd: 0, remainingUsd: notionalUsd,
            }
        : undefined;
    return JSON.stringify({
        checkedAt: new Date().toISOString(),
        symbol,
        bestBid: book.bestBid,
        bestAsk: book.bestAsk,
        spread: book.spread,
        spreadPercent: book.spreadPercent,
        bidDepth: book.bidDepth,
        askDepth: book.askDepth,
        depthImbalance: book.depthImbalance,
        dominantSide: book.dominantSide,
        micro: book.micro,
        buyWalls: topWalls(book.buyWalls, 5),
        sellWalls: topWalls(book.sellWalls, 5),
        bids: (book.bids ?? []).slice(0, 8),
        asks: (book.asks ?? []).slice(0, 8),
        totalBidLevels,
        totalAskLevels,
        ...(impact !== undefined ? { impact } : {}),
    }, null, 2);
}

export async function runLiquidations(symbol: string): Promise<string> {
    const liq = await fetchRecentLiquidations(symbol);
    return JSON.stringify({ checkedAt: new Date().toISOString(), ...liq }, null, 2);
}

export async function runBtcContext(symbol: string): Promise<string> {
    const risk = await calculateCorrelationRisk(symbol);
    // Wave C: the options leg — Deribit DVOL vs the tape's realized vol
    // (the volatility risk premium), BTC and ETH only, refused cleanly
    // everywhere else and never blocking the correlation read.
    const optionsContext = await fetchDeribitOptionsContext(symbol);
    return JSON.stringify({ checkedAt: new Date().toISOString(), ...risk, optionsContext }, null, 2);
}

export function runSession(): string {
    return JSON.stringify(getSessionContext(), null, 2);
}

export const PRICE_SNAPSHOT_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'] as const;
export type PriceSnapshotInterval = (typeof PRICE_SNAPSHOT_INTERVALS)[number];

export const normalizePriceSnapshotInterval = (raw: string): PriceSnapshotInterval | null => {
    const trimmed = raw.trim();
    const mapped = trimmed === '1D' ? '1d' : trimmed;
    return (PRICE_SNAPSHOT_INTERVALS as readonly string[]).includes(mapped)
        ? (mapped as PriceSnapshotInterval)
        : null;
};

export async function runPriceSnapshot(symbol: string, interval: string): Promise<string> {
    const tf = normalizePriceSnapshotInterval(interval);
    if (!tf) {
        return JSON.stringify({
            error: `unsupported interval "${interval}"`,
            supportedIntervals: [...PRICE_SNAPSHOT_INTERVALS],
            checkedAt: new Date().toISOString(),
        }, null, 2);
    }
    // Perp-side price + candles: a "price snapshot" the model compares against
    // the chart's live mark must come from the same market as the mark.
    const [market, klines] = await Promise.all([
        fetchFuturesTicker24h(symbol),
        fetchFuturesOHLCV(symbol, tf, 24),
    ]);
    if (!Array.isArray(klines) || klines.length === 0) {
        return JSON.stringify({
            symbol,
            interval: tf,
            price: market.currentPrice,
            change24hPct: market.priceChangePercent24h,
            window: null,
            data_quality: { available: false, reason: 'no candles returned' },
            checkedAt: new Date().toISOString(),
        }, null, 2);
    }
    const last = klines[klines.length - 1];
    const first = klines[0];
    let high = -Infinity;
    let low = Infinity;
    for (const k of klines) {
        if (Number.isFinite(k.high) && k.high > high) high = k.high;
        if (Number.isFinite(k.low) && k.low < low) low = k.low;
    }
    return JSON.stringify({
        symbol,
        interval: tf,
        price: market.currentPrice,
        change24hPct: market.priceChangePercent24h,
        window: {
            bars: klines.length,
            open: first?.open,
            close: last?.close,
            high: Number.isFinite(high) ? high : null,
            low: Number.isFinite(low) ? low : null,
            lastVolume: last?.volume,
        },
        checkedAt: new Date().toISOString(),
    }, null, 2);
}

/**
 * The indicator studies the model can request by name. Each maps to a function
 * that already exists in TechnicalAnalysisService — this is a menu over built
 * capability, not new maths. `core` is the classic set; the rest are the
 * structural/flow studies the hybrid snapshot does not carry.
 */
export const INDICATOR_GROUPS = {
    core: 'RSI, MACD, EMA/SMA stack, Bollinger Bands, Stochastic, ATR, trend strength',
    momentum: 'Rate of change, momentum score/acceleration, RSI + MACD divergence',
    regime: 'ADX/+DI/-DI, market regime, trend-following vs mean-reversion bias',
    volume: 'OBV trend + divergence, cumulative volume delta, relative volume, volume profile',
    vwap: 'Session/window VWAP, standard-deviation bands, price position vs VWAP',
    ichimoku: 'Ichimoku Kinko Hyo: tenkan/kijun, cloud top-bottom, price vs cloud, TK cross',
    structure: 'Nearest support/resistance + daily pivots + Fibonacci + psychological levels',
    // The studies from the taLibrary catalogue that the bundled library does
    // not already cover — grouped the way that catalogue is.
    taAverages: 'HMA, ZLEMA, VIDYA, ALMA, LSMA, DEMA, TEMA, KAMA, VWMA — lag-free and adaptive averages',
    taBands: 'Donchian channel, SuperTrend, Chande Kroll Stop, Williams Alligator',
    taOscillators: 'PPO, CMO, Connors RSI, Fisher, TSI, SMI, Schaff, Coppock, DPO, Ultimate, RVI, Elder Ray, TTM Squeeze',
    taTrend: 'Aroon and Vortex — directional strength and directional movement; plus bar state (Expansion / High swept / Low swept / Inside / Outside) of the last bar against the one before it',
    taVolatility: 'Historical volatility, Chaikin volatility, Mass Index, Ulcer Index, Choppiness Index',
    taVolumeFlow: 'Chaikin Oscillator, Ease of Movement, Klinger, PVI/NVI, PVT, Volume/Pct Oscillator, VFI',
    taOverlays: 'Pivot points, ZigZag swing point, Williams Fractal — levels and structure you can act on',
} as const;

export type IndicatorGroup = keyof typeof INDICATOR_GROUPS;

/** The taLibrary catalogue groups, mapped onto the tool's `ta*` ids. */
export const TA_GROUP_TO_KEYS: Record<string, keyof typeof import('../.././taLibrary').TA_STUDIES> = {
    taAverages: 'averages',
    taBands: 'bands',
    taOscillators: 'oscillators',
    taTrend: 'trend',
    taVolatility: 'volatility',
    taVolumeFlow: 'volumeflow',
    taOverlays: 'overlays',
};


/**
 * get_key_levels — the levels, computed, with the publishable card block.
 *
 * The key-levels card was a PROTOCOL with no feeder: the system prompt told the
 * model it may end an answer with a `key-levels` fence, but the only way to get
 * the numbers was to hope the hybrid packet carried them or call
 * `get_indicators(structure)` and re-type the result. Naming a level the packet
 * did not print meant inventing one, so the card either never appeared or
 * carried prices nobody computed. This tool closes that: the app computes the
 * same support/resistance, pivots, Fibonacci, psychological levels and VWAP the
 * rest of the desk already uses, and returns the fence READY TO PUBLISH — the
 * model copies it instead of transcribing six-digit prices from memory.
 */
export async function runKeyLevels(symbol: string, interval: string): Promise<string> {
    const tf = (['5m', '15m', '1h', '4h', '1d'].includes(interval) ? interval : '1h') as '5m' | '15m' | '1h' | '4h' | '1d';
    // 250 bars: pivots need the last completed UTC day, Fibonacci a real swing,
    // and the touch count scans the last 60 — one window covers all three.
    const klines = await fetchFuturesOHLCV(symbol, tf, 250);
    if (!klines || klines.length < 30) {
        return JSON.stringify({
            symbol,
            interval: tf,
            error: `not enough candles (${klines?.length ?? 0}) to compute key levels — the feed returned too little history; retry once, or grade without the levels rather than inferring them`,
        });
    }
    const T = await import('../.././TechnicalAnalysisService');
    const enhanced = T.calculateEnhancedKeyLevels(klines, tf);
    const vwap = T.calculateVWAP(klines);
    const mark = klines[klines.length - 1].close;
    const rp = (n: number): number => Number(n.toFixed(Math.abs(n) >= 100 ? 2 : 6));
    const distancePct = (price: number): number => Number((((price - mark) / mark) * 100).toFixed(2));

    type PublishRow = {
        label: string;
        price: number;
        side: 'support' | 'resistance' | 'vwap';
        sources: string[];
        strength: number;
        touches: number;
    };
    const rows: PublishRow[] = [];
    const add = (price: number, side: PublishRow['side'], source: string, strength: number, touches: number): void => {
        if (!Number.isFinite(price) || price <= 0) return;
        // One price can arrive from three detectors (a pivot that is also a
        // fib and a round number). Publishing it three times would pad the
        // card and make the level look stronger than the evidence; merge them
        // and keep the strongest read, naming every source in the context.
        const near = rows.find(r => Math.abs(r.price - price) / price < 0.0005);
        if (near) {
            if (!near.sources.includes(source)) near.sources.push(source);
            near.strength = Math.max(near.strength, strength);
            near.touches = Math.max(near.touches, touches);
            return;
        }
        rows.push({ label: '', price: rp(price), side, sources: [source], strength: Math.round(strength), touches });
    };
    if (Number.isFinite(vwap.vwap) && vwap.vwap > 0) add(vwap.vwap, 'vwap', 'vwap', 70, 0);
    for (const l of enhanced.support) add(l.price, 'support', l.source, l.strength, l.touchCount);
    for (const l of enhanced.resistance) add(l.price, 'resistance', l.source, l.strength, l.touchCount);

    // Number by PROXIMITY, like a trader reads a ladder: R1/S1 is the first
    // shelf on each side of the mark, not the loudest one.
    const resistance = rows.filter(r => r.side === 'resistance').sort((a, b) => a.price - b.price).slice(0, 4);
    const support = rows.filter(r => r.side === 'support').sort((a, b) => b.price - a.price).slice(0, 4);
    const vwapRow = rows.find(r => r.side === 'vwap');
    resistance.forEach((r, i) => { r.label = `R${i + 1}`; });
    support.forEach((r, i) => { r.label = `S${i + 1}`; });
    if (vwapRow) vwapRow.label = 'VWAP';
    const publishRows = [...resistance, ...(vwapRow ? [vwapRow] : []), ...support];
    const contextFor = (r: PublishRow): string => {
        const touches = r.touches > 1 ? `, ${r.touches} touches` : '';
        return `${r.sources.join(' + ')}, ${r.strength}%${touches}`.slice(0, 140);
    };
    const block = publishRows.length > 0
        ? ['```key-levels', ...publishRows.map(r => `${r.label} | ${r.price} | ${contextFor(r)}`), '```'].join('\n')
        : '';
    const out = {
        symbol,
        interval: tf,
        checkedAt: new Date().toISOString(),
        data_quality: { available: true, bars_used: klines.length, venue: 'binance-usdtm-futures' },
        bars: klines.length,
        mark: rp(mark),
        // The day/week/month + session + round-number frame, each level with
        // its ATR distance and touch count — the levels a discretionary
        // trader quotes first, computed instead of recalled. These rows are
        // QUOTABLE but deliberately NOT in the publish fence (the card takes
        // the R/S/VWAP ladder only).
        session_levels: await (await importMarketTools()).buildSessionLevels(symbol).catch(() => null),
        resistance: resistance.map(r => ({
            price: r.price, sources: r.sources, strength: r.strength, touches: r.touches,
            distancePct: distancePct(r.price),
        })),
        support: support.map(r => ({
            price: r.price, sources: r.sources, strength: r.strength, touches: r.touches,
            distancePct: distancePct(r.price),
        })),
        vwap: Number.isFinite(vwap.vwap) && vwap.vwap > 0
            ? { price: rp(vwap.vwap), anchor: vwap.anchor, position: vwap.pricePosition }
            : null,
        pivots: enhanced.pivotPoints.daily,
        fib: enhanced.fibLevels.levels
            .filter(f => f.ratio === '0.5' || f.ratio === '0.618')
            .map(f => ({ ratio: f.ratio, price: rp(f.price) })),
        psychological: enhanced.psychologicalLevels.slice(0, 3).map(rp),
        // The exact fence the model is meant to publish. Kept as one string so
        // a first-line, last-line copy is the whole operation.
        keyLevelsBlock: block,
        publish: block
            ? 'End your answer with keyLevelsBlock copied VERBATIM (including the fences and in this order) so the app renders the Key Levels card. Do not restate the prices in the fence from memory.'
            : 'No levels could be computed, so publish no key-levels block — say the level scan was empty.',
    };
    return JSON.stringify(out);
}

/**
 * get_indicators — on-demand technical studies for any symbol/timeframe.
 *
 * Until now indicators only reached the model baked into the hybrid snapshot,
 * so it could read what was already computed but could never ASK for a study
 * (e.g. "what does Ichimoku say here?", "is OBV diverging?"). Every function
 * below already existed and is unit-tested; this only makes them callable.
 */
export async function runIndicators(symbol: string, interval: string, groups: string[]): Promise<string> {
    const tf = (['5m', '15m', '1h', '4h', '1d'].includes(interval) ? interval : '1h') as '5m' | '15m' | '1h' | '4h' | '1d';
    const all = groups.filter((g): g is IndicatorGroup => Object.hasOwn(INDICATOR_GROUPS, g));
    if (all.length === 0) {
        return JSON.stringify({
            error: 'unknown or missing "studies"',
            available: Object.entries(INDICATOR_GROUPS).map(([id, covers]) => ({ id, covers })),
        });
    }
    // Bound the REQUEST, not the response — but on the REAL reason: the whole
    // result must stay inside one tool-result budget, and the model has to
    // parse the whole thing to reason about it. Measured, the ta* groups run
    // ~200-700 chars each and the heaviest pair exceeds the cap, so asking for
    // more than a few in one call means the clipper sheds whole studies and the
    // model pays for a call to read an answer missing what it asked for.
    // Naming what was not run is better than that.
    const MAX_STUDIES_PER_CALL = 3;
    const asked = all.slice(0, MAX_STUDIES_PER_CALL);
    const notRun = all.slice(MAX_STUDIES_PER_CALL);
    // Structural studies need history; 250 bars covers Ichimoku's 52 plus the
    // volume-profile and pivot lookbacks in one round trip.
    if (await verifySymbolAgainstUniverse(symbol) === 'unknown-symbol') {
        return JSON.stringify({ symbol, interval: tf, error: `unknown symbol "${symbol}" — not a TRADING USDT perpetual in the live universe; call run_screener or find_best_setups for real symbols` });
    }
    const klines = await fetchFuturesOHLCV(symbol, tf, 250);
    if (!klines || klines.length < 30) {
        return JSON.stringify({ symbol, interval: tf, error: `not enough candles (${klines?.length ?? 0}) to compute these studies` });
    }
    const T = await import('../.././TechnicalAnalysisService');
    const out: Record<string, unknown> = {
        symbol,
        interval: tf,
        checkedAt: new Date().toISOString(),
        data_quality: { available: true, bars_used: klines.length, venue: 'binance-usdtm-futures' },
        bars: klines.length,
    };
    if (notRun.length > 0) {
        out.notRun = { studies: notRun, reason: `at most ${MAX_STUDIES_PER_CALL} studies per call — call again for the rest` };
    }

    for (const group of asked) {
        switch (group) {
            case 'core':
                out.core = T.calculateIndicators(klines);
                break;
            case 'momentum':
                out.momentum = T.calculateMomentum(klines);
                break;
            case 'regime':
                out.regime = T.calculateRegime(klines);
                break;
            case 'volume':
                out.volume = T.calculateAdvancedVolume(klines);
                break;
            case 'vwap':
                out.vwap = T.calculateVWAP(klines);
                break;
            case 'ichimoku':
                out.ichimoku = T.calculateIchimoku(klines);
                break;
            case 'structure': {
                // calculateConfluenceScore is deliberately absent: it compares
                // the SAME indicator across MULTIPLE timeframes (it takes a
                // {timeframe: TechnicalIndicators} map), which is what the
                // hybrid packet's confluence figure already is. A single-TF
                // tool cannot call it honestly, so it does not pretend to.
                //
                // The enhanced key levels ALREADY carry pivots, fib levels and
                // psychological levels (see KeyLevelsEnhanced), so adding them
                // again as siblings was both duplication and what pushed this
                // study past the result budget. It returns the nearest few per
                // side, which is the whole decision surface.
                const enhanced = T.calculateEnhancedKeyLevels(klines, tf);
                const lastClose = klines[klines.length - 1].close;
                // One line per level: "price (source, strength, N touches)".
                // The raw objects carry a type/timeframe/touchCount per level
                // that put this study past the result budget on its own; a seat
                // reads levels as PRICES, so that is what it gets.
                const level = (l: { price: number; source: string; strength: number; touchCount: number }): string =>
                    `${l.price} (${l.source}, ${Math.round(l.strength)}%${l.touchCount > 1 ? `, ${l.touchCount} touches` : ''})`;
                const byProximity = (arr: typeof enhanced.support) =>
                    [...arr].sort((a, b) => Math.abs(a.price - lastClose) - Math.abs(b.price - lastClose));
                out.structure = {
                    support: byProximity(enhanced.support).slice(0, 4).map(level),
                    resistance: byProximity(enhanced.resistance).slice(0, 4).map(level),
                    pivots: enhanced.pivotPoints,
                    // The 0.5 and 0.618 extensions are the ones a setup is
                    // actually reasoned against; the full six are one
                    // desk-tool read away if the seat needs them.
                    fib: enhanced.fibLevels.levels
                        .filter(f => f.ratio === '0.5' || f.ratio === '0.618')
                        .map(f => `${f.ratio}: ${f.price}`),
                    psychological: enhanced.psychologicalLevels.slice(0, 3),
                };
                break;
            }
            default: {
                // The taLibrary catalogue groups (taAverages, taBands, ...).
                const taKey = TA_GROUP_TO_KEYS[group];
                if (!taKey) break;
                const { TA_STUDIES } = await import('../.././taLibrary');
                const result = TA_STUDIES[taKey].run(klines);
                // Historical volatility is ANNUALISED, so the same factor applied to 5m bars
                // and to daily bars is not a small error — it is a meaningless
                // number. The STUDY reports the factor it actually used; read it
                // rather than recomputing one here, or the note describes a
                // different number than the one printed beside it.
                if (taKey === 'volatility' && result && typeof result === 'object') {
                    const v = result as Record<string, unknown>;
                    const hv = v.historicalVolatility;
                    const factor = v.historicalVolatilityAnnualization;
                    if (typeof hv === 'number' && typeof factor === 'number' && factor > 0) {
                        v.historicalVolatilityNote =
                            `annualised from this window (x${factor}); a single-period stdev is ${(hv / Math.sqrt(factor)).toFixed(2)}`;
                    }
                }
                out[group] = result;
                break;
            }
        }
    }
    return JSON.stringify(out, null, 2);
}

/** Timeframes the compendium covers, low → high. */
export const ALL_TIMEFRAMES = ['5m', '15m', '1h', '4h', '1d'] as const;

/** `spreadPercent` is already a percent. A 0.00013% BTC spread must not print
 *  as "0.000%": that reads as a locked book to the trader and to the model. */
export const formatSpreadPct = (pct: number): string =>
    !Number.isFinite(pct) ? '—' : pct > 0 && pct < 0.001 ? '<0.001%' : `${pct.toFixed(3)}%`;

/**
 * get_all_timeframes — parallelized market compendium across 5m→1d plus global
 * microstructure (order book, funding, OI, liquidations), returning compact
 * per-TF digests with standardized `checkedAt` & `data_quality` metadata.
 */
export async function runAllTimeframes(
    symbol: string,
    liveMark?: number | null,
    options?: {
        includeCandles?: boolean;
        /** Optional injected fetcher for deterministic unit testing. */
        fetchTf?: (sym: string, tf: (typeof ALL_TIMEFRAMES)[number], limit: number) => Promise<{ candles: Kline[]; source?: string }>;
        /** Skip microstructure REST calls in deterministic unit tests. */
        skipMicrostructure?: boolean;
    },
): Promise<string> {
    const { fetchKlinesTagged, spotMirrorSourceNote } = await import('../.././KlineService');
    const { calculateIndicators } = await import('../.././TechnicalAnalysisService');
    const { detectCandleFormations, describeMarketStructure } = await import('../../../trade/candleFormations');

    const nowMs = Date.now();
    const checkedAt = new Date(nowMs).toISOString();
    const includeCandles = options?.includeCandles === true;
    const tfFetcher = options?.fetchTf
        ?? ((sym: string, tf: (typeof ALL_TIMEFRAMES)[number], limit: number) => fetchKlinesTagged(sym, tf, limit));

    // Fetch microstructure + ALL 5 timeframes concurrently in one parallel fan-out.
    const [book, mi, deriv, liq, ...tfResults] = await Promise.all([
        options?.skipMicrostructure ? Promise.resolve(null) : fetchOrderBookDepth(symbol).catch(() => null),
        options?.skipMicrostructure ? Promise.resolve(null) : fetchMarkIndex(symbol).catch(() => null),
        options?.skipMicrostructure ? Promise.resolve(null) : fetchDerivativesData(symbol).catch(() => null),
        options?.skipMicrostructure ? Promise.resolve(null) : fetchRecentLiquidations(symbol).catch(() => null),
        ...ALL_TIMEFRAMES.map(async tf => {
            try {
                const tagged = await tfFetcher(symbol, tf, 60);
                return { tf, ok: true as const, candles: tagged.candles, source: tagged.source };
            } catch {
                return { tf, ok: false as const, candles: [] as Kline[], source: undefined };
            }
        }),
    ]);

    const restMark = mi && mi.available && Number.isFinite(mi.markPrice) && mi.markPrice > 0
        ? mi.markPrice : null;
    const canvasMark = typeof liveMark === 'number' && Number.isFinite(liveMark) && liveMark > 0
        ? liveMark : null;
    const markNow = canvasMark ?? restMark;

    const tfBlocks: string[] = [];
    const availableTfs: string[] = [];
    const degradedTfs: string[] = [];
    const failedTfs: string[] = [];

    for (const res of tfResults) {
        const { tf } = res;
        if (!res.ok) {
            failedTfs.push(tf);
            tfBlocks.push(`## ${tf}\n(source FAILED — treat this timeframe as UNKNOWN, not empty)`);
            continue;
        }
        const klines = res.candles;
        if (res.source === 'spot-mirror') degradedTfs.push(tf);
        if (klines.length === 0) {
            failedTfs.push(tf);
            tfBlocks.push(`## ${tf}\n(no candles returned — source failed, treat as UNKNOWN)`);
            continue;
        }
        availableTfs.push(tf);
        const candles = klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume }));
        const ind = calculateIndicators(klines);
        const last = candles[candles.length - 1];
        const first = candles[0];
        const spanPct = first.open ? ((last.close - first.open) / first.open * 100).toFixed(2) : '0';
        const formations = detectCandleFormations(candles);
        const dp = last.close >= 1000 ? 0 : 2;
        const atrLine = Number.isFinite(ind.atr) && ind.atr > 0 ? ` · ATR14 ${Number(ind.atr.toFixed(dp + 1))}` : '';
        const lines = [
            `## ${tf} — ${describeMarketStructure(candles)}`,
            `close ${last.close} (${spanPct}% over ${candles.length} bars) · EMA20 ${Number(ind.ema.ema20.toFixed(dp))} / EMA50 ${Number(ind.ema.ema50.toFixed(dp))} · RSI14 ${ind.rsi.rsi14.toFixed(1)} (${ind.rsiTrend}) · MACD ${ind.macd.trend}${atrLine}`,
            formations.length > 0 ? `formations: ${formations.join('; ')}` : 'formations: none named in the last 12 bars',
        ];
        if (includeCandles) {
            lines.push('candles (last 8, oldest→newest):', ...candles.slice(-8).map(compactKlineRow));
        }
        tfBlocks.push(lines.join('\n'));
    }

    const head: string[] = [
        `ALL-TIMEFRAME COMPENDIUM — ${symbol} · fetched ${phtStamp(nowMs)} PHT (UTC+8) · checkedAt ${checkedAt}`,
        `data_quality: available=${availableTfs.length}/${ALL_TIMEFRAMES.length} [${availableTfs.join(',') || 'none'}]${degradedTfs.length ? ` · spot_mirror=[${degradedTfs.join(',')}]` : ''}${failedTfs.length ? ` · failed=[${failedTfs.join(',')}]` : ''} · mode=${includeCandles ? 'full_candles' : 'compact_digest'}`,
        markNow !== null
            ? `Mark ${markNow}${canvasMark !== null ? ' (live from the chart feed)' : ' (REST)'} · Index ${mi?.indexPrice ?? '—'} · Funding ${mi ? `${(mi.lastFundingRate * 100).toFixed(4)}%` : '—'}`
            : 'Mark/Index unavailable',
        deriv && deriv.available !== false && typeof deriv.openInterestValue === 'number'
            ? `Open interest $${Math.round(deriv.openInterestValue / 1e6)}M` : 'OI unavailable',
        liq && Array.isArray(liq.recentEvents) && liq.recentEvents.length > 0
            ? `Liquidations (${Math.min(liq.recentEvents.length, 5)} recent): ${(liq.recentEvents as Array<{ side?: string; price?: number; usdValue?: number }>).slice(0, 5).map(e => `${e.side ?? '?'} ${e.price ?? '?'}${
                e.usdValue ? `($${Math.round(e.usdValue / 1000)}k)` : ''
            }`).join(', ')}`
            : 'No recent liquidation events.',
    ];
    if (book) {
        head.push(`Order book: bid ${book.bestBid} / ask ${book.bestAsk} · spread ${formatSpreadPct(book.spreadPercent)} · imbalance ${((book.depthImbalance ?? 0) * 100).toFixed(0)}% bid · dominant ${book.dominantSide}`);
        const wall = (w: { price: number; usdValue?: number } | undefined): string | null =>
            w ? `${w.price}${w.usdValue ? `($${Math.round(w.usdValue / 1000)}k)` : ''}` : null;
        const bw = wall(book.buyWalls?.[0]);
        const sw = wall(book.sellWalls?.[0]);
        if (bw || sw) head.push(`Walls — buy ${bw ?? '—'} vs sell ${sw ?? '—'}`);
    } else {
        head.push('Order book unavailable (the depth fetch failed).');
    }

    if (degradedTfs.length > 0) {
        head.push(spotMirrorSourceNote('spot-mirror')!.replace('CANDLE SOURCE: SPOT MIRROR', `CANDLE SOURCE: SPOT MIRROR for ${degradedTfs.join(', ')}`));
    }
    return [...head, ...tfBlocks].join('\n\n');
}

/** What the desk-tool executor knows about the live surfaces: the chart
 *  the user is looking at (interval, verdict levels, their own drawings)
 *  plus the calling session's context (symbol fallback, abort, trade log). */
