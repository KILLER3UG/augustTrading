import { normalizeSymbol } from '../MarketDataService';
import { intervalMsOf } from '../../../utils/chartIntervals';
import { regimeRead } from '../../market/regimeCore';
import {
    barbwire, bbKcSqueeze, climaxBar, ema20GapStreak, expectedMove1Sigma, hurstExponent, nr7,
    reversalOverlapTrap, strongestTrendScan, trendScanTStat, varianceRatio, yangZhangVol,
} from '../../market/volRegimeCore';
import { recordCachedRegime, resolveDirectionalRegimeLabel } from '../../trade/scopedRulesRuntime';
import type { Kline } from '../../../types/message';
import { fetchRecentCandles } from './closedCandles';
import { answer, fetchFailed, FUTURES_VENUE, refuse, type ToolCall } from './toolAnswer';

/** `get_regime`: does the market trend or range, how wild is it, and does the shape of the last candles warn of a trap? */

const PERCENTILE_BARS = 90;
const STATISTICS_BARS = 100;

/** Volatility and trend statistics. Below the number of candles that one needs, it is null and the reason is given. */
const quantRead = (candles: Kline[], tf: string, atrPercentile: number | null) => {
    const closes = candles.map(c => c.close);
    const hasPercentiles = candles.length >= PERCENTILE_BARS;
    const hasStatistics = candles.length >= STATISTICS_BARS;
    const tooFew = `need ≥${STATISTICS_BARS} closed bars (got ${candles.length})`;
    const vol = yangZhangVol(candles, (intervalMsOf(tf) || 3_600_000) / 1000, 30, 60);
    const scan = hasStatistics ? trendScanTStat(closes) : null;
    const strongest = scan && strongestTrendScan(scan);
    return {
        yangZhangVol: vol
            ? { perBar: vol.perBar, annualizedPct: vol.annualizedPct, percentile: hasPercentiles ? vol.percentile : null }
            : { available: false, reason: 'need ≥32 closed bars for the Yang-Zhang window' },
        volPercentile: hasPercentiles ? (vol?.percentile ?? null) : null,
        volPercentileRefused: hasPercentiles ? null : `need ≥${PERCENTILE_BARS} closed bars for a percentile (got ${candles.length})`,
        atrPercentile: hasPercentiles ? atrPercentile : null,
        bbKcSqueeze: bbKcSqueeze(candles),
        nr7: nr7(candles),
        expectedMove1Sigma: vol && expectedMove1Sigma(vol.perBar, closes[closes.length - 1], 1),
        hurst: hasStatistics ? hurstExponent(closes) : null,
        hurstRefused: hasStatistics ? null : tooFew,
        varianceRatio: hasStatistics ? { k4: varianceRatio(closes, 4), k8: varianceRatio(closes, 8) } : null,
        trendScan: scan && strongest
            ? { tStat: strongest.tStat, horizonBars: strongest.horizonBars, horizons: scan.map(p => p.horizonBars), byHorizon: scan }
            : null,
        trendScanRefused: hasStatistics ? null : tooFew,
        thresholds: { percentileBars: PERCENTILE_BARS, quantBars: STATISTICS_BARS },
    };
};

/** Al Brooks' candle shapes, most of them warnings. */
const brooksRead = (candles: Kline[]) => {
    const ema20 = ema20GapStreak(candles);
    const climax = climaxBar(candles);
    return {
        barbwire: barbwire(candles),
        reversalOverlapTrap: reversalOverlapTrap(candles),
        ema20GapStreak: ema20.streak,
        maGapBarSetup: ema20.maGapBarSetup,
        climaxBar: climax.isClimax,
        climaxBodyVsMedian: climax.bodyVsMedian,
        climaxTrendStreak: climax.trendStreak,
    };
};

export const runRegimeTool = async (
    symbolInput: string,
    tf: string = '1h',
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const call: ToolCall = {
        tool: 'get_regime', asof: asofMs, symbol, tf, params: {}, notes: [FUTURES_VENUE], evidence: 'structural',
    };
    try {
        const candles = await fetchRecentCandles(symbol, tf, 220, asofMs);
        const read = regimeRead(candles);
        if (!read) return refuse(call, candles.length, `need ≥80 closed candles on ${tf} (got ${candles.length})`);
        recordCachedRegime(symbol, resolveDirectionalRegimeLabel(candles, read.direction), tf, asofMs);
        const quant = quantRead(candles, tf, read.atrPercentile);
        const brooks = brooksRead(candles);
        const summary = [
            `${read.direction} (ADX ${read.directionStrength}, efficiency ${read.efficiency}, dwell ${read.dwell} bars)`,
            `volatility ${read.volatility}${read.atrPercentile !== null ? ` (ATR p${read.atrPercentile})` : ''}`,
            quant.bbKcSqueeze && 'BB-in-KC squeeze',
            quant.nr7.isNr7 && 'NR7',
            brooks.barbwire && 'BARBWIRE (no stop entries)',
            brooks.climaxBar && 'climax bar',
        ].filter(Boolean).join(' · ');
        return answer(call, candles.length, { values: { ...read, quant, brooks }, summary });
    } catch (error) {
        return fetchFailed(call, error);
    }
};
