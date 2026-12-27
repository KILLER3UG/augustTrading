/**
 * The state of the market, in two separate answers:
 * - direction: trend, range, or neutral when it is not clear (ADX(14) and how direct the move is).
 * - volatility: compressed, normal or high, compared with the recent past (ATR(14) and Bollinger width).
 * `dwell` is how many candles the direction has lasted, and `regime_id` names the state for statistics.
 */

import type { Kline } from '../../types/message';
import { atrSeries as chartAtrSeries, bollingerSeries, denseSeries } from '../trade/chartIndicators';

export interface RegimeRead {
    /** Stable, taggable id: `<state>:<vol>:<barsUsed>`. */
    regimeId: string;
    direction: 'trend' | 'range' | 'neutral';
    directionStrength: number;
    efficiency: number;
    volatility: 'compressed' | 'normal' | 'high';
    atrPercentile: number | null;
    bbwPercentile: number | null;
    /** Bars since the direction classification last changed. */
    dwell: number;
    /** The declared thresholds — visible in output so a reader can audit. */
    thresholds: { adxTrend: number; adxRange: number; efficiencyConfirm: number; volHigh: number; volCompressed: number };
    barsUsed: number;
}

const r4 = (v: number): number => Math.round(v * 10000) / 10000;

/** ATR without the empty values at the start. */
export const atrSeries = (candles: Kline[], period = 14): number[] => {
    if (candles.length < period + 1) return [];
    return denseSeries(chartAtrSeries(
        candles.map(c => c.high),
        candles.map(c => c.low),
        candles.map(c => c.close),
        period,
    ));
};

interface AdxParts {
    adx: number[];
    plusDI: number[];
    minusDI: number[];
}

/** Wilder ADX, +DI and -DI series — the ONE ADX arithmetic in the app. */
const adxParts = (candles: Kline[], period: number): AdxParts => {
    if (candles.length < period * 2) return { adx: [], plusDI: [], minusDI: [] };
    const plusDM: number[] = [];
    const minusDM: number[] = [];
    const trs: number[] = [];
    for (let i = 1; i < candles.length; i++) {
        const c = candles[i];
        const p = candles[i - 1];
        const up = c.high - p.high;
        const down = p.low - c.low;
        plusDM.push(up > down && up > 0 ? up : 0);
        minusDM.push(down > up && down > 0 ? down : 0);
        trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
    }
    const smooth = (xs: number[]): number[] => {
        const out: number[] = [];
        let acc = xs.slice(0, period).reduce((s, x) => s + x, 0);
        out.push(acc);
        for (let i = period; i < xs.length; i++) {
            acc = acc - acc / period + xs[i];
            out.push(acc);
        }
        return out;
    };
    const strP = smooth(plusDM);
    const strM = smooth(minusDM);
    const strTr = smooth(trs);
    const plusDI: number[] = [];
    const minusDI: number[] = [];
    const dxs: number[] = [];
    for (let i = 0; i < strP.length; i++) {
        if (strTr[i] <= 0) {
            plusDI.push(0);
            minusDI.push(0);
            dxs.push(0);
            continue;
        }
        const diP = (100 * strP[i]) / strTr[i];
        const diM = (100 * strM[i]) / strTr[i];
        plusDI.push(diP);
        minusDI.push(diM);
        const sum = diP + diM;
        dxs.push(sum > 0 ? (100 * Math.abs(diP - diM)) / sum : 0);
    }
    // Wilder smooth the DX into ADX.
    const adx: number[] = [];
    if (dxs.length >= period) {
        let acc = dxs.slice(0, period).reduce((s, x) => s + x, 0) / period;
        adx.push(acc);
        for (let i = period; i < dxs.length; i++) {
            acc = (acc * (period - 1) + dxs[i]) / period;
            adx.push(acc);
        }
    }
    return { adx, plusDI, minusDI };
};

const lastValue = (xs: readonly number[]): number | null =>
    xs.length > 0 ? xs[xs.length - 1] : null;

/** Wilder ADX series aligned with the tail of `candles`. */
export const adxSeries = (candles: Kline[], period = 14): number[] =>
    candles.length < period * 2 + 1 ? [] : adxParts(candles, period).adx;

export interface AdxRead {
    adx: number;
    plusDI: number;
    minusDI: number;
}

/** The newest ADX, +DI and −DI. `null` with too few candles; never pretend it is 25. */
export const adxRead = (candles: Kline[], period = 14): AdxRead | null => {
    if (candles.length < period * 2) return null;
    const parts = adxParts(candles, period);
    const adx = lastValue(parts.adx);
    const plusDI = lastValue(parts.plusDI);
    const minusDI = lastValue(parts.minusDI);
    return adx === null || plusDI === null || minusDI === null ? null : { adx, plusDI, minusDI };
};

/** Kaufman efficiency ratio: net move ÷ sum of moves, over `n` bars. */
export const efficiencyRatio = (closes: number[], n = 10): number | null => {
    if (closes.length < n + 1) return null;
    const tail = closes.slice(-(n + 1));
    const net = Math.abs(tail[tail.length - 1] - tail[0]);
    let path = 0;
    for (let i = 1; i < tail.length; i++) path += Math.abs(tail[i] - tail[i - 1]);
    return path > 0 ? net / path : 0;
};

const percentileOf = (value: number, history: number[]): number | null => {
    if (history.length < 20) return null;
    const below = history.filter(v => v <= value).length;
    return Math.round((below / history.length) * 100);
};

/** Bollinger width, (upper − lower) / middle, with SMA20 and 2 standard deviations. */
export const bbwSeries = (candles: Kline[], period = 20): number[] => {
    const bands = bollingerSeries(candles.map(c => c.close), period, 2);
    const out: number[] = [];
    for (let i = period - 1; i < candles.length; i++) {
        const mid = bands.mid[i];
        const upper = bands.upper[i];
        const lower = bands.lower[i];
        if (mid !== null && upper !== null && lower !== null && mid > 0) out.push((upper - lower) / mid);
    }
    return out;
};

/** The state for one timeframe. Pass closed candles only, at least 80, better 120. */
export const regimeRead = (
    candles: Kline[],
    options: { adxTrend?: number; adxRange?: number; efficiencyConfirm?: number; volHigh?: number; volCompressed?: number } = {},
): RegimeRead | null => {
    if (candles.length < 80) return null;
    const adxTrend = options.adxTrend ?? 25;
    const adxRange = options.adxRange ?? 20;
    const efficiencyConfirm = options.efficiencyConfirm ?? 0.35;
    const volHigh = options.volHigh ?? 80;
    const volCompressed = options.volCompressed ?? 20;

    const closes = candles.map(c => c.close);
    const adx = adxSeries(candles);
    const lastAdx = adx.length ? adx[adx.length - 1] : null;
    const eff = efficiencyRatio(closes);
    if (lastAdx === null || eff === null) return null;

    // A trend needs both measures. A range needs a low ADX. Everything between is neutral.
    let direction: RegimeRead['direction'];
    if (lastAdx >= adxTrend && eff >= efficiencyConfirm) direction = 'trend';
    else if (lastAdx <= adxRange) direction = 'range';
    else direction = 'neutral';

    // Goes back candle by candle with the same ADX series. Index k belongs to candle L − adx.length + k.
    const atrs = atrSeries(candles);
    const adxOffset = candles.length - adx.length;
    const classifyAt = (i: number): RegimeRead['direction'] | null => {
        const k = i - adxOffset;
        if (k < 0) return null;
        const a = adx[k];
        const e = efficiencyRatio(closes.slice(0, i + 1));
        if (e === null) return null;
        return a >= adxTrend && e >= efficiencyConfirm ? 'trend'
            : a <= adxRange ? 'range' : 'neutral';
    };
    let dwell = 0;
    for (let i = candles.length - 1; i >= adxOffset; i--) {
        const d = classifyAt(i);
        if (d === null || d !== direction) break;
        dwell += 1;
        if (dwell > 500) break;
    }

    // Where the newest ATR and width are among the earlier ones, in percent.
    const lastAtr = atrs.length ? atrs[atrs.length - 1] : null;
    const atrPct = lastAtr === null ? null : percentileOf(lastAtr, atrs.slice(0, -1));
    const bbws = bbwSeries(candles);
    const lastBbw = bbws.length ? bbws[bbws.length - 1] : null;
    const bbwPct = lastBbw === null ? null : percentileOf(lastBbw, bbws.slice(0, -1));

    let volatility: RegimeRead['volatility'] = 'normal';
    const highPct = Math.max(atrPct ?? 50, bbwPct ?? 50);
    const lowPct = Math.min(atrPct ?? 50, bbwPct ?? 50);
    if (highPct >= volHigh) volatility = 'high';
    else if (lowPct <= volCompressed) volatility = 'compressed';

    return {
        regimeId: `${direction}:${volatility}:${candles.length}`,
        direction,
        directionStrength: r4(lastAdx),
        efficiency: r4(eff),
        volatility,
        atrPercentile: atrPct,
        bbwPercentile: bbwPct,
        dwell,
        thresholds: { adxTrend, adxRange, efficiencyConfirm, volHigh, volCompressed },
        barsUsed: candles.length,
    };
};

// --- helpers kept for the trade_math tool (ATR sizing) -------------------

/** The current ATR(14) value, or null when there is not enough history. */
export const currentAtr = (candles: Kline[], period = 14): number | null => {
    const s = atrSeries(candles, period);
    return s.length ? s[s.length - 1] : null;
};
