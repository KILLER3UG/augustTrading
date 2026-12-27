/**
 * Was a trade better than just holding BTC (or ETH, for ETH pairs) over the same time? The difference in percent is
 * stored with the trade. A win only because the whole market rose shows as no gain.
 */

import { fetchOHLCVFromTime, Kline } from './MarketDataService';
import type { BenchmarkAlpha } from '../../types/trade';

export type { BenchmarkAlpha };

/** ETH pairs are compared with ETH, all others with BTC. */
const benchmarkForSymbol = (symbol: string): string => {
    const s = (symbol || '').toUpperCase();
    if (s.startsWith('ETH')) return 'ETHUSDT';
    return 'BTCUSDT';
};

/** Pure buy-and-hold return over the benchmark's close-to-close (percent). */
const benchmarkReturnPct = (entryClose: number, exitClose: number): number => {
    if (!Number.isFinite(entryClose) || !Number.isFinite(exitClose) || entryClose <= 0) return NaN;
    return ((exitClose - entryClose) / entryClose) * 100;
};

/** Pure alpha: trade realized return minus the benchmark hold over the same window. */
const computeAlphaPct = (tradePct: number, benchmarkPct: number): number => {
    if (!Number.isFinite(tradePct) || !Number.isFinite(benchmarkPct)) return NaN;
    return tradePct - benchmarkPct;
};

/** Pick the benchmark close at/just-before a target time from sorted candles. */
const closeAtOrBefore = (klines: Kline[], timeMs: number): number | null => {
    let best: Kline | null = null;
    for (const k of klines) {
        if (k.time <= timeMs) best = k;
        else break;
    }
    return best ? best.close : null;
};

/**
 * Loads the candles between entry and exit and works out the difference. If that fails, `unavailableReason` says why;
 * no number is made up.
 */
export const settleBenchmarkAlpha = async (params: {
    symbol: string;
    entryTimeMs: number;
    exitTimeMs: number;
    tradePct: number;
}): Promise<BenchmarkAlpha> => {
    const { symbol, entryTimeMs, exitTimeMs, tradePct } = params;
    const benchmarkSymbol = benchmarkForSymbol(symbol);
    const windowMs = exitTimeMs - entryTimeMs;
    if (!Number.isFinite(entryTimeMs) || !Number.isFinite(exitTimeMs) || windowMs <= 0) {
        return { benchmarkSymbol, benchmarkPct: 0, tradePct, alphaPct: NaN, windowMs: Math.max(0, windowMs), unavailableReason: 'invalid window' };
    }
    try {
        // Short trades need small candles, and long ones would need too many of them.
        const timeframe = windowMs >= 3 * 86_400_000 ? '4h' : windowMs >= 6 * 3_600_000 ? '1h' : '15m';
        const klines = await fetchOHLCVFromTime(benchmarkSymbol, timeframe, entryTimeMs, exitTimeMs);
        if (!klines || klines.length < 2) {
            return { benchmarkSymbol, benchmarkPct: 0, tradePct, alphaPct: NaN, windowMs, unavailableReason: 'insufficient benchmark candles' };
        }
        const benchEntry = closeAtOrBefore(klines, entryTimeMs) ?? klines[0].close;
        const benchExit = closeAtOrBefore(klines, exitTimeMs) ?? klines[klines.length - 1].close;
        const benchmarkPct = benchmarkReturnPct(benchEntry, benchExit);
        if (!Number.isFinite(benchmarkPct)) {
            return { benchmarkSymbol, benchmarkPct: 0, tradePct, alphaPct: NaN, windowMs, unavailableReason: 'benchmark return NaN' };
        }
        return { benchmarkSymbol, benchmarkPct, tradePct, alphaPct: computeAlphaPct(tradePct, benchmarkPct), windowMs };
    } catch (e) {
        return {
            benchmarkSymbol, benchmarkPct: 0, tradePct, alphaPct: NaN, windowMs,
            unavailableReason: `benchmark fetch failed: ${e instanceof Error ? e.message : String(e)}`,
        };
    }
};

/**
 * Is a settled trade "skill" (beat the tide)? Null-safe: undefined when the
 * alpha is missing, so a thin/absent benchmark never counts as either.
 */
