/**
 * The studies `get_indicators` offers beyond the ones the `technicalindicators` package has, in groups. Each reads
 * candles and answers with its newest value. With too few candles it answers zeros instead of throwing.
 */
import { classifyBar } from '../../utils/htfPhase';
import type { Kline } from './MarketDataService';
import { alma, dema, hma, kama, lsma, tema, vidya, vwma, zlema } from './indicators/averages';
import { alligator, chandeKrollStop, donchian, superTrend } from './indicators/bands';
import { pivotPoints, toMs, williamsFractal, zigzag } from './indicators/levels';
import {
    balanceOfPower,
    cmo,
    connorsRsi,
    coppock,
    dpo,
    elderRay,
    fisherTransform,
    ppo,
    relativeVigor,
    relativeVolatilityIndex,
    schaffTrendCycle,
    smi,
    tsi,
    ttmSqueeze,
    ultimateOscillator,
} from './indicators/oscillators';
import {
    aroon,
    chaikinVolatility,
    choppinessIndex,
    historicalVolatility,
    massIndex,
    ulcerIndex,
    vortex,
} from './indicators/trendAndVolatility';
import {
    chaikinOscillator,
    easeOfMovement,
    intradayIntensity,
    klingerOscillator,
    negativeVolumeIndex,
    percentageVolumeOscillator,
    positiveVolumeIndex,
    priceVolumeTrend,
    volumeFlowIndicator,
    volumeOscillator,
} from './indicators/volumeFlow';

export * from './indicators/averages';
export * from './indicators/bands';
export * from './indicators/levels';
export * from './indicators/oscillators';
export * from './indicators/series';
export * from './indicators/trendAndVolatility';
export * from './indicators/volumeFlow';

interface TaStudy {
    id: string;
    covers: string;
    run: (bars: readonly Kline[]) => unknown;
}

/** How many of these bars fit in a year. Crypto trades every day. */
const periodsPerYearFor = (bars: readonly Kline[]): number => {
    if (bars.length < 3) return 365;
    const span = (toMs(bars[bars.length - 1].time) - toMs(bars[0].time)) / (bars.length - 1);
    if (!Number.isFinite(span) || span <= 0) return 365;
    return Math.max(1, Math.round((365 * 86_400_000) / span));
};

/** By group name. */
export const TA_STUDIES: Record<string, TaStudy> = {
    averages: {
        id: 'averages',
        covers: 'HMA, ZLEMA, VIDYA, ALMA, LSMA, DEMA, TEMA, KAMA, VWMA - lag-free and adaptive averages',
        run: b => ({
            hma: hma(b), zlema: zlema(b), vidya: vidya(b), alma: alma(b), lsma: lsma(b),
            dema: dema(b), tema: tema(b), kama: kama(b), vwma: vwma(b),
        }),
    },
    bands: {
        id: 'bands',
        covers: 'Donchian, SuperTrend, Chande Kroll Stop, Williams Alligator - channel and trend-band studies',
        run: b => ({
            donchian: donchian(b), superTrend: superTrend(b), chandeKrollStop: chandeKrollStop(b), alligator: alligator(b),
        }),
    },
    oscillators: {
        id: 'oscillators',
        covers: 'PPO, CMO, Connors RSI, Fisher, TSI, SMI, Schaff Trend Cycle, Coppock, DPO, Ultimate, RVI, RVol, BoP, Elder Ray, TTM Squeeze',
        run: b => ({
            ppo: ppo(b), cmo: cmo(b), connorsRsi: connorsRsi(b), fisher: fisherTransform(b), tsi: tsi(b),
            smi: smi(b), schaffTrendCycle: schaffTrendCycle(b), coppock: coppock(b), dpo: dpo(b),
            ultimateOscillator: ultimateOscillator(b), relativeVigor: relativeVigor(b),
            relativeVolatilityIndex: relativeVolatilityIndex(b), balanceOfPower: balanceOfPower(b),
            elderRay: elderRay(b), ttmSqueeze: ttmSqueeze(b),
        }),
    },
    trend: {
        id: 'trend',
        covers: 'Aroon and Vortex - directional-strength and directional-movement; plus bar state (expansion / sweep / inside / outside) of the last bar vs the one before it',
        run: b => ({ aroon: aroon(b), vortex: vortex(b), barState: classifyBar(b) }),
    },
    volatility: {
        id: 'volatility',
        covers: 'Historical volatility, Chaikin volatility, Mass Index, Ulcer Index, Choppiness Index',
        run: b => {
            // The caller prints this number beside the volatility, so it must be the one that was used.
            const ppy = periodsPerYearFor(b);
            return {
                historicalVolatility: historicalVolatility(b, 20, true, ppy),
                historicalVolatilityAnnualization: ppy,
                chaikinVolatility: chaikinVolatility(b),
                massIndex: massIndex(b),
                ulcerIndex: ulcerIndex(b),
                choppinessIndex: choppinessIndex(b),
            };
        },
    },
    volumeflow: {
        id: 'volumeflow',
        covers: 'Chaikin Oscillator, Ease of Movement, Klinger, PVI, NVI, PVT, Volume/Pct Volume Oscillator, VFI, Intraday Intensity',
        run: b => ({
            chaikinOscillator: chaikinOscillator(b), easeOfMovement: easeOfMovement(b),
            klingerOscillator: klingerOscillator(b), positiveVolumeIndex: positiveVolumeIndex(b),
            negativeVolumeIndex: negativeVolumeIndex(b), priceVolumeTrend: priceVolumeTrend(b),
            volumeOscillator: volumeOscillator(b), percentageVolumeOscillator: percentageVolumeOscillator(b),
            volumeFlowIndicator: volumeFlowIndicator(b), intradayIntensity: intradayIntensity(b),
        }),
    },
    overlays: {
        id: 'overlays',
        covers: 'Pivot points, ZigZag swing point, Williams Fractal - levels and structure the seat can act on',
        run: b => ({ pivots: pivotPoints(b), zigzag: zigzag(b), fractals: williamsFractal(b) }),
    },
};
