import type { Kline } from '../../../../types/message';
import { fetchFuturesOHLCV, verifySymbolAgainstUniverse } from '../../MarketDataService';
import {
    calculateAdvancedVolume, calculateEnhancedKeyLevels, calculateIchimoku, calculateIndicators, calculateMomentum,
    calculateRegime, calculateVWAP,
} from '../../TechnicalAnalysisService';
import { TA_STUDIES } from '../../taLibrary';
import { MIN_STUDY_CANDLES, STUDY_CANDLES, type StudyInterval, isMainFibLevel, studyIntervalOf } from './studyWindow';

/** The groups of indicators that the model can ask for, and what each contains. The model reads these texts. */
const INDICATOR_GROUPS = {
    core: 'RSI, MACD, EMA/SMA stack, Bollinger Bands, Stochastic, ATR, trend strength',
    momentum: 'Rate of change, momentum score/acceleration, RSI + MACD divergence',
    regime: 'ADX/+DI/-DI, market regime, trend-following vs mean-reversion bias',
    volume: 'OBV trend + divergence, cumulative volume delta, relative volume, volume profile',
    vwap: 'Session/window VWAP, standard-deviation bands, price position vs VWAP',
    ichimoku: 'Ichimoku Kinko Hyo: tenkan/kijun, cloud top-bottom, price vs cloud, TK cross',
    structure: 'Nearest support/resistance + daily pivots + Fibonacci + psychological levels',
    // From `taLibrary`, in the groups it uses.
    taAverages: 'HMA, ZLEMA, VIDYA, ALMA, LSMA, DEMA, TEMA, KAMA, VWMA — lag-free and adaptive averages',
    taBands: 'Donchian channel, SuperTrend, Chande Kroll Stop, Williams Alligator',
    taOscillators: 'PPO, CMO, Connors RSI, Fisher, TSI, SMI, Schaff, Coppock, DPO, Ultimate, RVI, Elder Ray, TTM Squeeze',
    taTrend: 'Aroon and Vortex — directional strength and directional movement; plus bar state (Expansion / High swept / Low swept / Inside / Outside) of the last bar against the one before it',
    taVolatility: 'Historical volatility, Chaikin volatility, Mass Index, Ulcer Index, Choppiness Index',
    taVolumeFlow: 'Chaikin Oscillator, Ease of Movement, Klinger, PVI/NVI, PVT, Volume/Pct Oscillator, VFI',
    taOverlays: 'Pivot points, ZigZag swing point, Williams Fractal — levels and structure you can act on',
} as const;

type IndicatorGroup = keyof typeof INDICATOR_GROUPS;

/** More would not fit in one result, and the model would miss whole studies. */
const MAX_STUDIES_PER_CALL = 3;
const LEVELS_PER_SIDE = 4;

/** The nearest levels as short lines. Multi-timeframe confluence is left out, because one timeframe can't show it. */
function structureStudy(klines: Kline[], interval: StudyInterval) {
    const levels = calculateEnhancedKeyLevels(klines, interval);
    const lastClose = klines[klines.length - 1].close;
    const nearest = (side: typeof levels.support): string[] => [...side]
        .sort((a, b) => Math.abs(a.price - lastClose) - Math.abs(b.price - lastClose))
        .slice(0, LEVELS_PER_SIDE)
        .map(l => `${l.price} (${l.source}, ${Math.round(l.strength)}%${l.touchCount > 1 ? `, ${l.touchCount} touches` : ''})`);
    return {
        support: nearest(levels.support),
        resistance: nearest(levels.resistance),
        pivots: levels.pivotPoints,
        fib: (levels.fibLevels?.levels ?? []).filter(isMainFibLevel).map(f => `${f.ratio}: ${f.price}`),
        psychological: levels.psychologicalLevels.slice(0, 3),
    };
}

/** Adds the figure for one candle, since historical volatility is given per year. */
function volatilityStudy(klines: Kline[]): unknown {
    const result = TA_STUDIES.volatility.run(klines);
    if (!result || typeof result !== 'object') return result;
    const study = result as Record<string, unknown>;
    // The factor depends on the interval. Take the one that the study used, so that the two numbers agree.
    const { historicalVolatility: perYear, historicalVolatilityAnnualization: factor } = study;
    if (typeof perYear === 'number' && typeof factor === 'number' && factor > 0) {
        study.historicalVolatilityNote =
            `annualised from this window (x${factor}); a single-period stdev is ${(perYear / Math.sqrt(factor)).toFixed(2)}`;
    }
    return study;
}

const STUDIES: Record<IndicatorGroup, (klines: Kline[], interval: StudyInterval) => unknown> = {
    core: klines => calculateIndicators(klines),
    momentum: klines => calculateMomentum(klines),
    regime: klines => calculateRegime(klines),
    volume: klines => calculateAdvancedVolume(klines),
    vwap: klines => calculateVWAP(klines),
    ichimoku: klines => calculateIchimoku(klines),
    structure: structureStudy,
    taAverages: klines => TA_STUDIES.averages.run(klines),
    taBands: klines => TA_STUDIES.bands.run(klines),
    taOscillators: klines => TA_STUDIES.oscillators.run(klines),
    taTrend: klines => TA_STUDIES.trend.run(klines),
    taVolatility: volatilityStudy,
    taVolumeFlow: klines => TA_STUDIES.volumeflow.run(klines),
    taOverlays: klines => TA_STUDIES.overlays.run(klines),
};

/** Computes the groups of indicators that the model asked for, on any coin and interval. */
export async function runIndicators(symbol: string, interval: string, groups: string[]): Promise<string> {
    const tf = studyIntervalOf(interval);
    const known = groups.filter((g): g is IndicatorGroup => Object.hasOwn(INDICATOR_GROUPS, g));
    if (known.length === 0) {
        return JSON.stringify({
            error: 'unknown or missing "studies"',
            available: Object.entries(INDICATOR_GROUPS).map(([id, covers]) => ({ id, covers })),
        });
    }
    if (await verifySymbolAgainstUniverse(symbol) === 'unknown-symbol') {
        return JSON.stringify({ symbol, interval: tf, error: `unknown symbol "${symbol}" — not a TRADING USDT perpetual in the live universe; call run_screener or find_best_setups for real symbols` });
    }
    const klines = await fetchFuturesOHLCV(symbol, tf, STUDY_CANDLES);
    if (!klines || klines.length < MIN_STUDY_CANDLES) {
        return JSON.stringify({ symbol, interval: tf, error: `not enough candles (${klines?.length ?? 0}) to compute these studies` });
    }
    const notRun = known.slice(MAX_STUDIES_PER_CALL);
    const out: Record<string, unknown> = {
        symbol,
        interval: tf,
        checkedAt: new Date().toISOString(),
        data_quality: { available: true, bars_used: klines.length, venue: 'binance-usdtm-futures' },
        bars: klines.length,
        ...(notRun.length > 0
            ? { notRun: { studies: notRun, reason: `at most ${MAX_STUDIES_PER_CALL} studies per call — call again for the rest` } }
            : {}),
    };
    for (const group of known.slice(0, MAX_STUDIES_PER_CALL)) out[group] = STUDIES[group](klines, tf);
    return JSON.stringify(out, null, 2);
}
