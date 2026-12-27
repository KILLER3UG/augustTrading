/**
 * Where the price could go next, for the tool `project_future_price`. No prediction, but a range around a line:
 * - Its width is ATR(14) and grows with the square root of time, like random movement.
 * - The line follows EMA20 over the last 5 candles, at most half an ATR per candle.
 * - The trend is EMA20 against EMA50.
 * The answer says that it is only a projection.
 */
import { atrOrMeanTrueRangeOf, emaSeries, lastOf } from './chartIndicators';
import { fmtPriceShort } from '../../utils/formatters';

export interface ProjectionCandle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
}

export type ProjectionTrend = 'up' | 'down' | 'range';

export interface ProjectionPath {
    lastClose: number;
    atr: number;
    driftPerBar: number;
    trend: ProjectionTrend;
    horizon: number;
    /** Base path per bar ahead (index 0 = 1 bar ahead). */
    base: number[];
    /** Base + one ATR-cone half-width per bar ahead. */
    bull: number[];
    /** Base − one ATR-cone half-width per bar ahead. */
    bear: number[];
}

export const PROJECTION_MIN_CANDLES = 20;
export const PROJECTION_MAX_HORIZON = 96;

const round2 = (v: number): number => Math.round(v * 100) / 100;

/** ATR(14) as the chart computes it, or a plain average with few candles. 0 when there is none. */
export const averageTrueRange = (candles: ProjectionCandle[], period = 14): number =>
    atrOrMeanTrueRangeOf(candles.map(c => c.high), candles.map(c => c.low), candles.map(c => c.close), period) ?? 0;

export const projectPrices = (candles: ProjectionCandle[], horizonBars = 24): ProjectionPath => {
    if (candles.length < PROJECTION_MIN_CANDLES) {
        throw new Error(`project_future_price needs at least ${PROJECTION_MIN_CANDLES} candles (got ${candles.length})`);
    }
    const horizon = Math.min(Math.max(Math.round(horizonBars) || 24, 1), PROJECTION_MAX_HORIZON);
    const closes = candles.map(c => c.close);
    const lastClose = closes[closes.length - 1];
    const atr = averageTrueRange(candles);
    // The chart's EMA. With few candles, over as many as there are.
    const ema20 = emaSeries(closes, Math.min(20, closes.length)).filter((x): x is number => x !== null);
    const ema50 = lastOf(emaSeries(closes, Math.min(50, closes.length))) ?? lastClose;
    const gap = atr > 0 ? (ema20[ema20.length - 1] - ema50) / atr : 0;
    const trend: ProjectionTrend = gap > 0.1 ? 'up' : gap < -0.1 ? 'down' : 'range';
    // EMA20 slope over the last 5 bars, clamped so a stretched tape cannot
    // project a straight line to the moon.
    const lookback = Math.min(5, ema20.length - 1);
    const rawDrift = lookback > 0 ? (ema20[ema20.length - 1] - ema20[ema20.length - 1 - lookback]) / lookback : 0;
    const cap = atr > 0 ? atr * 0.5 : Math.abs(lastClose) * 0.005;
    const driftPerBar = Math.min(Math.max(rawDrift, -cap), cap);
    const base: number[] = [];
    const bull: number[] = [];
    const bear: number[] = [];
    for (let h = 1; h <= horizon; h += 1) {
        const center = lastClose + driftPerBar * h;
        const half = atr > 0 ? atr * Math.sqrt(h) : Math.abs(lastClose) * 0.005 * Math.sqrt(h);
        base.push(round2(center));
        bull.push(round2(center + half));
        bear.push(round2(Math.max(center - half, 0)));
    }
    return { lastClose: round2(lastClose), atr: round2(atr), driftPerBar: round2(driftPerBar), trend, horizon, base, bull, bear };
};

/** Compact machine-readable receipt: 5 checkpoints, never the full path. */
export const projectionToMarkdown = (symbol: string, interval: string, path: ProjectionPath): string => {
    const endBase = path.base[path.base.length - 1];
    const movePct = path.lastClose > 0 ? ((endBase / path.lastClose - 1) * 100).toFixed(2) : '0.00';
    const steps = [1, 2, 3, 4, 5]
        .map(i => Math.min(path.horizon, Math.round((path.horizon * i) / 5)))
        .filter((v, i, a) => a.indexOf(v) === i);
    const lines = [
        `PRICE PROJECTION ${symbol} ${interval} — last ${fmtPriceShort(path.lastClose)}, ATR ${fmtPriceShort(path.atr)}, trend ${path.trend}, drift ${path.driftPerBar >= 0 ? '+' : ''}${fmtPriceShort(path.driftPerBar)}/bar, horizon ${path.horizon} bars:`,
        ...steps.map(h => `+${h} bars: base ${fmtPriceShort(path.base[h - 1])} · bull ${fmtPriceShort(path.bull[h - 1])} · bear ${fmtPriceShort(path.bear[h - 1])}`),
        `Base end ${fmtPriceShort(endBase)} (${Number(movePct) >= 0 ? '+' : ''}${movePct}%) · bull end ${fmtPriceShort(path.bull[path.bull.length - 1])} · bear end ${fmtPriceShort(path.bear[path.bear.length - 1])}.`,
        'Deterministic ATR cone from recent candles, NOT a prediction — the wider the cone, the less certain the path. Quote it as possibilities, never as a forecast.',
    ];
    return lines.join('\n');
};
