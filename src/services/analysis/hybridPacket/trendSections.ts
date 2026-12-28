/** The packet's text on trend, indicators and price levels. */
import { HARNESS_TIMEFRAMES, type HarnessTimeframe } from '../../../constants/harnessDataContract';
import { fmtPricePlain } from '../../../utils/formatters';
import { formatSmcStructureBlock } from '../../market/structure/structureRead';
import type { TechnicalIndicators } from '../TechnicalAnalysisService';
import { fmtShare, mdTable, words, type Cell } from './markdown';
import type { HybridDataPacket } from './types';

/** Slowest first, the order a trader reads a chart in. */
export const SLOWEST_FIRST: readonly HarnessTimeframe[] = [...HARNESS_TIMEFRAMES].reverse();

export const regimeSection = ({ regime, patternClassification, confluence }: HybridDataPacket): string[] => {
    const { familyA, familyB, familyC, familyOmega } = patternClassification.scores;
    return [
        '### Regime / family / confluence',
        mdTable(
            ['ADX regime', 'ADX', '+DI', '-DI', 'Trend', 'Bias', 'Family', 'Fam conf', 'MTF score', 'MTF dir'],
            [[
                words(regime.regime),
                regime.adx ?? 'unavailable',
                regime.plusDI ?? 'unavailable',
                regime.minusDI ?? 'unavailable',
                `${regime.trendDirection} (${regime.trendStrength})`,
                words(regime.tradingBias),
                patternClassification.family,
                fmtShare(patternClassification.confidence),
                `${confluence.score}/100`,
                `${confluence.direction} (${confluence.strength})`,
            ]],
        ),
        regime.recommendation,
        `Family scores: A=${familyA} B=${familyB} C=${familyC} Ω=${familyOmega}`,
        `Aligned: ${confluence.alignment.slice(0, 4).join('; ') || 'none'}`,
        `Conflicts: ${confluence.conflicts.slice(0, 2).join('; ') || 'none'}`,
    ];
};

const indicatorRow = (timeframe: HarnessTimeframe, ind: TechnicalIndicators): Cell[] => [
    timeframe,
    fmtPricePlain(ind.currentPrice),
    ind.rsi.rsi14,
    ind.rsiTrend,
    ind.macd.histogram,
    ind.macd.trend,
    ind.ema.ema20,
    ind.ema.ema50,
    ind.ema.ema200,
    `${ind.atr} (${ind.atrPercent}%)`,
    words(ind.trendStrength),
];

export const indicatorSection = ({ indicators }: HybridDataPacket): string[] => [
    '### Indicators (code-calculated)',
    `_Per-TF values include each timeframe's forming candle as of this packet — as-of-now reads, not closed-bar restatement._`,
    mdTable(
        ['TF', 'Price', 'RSI14', 'RSI', 'MACD hist', 'MACD', 'EMA20', 'EMA50', 'EMA200', 'ATR', 'Trend'],
        SLOWEST_FIRST.map(tf => indicatorRow(tf, indicators[tf])),
    ),
];

export const keyLevelSection = ({ enhancedKeyLevels }: HybridDataPacket): string[] => {
    const { pivotPoints, fibLevels, resistance, support } = enhancedKeyLevels;
    const pivots = pivotPoints?.daily;
    return [
        '### Key levels',
        pivots
            ? mdTable(
                ['R3', 'R2', 'R1', 'PP', 'S1', 'S2', 'S3'],
                [[pivots.r3, pivots.r2, pivots.r1, pivots.pp, pivots.s1, pivots.s2, pivots.s3]],
            )
            : '_Pivot points unavailable for this packet (a degraded feed) — other levels below are still live._',
        ...(fibLevels
            ? [`Fib (${fibLevels.trend} trend)`, mdTable(['Ratio', 'Price'], fibLevels.levels.map(l => [l.ratio, `$${l.price}`]))]
            : []),
        mdTable(
            ['Side', 'Price', 'Source', 'Touches'],
            [
                ...resistance.slice(0, 3).map(r => ['resist', `$${r.price}`, r.source, r.touchCount]),
                ...support.slice(0, 3).map(s => ['support', `$${s.price}`, s.source, s.touchCount]),
            ],
        ),
    ];
};

export const periodSection = ({ marketContext, live1h, marketData }: HybridDataPacket): string[] => {
    const { week, prevWeek, month, prevMonth } = marketContext;
    const periodRow = (name: string, now: typeof week, before: typeof prevWeek): Cell[][] => now
        ? [[
            name, fmtPricePlain(now.open), fmtPricePlain(now.high), fmtPricePlain(now.low),
            before ? `${fmtPricePlain(before.low)}–${fmtPricePlain(before.high)}` : '—',
        ]]
        : [];
    const rows = [...periodRow('week', week, prevWeek), ...periodRow('month', month, prevMonth)];
    return [
        ...(rows.length > 0
            ? ['### Week / month (UTC)', mdTable(['Period', 'Open', 'High', 'Low', 'Prev range'], rows)]
            : []),
        ...(live1h && marketData.currentPrice > 0
            ? [`Live 1H: open $${fmtPricePlain(live1h.open)} → $${fmtPricePlain(live1h.price)} · ${live1h.minutesLeft}m left · ${live1h.percentTraveled.toFixed(0)}% of range`]
            : []),
    ];
};

export const structureSection = ({ smcStructure, marketData }: HybridDataPacket): string[] =>
    [formatSmcStructureBlock(smcStructure, marketData.currentPrice)];

/** What the model should do at this trend strength. */
export const adxRule = ({ adx, trendDirection }: HybridDataPacket['regime']): string => {
    if (adx === null) {
        return 'ADX unavailable (insufficient candle history) - do not infer trend direction; rely on chart structure.';
    }
    if (adx >= 40) return `ADX ${adx} strong trend — trade with ${trendDirection} only; counter-trend = no trade.`;
    if (adx >= 25) return `ADX ${adx} moderate trend — prefer with-trend; counter-trend only at major structure.`;
    if (adx < 15) return `ADX ${adx} ranging — mean-reversion; treat breakouts as low-probability.`;
    return `ADX ${adx} weak — require extra confluence.`;
};
