/** Describes a chart in words and numbers for models that can't see it: trend, pattern, volatility, levels. */
import { findSwings } from '../market/swingStructureCore';
import { atrOrMeanTrueRangeOf } from '../trade/chartIndicators';
import type { Kline } from './MarketDataService';
import { findBarPattern, NO_PATTERN, type BarPattern } from './chartStructure/barPattern';
import { readBar, type ChartBar } from './chartStructure/chartBar';
import { readRegime, readShift, readTrend, type MarketRegime, type StateShift, type TrendRead } from './chartStructure/trendState';

type Volatility = 'high' | 'normal' | 'low';
type RangePosition = 'near_high' | 'upper_half' | 'mid' | 'lower_half' | 'near_low';

interface ChartState extends TrendRead {
    volatility: Volatility;
    rangePosition: RangePosition;
    marketRegime: MarketRegime;
    recentPattern: BarPattern;
    /** From 0.3 to 1. */
    stateConfidence: number;
    stateShift: StateShift;
}

export interface NumericChartData {
    timeframe: string;
    /** Up to ten closed candles, newest first. */
    bars: ChartBar[];
    state: ChartState;
    keyLevels: {
        recentHigh: number;
        recentLow: number;
        swingHigh?: number;
        swingLow?: number;
    };
}

/** High, low and swings are looked for in this many of the newest candles. */
const LEVEL_WINDOW = 20;

const emptyChart = (timeframe: string): NumericChartData => ({
    timeframe,
    bars: [],
    state: {
        trend: 'ranging',
        trendMaturity: 'mid',
        momentum: 'steady',
        volatility: 'normal',
        rangePosition: 'mid',
        marketRegime: 'range',
        recentPattern: NO_PATTERN,
        stateConfidence: 0.5,
        stateShift: 'none',
    },
    keyLevels: { recentHigh: 0, recentLow: 0 },
});

/** From the chart's own ATR(14) over closed candles. Too few candles reads as normal. */
const readVolatility = (closedOldestFirst: Kline[], price: number): Volatility => {
    const atr = atrOrMeanTrueRangeOf(
        closedOldestFirst.map(k => k.high), closedOldestFirst.map(k => k.low), closedOldestFirst.map(k => k.close), 14);
    if (atr === null || price <= 0) return 'normal';
    const atrPercent = (atr / price) * 100;
    if (atrPercent > 2) return 'high';
    return atrPercent < 0.5 ? 'low' : 'normal';
};

const readRangePosition = (price: number, high: number, low: number): RangePosition => {
    const position = high > low ? (price - low) / (high - low) : 0.5;
    if (position > 0.85) return 'near_high';
    if (position > 0.6) return 'upper_half';
    if (position < 0.15) return 'near_low';
    if (position < 0.4) return 'lower_half';
    return 'mid';
};

const latestSwings = (oldestFirst: Kline[]): { swingHigh?: number; swingLow?: number } => {
    const windowStart = oldestFirst.length - LEVEL_WINDOW;
    const swings = findSwings(oldestFirst, 2).filter(s => s.index >= windowStart).reverse();
    return {
        swingHigh: swings.find(s => s.kind === 'high')?.price,
        swingLow: swings.find(s => s.kind !== 'high')?.price,
    };
};

const readConfidence = (bars: ChartBar[], pattern: BarPattern, regime: MarketRegime, shift: StateShift): number => {
    let confidence = 0.7;
    if (pattern.strength > 0.7) confidence += 0.1;
    if (bars.slice(0, 3).every(b => b.direction === bars[0].direction)) confidence += 0.1;
    if (regime === 'trend') confidence += 0.1;
    if (shift !== 'none') confidence -= 0.15;
    return Math.round(Math.max(0.3, Math.min(1, confidence)) * 100) / 100;
};

export const generateNumericChartData = (klines: Kline[], timeframe: string): NumericChartData => {
    if (klines.length === 0) return emptyChart(timeframe);

    const newestFirst = [...klines].sort((a, b) => b.time - a.time);
    const oldestFirst = [...newestFirst].reverse();
    const price = newestFirst[0].close;

    // The newest candle is still forming. The packet's other candle tables leave it out too, so the arrows
    // here line up with theirs.
    const volumes = newestFirst.map(k => k.volume);
    const averageVolume = volumes.reduce((a, b) => a + b, 0) / volumes.length;
    const bars = newestFirst.slice(1, 11).map((k, i) => readBar(k, averageVolume, volumes.slice(i + 1)));

    const recentPattern = findBarPattern(bars);
    const trendRead = readTrend(bars);
    const marketRegime = readRegime(bars, trendRead.trend);
    const stateShift = readShift(bars, trendRead.momentum);

    const recent = newestFirst.slice(0, LEVEL_WINDOW);
    const recentHigh = Math.max(...recent.map(k => k.high));
    const recentLow = Math.min(...recent.map(k => k.low));

    return {
        timeframe,
        bars,
        state: {
            ...trendRead,
            volatility: readVolatility(oldestFirst.slice(0, -1), price),
            rangePosition: readRangePosition(price, recentHigh, recentLow),
            marketRegime,
            recentPattern,
            stateConfidence: readConfidence(bars, recentPattern, marketRegime, stateShift),
            stateShift,
        },
        keyLevels: { recentHigh, recentLow, ...latestSwings(oldestFirst) },
    };
};

const words = (value: string): string => value.replace('_', ' ');

/** Prices keep every decimal the exchange sent. By default `toLocaleString` stops at three, which turns
 *  0.12345 into 0.123. */
const price = (value: number): string => value.toLocaleString(undefined, { maximumFractionDigits: 8 });

const swing = (value: number | undefined): string => (value ? price(value) : '—');

/** The last five bars as arrows, oldest on the left like the packet's candle tables. */
const barArrows = (bars: ChartBar[]): string =>
    bars.slice(0, 5).reverse()
        .map(b => (b.direction === 'bullish' ? '↑' : b.direction === 'bearish' ? '↓' : '→'))
        .join('');

const tableRow = ({ timeframe, state, keyLevels, bars }: NumericChartData): string[] => {
    const pattern = state.recentPattern;
    const spikes = bars.filter(b => b.volumeSpike).length;
    return [
        timeframe.toUpperCase(),
        state.marketRegime,
        `${words(state.trend)} (${state.trendMaturity})`,
        state.momentum,
        state.volatility,
        words(state.rangePosition),
        `${(state.stateConfidence * 100).toFixed(0)}%`,
        words(state.stateShift),
        pattern.type !== 'none'
            ? `${pattern.direction || ''} ${pattern.type} (str: ${pattern.strength.toFixed(1)})`
            : 'none detected',
        barArrows(bars),
        bars.slice(0, 3).find(b => b.wickBias !== 'balanced')?.wickBias ?? 'balanced',
        `${bars[0]?.volumeTrend || 'flat'}${spikes > 0 ? ` (${spikes} spikes)` : ''}`,
        `${price(keyLevels.recentHigh)} / ${price(keyLevels.recentLow)}`,
        `${swing(keyLevels.swingHigh)} / ${swing(keyLevels.swingLow)}`,
    ];
};

const HEADERS = ['TF', 'Regime', 'Trend', 'Mom', 'Vol', 'Pos', 'Conf', 'Shift', 'Pattern', 'Last 5', 'Wick', 'Vol trend', 'Hi/Lo', 'Swing H/L'];

/** The chart structure tables the model reads. */
export const generateChartPromptInjection = (
    data15m: NumericChartData,
    data1h: NumericChartData,
    data4h: NumericChartData,
    data1d: NumericChartData,
): string => {
    const longestFirst = [data1d, data4h, data1h, data15m];
    const table = [HEADERS, HEADERS.map(() => '---'), ...longestFirst.map(tableRow)]
        .map(cells => `| ${cells.join(' | ')} |`)
        .join('\n');
    const trends = longestFirst.map(d => words(d.state.trend)).join(' | ');
    const agreement = (a: NumericChartData, b: NumericChartData): string =>
        (a.state.trend === b.state.trend ? 'aligned' : 'divergence');

    return `
## Chart structure (state classifier — ADX regime above is authoritative for direction)

${table}

| Align | 1D | 4H | 1H | 15m | HTF 4H-1D | LTF 1H-15m |
| --- | --- | --- | --- | --- | --- | --- |
| trend | ${trends} | ${agreement(data4h, data1d)} | ${agreement(data1h, data15m)} |
`;
};
