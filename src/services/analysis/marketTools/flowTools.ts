import { fetchMarkIndex, fetchSpotOHLCV, normalizeSymbol } from '../MarketDataService';
import { atr14 } from '../../market/structure/candles';
import { effortVsResult } from '../../market/effortResultCore';
import { cvdDivergence, deltaSeries, flowEvents, spotPerpCvdDivergence, vpin } from '../../market/orderFlowCore';
import { utcDayStart } from '../../market/sessionConvention';
import { analyzeSpotVsPerp } from '../../market/spotVsPerpCore';
import { anchoredSlice, computeVwap, vwapPosition } from '../../market/vwapCore';
import { recordCachedSpotVsPerp } from '../../trade/scopedRulesRuntime';
import type { Kline } from '../../../types/message';
import { closedCandles, fetchRange, fetchRecentCandles } from './closedCandles';
import {
    answer, atrsBetween, fetchFailed, FUTURES_VENUE, refuse, round2, roundPrice, type ToolCall,
} from './toolAnswer';

/** Who is buying and selling: `vwap`, `order_flow`, `effort_vs_result` and `spot_vs_perp`. */

const VWAP_ANCHORS = ['session_open', 'swing_high', 'swing_low', 'custom'] as const;
type VwapAnchor = typeof VWAP_ANCHORS[number];

const VWAP_TF: Readonly<Record<VwapAnchor, string>> = {
    session_open: '5m', swing_high: '1h', swing_low: '1h', custom: '15m',
};

const vwapCandles = async (
    anchor: VwapAnchor, symbol: string, tf: string, customTime: number | undefined, asofMs: number,
): Promise<Kline[] | null> => {
    if (anchor === 'session_open') return fetchRange(symbol, tf, utcDayStart(asofMs), asofMs);
    const candles = anchor === 'custom'
        ? await fetchRange(symbol, tf, customTime ?? 0, asofMs)
        : await fetchRecentCandles(symbol, tf, 120, asofMs);
    return anchoredSlice(candles, anchor, customTime);
};

export const runVwapTool = async (
    symbolInput: string,
    anchorInput: string = 'session_open',
    customTime?: number,
    asofMs: number = Date.now(),
): Promise<string> => {
    const anchor = VWAP_ANCHORS.find(known => known === anchorInput);
    const call: ToolCall = {
        tool: 'vwap', asof: asofMs, symbol: normalizeSymbol(symbolInput), tf: anchor ? VWAP_TF[anchor] : '1h',
        params: { anchor: anchorInput }, notes: [FUTURES_VENUE], evidence: 'structural',
    };
    if (!anchor) {
        return refuse(call, 0, `unknown anchor "${anchorInput}" — valid anchors: session_open, swing_high, swing_low, custom (custom also needs custom_time, ms epoch)`);
    }
    if (anchor === 'custom' && !Number.isFinite(customTime)) {
        return refuse(call, 0, 'custom anchor needs customTime (ms epoch)');
    }
    try {
        const candles = await vwapCandles(anchor, call.symbol, call.tf, customTime, asofMs) ?? [];
        const atr = atr14(candles);
        const vwap = computeVwap(candles);
        const last = candles.at(-1)?.close;
        if (!vwap || !last || !(atr > 0)) {
            return refuse(call, candles.length, 'not enough closed candles from the anchor to compute VWAP');
        }
        const position = vwapPosition(vwap, candles, last);
        const { bands } = vwap;
        const distance = atrsBetween(last, vwap.vwap, atr);
        return answer(call, candles.length, {
            values: {
                anchor,
                anchored_from: vwap.anchoredFrom,
                price: roundPrice(last),
                vwap: roundPrice(vwap.vwap),
                bands: {
                    one_upper: roundPrice(bands.oneUpper), one_lower: roundPrice(bands.oneLower),
                    two_upper: roundPrice(bands.twoUpper), two_lower: roundPrice(bands.twoLower),
                },
                side_of_vwap: position?.side,
                bars_since_cross: position?.barsSinceCross ?? null,
                participant_read: position ? { verdict: position.verdict, estimate: true } : null,
            },
            distancesAtr: { vwap: distance },
            summary: `price ${distance} ATR ${position?.side ?? '?'} session VWAP ${roundPrice(vwap.vwap)}; participants ${position?.verdict === 'participants_in_profit' ? 'in profit' : 'underwater'} (estimate)`,
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};

// ── order_flow ──────────────────────────────────────────────────────────────

export const runOrderFlowTool = async (
    symbolInput: string,
    tf: string = '15m',
    window: number = 20,
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const notes = [FUTURES_VENUE, 'candle-level delta ESTIMATE (not footprint)'];
    const call: ToolCall = { tool: 'order_flow', asof: asofMs, symbol, tf, params: { window }, notes, evidence: 'documented' };
    const barCount = Math.max(80, window * 3);
    try {
        const candles = await fetchRecentCandles(symbol, tf, barCount, asofMs);
        const atr = atr14(candles);
        const series = deltaSeries(candles);
        if (!series || candles.length < 20 || !(atr > 0)) {
            return refuse(call, candles.length, candles.length < 20
                ? 'fewer than 20 closed candles'
                : 'candles lack taker-buy volume — delta is not measurable on this venue/window');
        }
        const netDelta = series.deltas.slice(-window).reduce((sum, { delta }) => sum + delta, 0);
        const divergence = cvdDivergence(candles, series, window);
        const events = flowEvents(candles, atr, Math.max(40, window * 2))?.events ?? [];
        // Some coins have no spot market. The answer then says so and never uses the futures instead.
        const spotCandles = await fetchSpotOHLCV(symbol, tf, barCount)
            .then(raw => closedCandles(raw, tf, asofMs))
            .catch((error: unknown): Kline[] => {
                notes.push(`spot leg refused: ${(error as Error).message}`);
                return [];
            });
        const spotPerp = spotPerpCvdDivergence(candles, spotCandles);
        if (!spotPerp.available && spotPerp.reason) notes.push(`spot/perp divergence unavailable: ${spotPerp.reason}`);
        const vpinRead = vpin(candles);
        if (!vpinRead.available && vpinRead.reason) notes.push(`VPIN unavailable: ${vpinRead.reason}`);

        const summary = [
            `CVD ${Math.round(series.cvd)}`,
            `window net delta ${Math.round(netDelta)}`,
            divergence && `${divergence} price/CVD divergence`,
            events.length > 0 && `${events.length} absorption/exhaustion event(s)`,
            spotPerp.available && `spot/perp ${spotPerp.classification}`,
            vpinRead.available && `VPIN ${vpinRead.vpin} (p${vpinRead.vpinPercentile ?? '?'})${vpinRead.toxicityWarning ? ' TOXICITY WARNING' : ''}`,
        ].filter(Boolean).join(', ');
        return answer(call, candles.length, {
            values: {
                window_bars: Math.min(window, candles.length),
                cvd_now: round2(series.cvd),
                net_delta_window: round2(netDelta),
                buy_volume: round2(series.buyVolume),
                sell_volume: round2(series.sellVolume),
                price_cvd_divergence: divergence,
                events,
                spot_perp_divergence: spotPerp,
                vpin: vpinRead,
                note: 'delta = 2 × takerBuy − volume per candle; a taker-buy field is a measurement, but candle aggregation is NOT footprint',
            },
            summary,
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};

// ── effort_vs_result ────────────────────────────────────────────────────────

export const runEffortResultTool = async (
    symbolInput: string,
    tf: string = '1h',
    asofMs: number = Date.now(),
): Promise<string> => {
    const call: ToolCall = {
        tool: 'effort_vs_result', asof: asofMs, symbol: normalizeSymbol(symbolInput), tf, params: {}, notes: [FUTURES_VENUE], evidence: 'documented',
    };
    try {
        const candles = await fetchRecentCandles(call.symbol, tf, 200, asofMs);
        const atr = atr14(candles);
        const read = candles.length >= 20 && atr > 0 ? effortVsResult(candles, atr) : null;
        if (!read) return refuse(call, candles.length, 'need ≥20 closed candles and a measurable ATR');
        const notable = read.bars.filter(b => b.read !== 'routine').length;
        return answer(call, candles.length, {
            values: {
                recent_bars: read.bars.map(b => ({
                    time: b.time, rvol: b.rvol, spread_atr: b.spreadAtr, close_position: b.closePosition, read: b.read,
                })),
                volume_price_correlation: read.volumePriceCorrelation,
                divergence: read.divergence,
                baseline_known: read.baselineKnown,
                thresholds: read.thresholds,
            },
            summary: `${notable}/${read.bars.length} recent bars non-routine (drive/no-result/climax); ${read.divergence ? `${read.divergence} volume-price divergence` : 'no volume-price divergence'}`,
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};

// ── spot_vs_perp ────────────────────────────────────────────────────────────

export const runSpotVsPerpTool = async (
    symbolInput: string,
    tf: string = '15m',
    limitInput: number = 60,
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const limit = Math.min(200, Math.max(20, Math.floor(Number.isFinite(limitInput) ? limitInput : 60)));
    const notes = ['venue: binance-usdtm-futures + binance-spot /api/v3/klines'];
    const call: ToolCall = { tool: 'spot_vs_perp', asof: asofMs, symbol, tf, params: { limit }, notes, evidence: 'structural' };
    try {
        const perpKlines = await fetchRecentCandles(symbol, tf, limit, asofMs);
        if (perpKlines.length < 5) return refuse(call, perpKlines.length, 'fewer than 5 closed perp candles available');
        const spotRaw = await fetchSpotOHLCV(symbol, tf, limit).catch((error: unknown): Kline[] => {
            notes.push(`spot fetch failed: ${(error as Error).message}`);
            return [];
        });
        const mark = await fetchMarkIndex(symbol).catch(() => null);
        const result = analyzeSpotVsPerp({
            symbol,
            interval: tf,
            spotKlines: closedCandles(spotRaw, tf, asofMs),
            perpKlines,
            fundingRate: mark?.available && Number.isFinite(mark.lastFundingRate) ? mark.lastFundingRate : null,
        });
        if (result.spotAvailable && result.regime) recordCachedSpotVsPerp(symbol, result.regime, asofMs);
        if (!result.spotAvailable && result.reason) notes.push(`spot unavailable: ${result.reason}`);
        return answer(call, result.alignedBars || result.perpBars, { values: result, summary: result.summary });
    } catch (error) {
        return fetchFailed(call, error, 'spot/perp comparison fetch failed');
    }
};
