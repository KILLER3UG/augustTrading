/**
 * The one place for indicator series: the chart, the tools, the prompts, the scanner and the signals all use it. Need
 * another shape? Wrap a series (`nanSeries`, `denseSeries`, `lastOf`), don't write a second one. `check:contracts`
 * holds these rules:
 * - One entry per candle, `null` until there is enough data. Never an array that starts later.
 * - EMA starts with the average of the first `period` values, at candle `period-1`.
 * - RSI and ATR use Wilder's smoothing and start at candle `period`.
 * - Bollinger uses the population standard deviation and starts at `period-1`.
 * - A value only uses candles up to its own.
 * - Never NaN; bad input gives `null`.
 */

export type Series = (number | null)[];

/** SMA, bar-aligned: `null` until bar `period-1`. */
export const smaSeries = (values: number[], period: number): Series => {
    const out: Series = new Array(values.length).fill(null);
    if (period <= 0) return out;
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
        sum += values[i];
        if (i >= period) sum -= values[i - period];
        if (i >= period - 1) out[i] = sum / period;
    }
    return out;
};

/** EMA, bar-aligned: SMA seed of the first `period` values, `null` until `period-1`. */
export const emaSeries = (values: number[], period: number): Series => {
    const out: Series = new Array(values.length).fill(null);
    if (period <= 0 || values.length < period) return out;
    let prev = 0;
    for (let i = 0; i < period; i += 1) prev += values[i];
    prev /= period;
    out[period - 1] = prev;
    const k = 2 / (period + 1);
    for (let i = period; i < values.length; i += 1) {
        prev = values[i] * k + prev * (1 - k);
        out[i] = prev;
    }
    return out;
};

/** RSI (Wilder), bar-aligned: `null` until bar `period`. */
export const rsiSeries = (closes: number[], period = 14): Series => {
    const out: Series = new Array(closes.length).fill(null);
    if (period <= 0 || closes.length <= period) return out;
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= period; i += 1) {
        const d = closes[i] - closes[i - 1];
        if (d >= 0) gain += d; else loss -= d;
    }
    gain /= period;
    loss /= period;
    out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    for (let i = period + 1; i < closes.length; i += 1) {
        const d = closes[i] - closes[i - 1];
        gain = (gain * (period - 1) + Math.max(d, 0)) / period;
        loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
        out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
    return out;
};

/** The largest of high − low, |high − previous close| and |low − previous close|. The first candle has only high − low. */
export const trueRangeSeries = (highs: number[], lows: number[], closes: number[]): number[] =>
    closes.map((_, i) => (i <= 0
        ? highs[0] - lows[0]
        : Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]))));

/** ATR after Wilder, `null` until candle `period`. */
export const atrSeries = (
    highs: number[],
    lows: number[],
    closes: number[],
    period = 14,
): Series => {
    const out: Series = new Array(closes.length).fill(null);
    if (period <= 0 || closes.length <= period) return out;
    const tr = trueRangeSeries(highs, lows, closes);
    let prev = 0;
    for (let i = 1; i <= period; i += 1) prev += tr[i];
    prev /= period;
    out[period] = prev;
    for (let i = period + 1; i < closes.length; i += 1) {
        prev = (prev * (period - 1) + tr[i]) / period;
        out[i] = prev;
    }
    return out;
};

/** ATR as a single last value — the legend's read. */
export const atrOf = (highs: number[], lows: number[], closes: number[], period = 14): number | null =>
    lastOf(atrSeries(highs, lows, closes, period));

/**
 * ATR that also works with few candles: the average range when there aren't more than `period`. With exactly `period +
 * 1` both give the same value. `null` with fewer than 2 candles, or when the result isn't a number above zero.
 */
export const atrOrMeanTrueRangeOf = (
    highs: number[],
    lows: number[],
    closes: number[],
    period = 14,
): number | null => {
    const n = closes.length;
    if (n < 2) return null;
    let value: number | null;
    if (n > period) {
        value = lastOf(atrSeries(highs, lows, closes, period));
    } else {
        let sum = 0;
        for (let i = 1; i < n; i += 1) {
            sum += Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
        }
        value = sum / (n - 1);
    }
    return value !== null && Number.isFinite(value) && value > 0 ? value : null;
};

export interface BollingerSeries {
    mid: Series;
    upper: Series;
    lower: Series;
}

/** Rolling standard deviation (population), `null` until candle `period-1`. */
export const stdevSeries = (values: number[], period: number): Series => {
    const mid = smaSeries(values, period);
    const out: Series = new Array(values.length).fill(null);
    for (let i = period - 1; i < values.length; i += 1) {
        const centre = mid[i];
        if (centre === null) continue;
        let acc = 0;
        for (let j = i - period + 1; j <= i; j += 1) acc += (values[j] - centre) ** 2;
        out[i] = Math.sqrt(acc / period);
    }
    return out;
};

/** Bollinger Bands: SMA(period) ± mult × population SD, bar-aligned. */
export const bollingerSeries = (closes: number[], period = 20, mult = 2): BollingerSeries => {
    const mid = smaSeries(closes, period);
    const sd = stdevSeries(closes, period);
    const upper: Series = mid.map((m, i) => (m !== null && sd[i] !== null ? m + mult * (sd[i] as number) : null));
    const lower: Series = mid.map((m, i) => (m !== null && sd[i] !== null ? m - mult * (sd[i] as number) : null));
    return { mid, upper, lower };
};

export interface MacdSeries {
    macd: Series;
    signal: Series;
    histogram: Series;
}

/** MACD(12, 26, 9): EMA(fast) − EMA(slow), signal = EMA of that, bar-aligned. */
export const macdSeries = (closes: number[], fast = 12, slow = 26, signal = 9): MacdSeries => {
    const fastSeries = emaSeries(closes, fast);
    const slowSeries = emaSeries(closes, slow);
    const macd: Series = closes.map((_, i) => (
        fastSeries[i] !== null && slowSeries[i] !== null ? (fastSeries[i] as number) - (slowSeries[i] as number) : null
    ));
    // The signal line needs `signal` values of the MACD, so it starts at `slow - 1 + signal - 1`.
    const first = slow - 1;
    const sig: Series = new Array(closes.length).fill(null);
    if (closes.length >= first + signal) {
        let prev = 0;
        for (let i = first; i < first + signal; i += 1) prev += macd[i] as number;
        prev /= signal;
        sig[first + signal - 1] = prev;
        const k = 2 / (signal + 1);
        for (let i = first + signal; i < closes.length; i += 1) {
            prev = (macd[i] as number) * k + prev * (1 - k);
            sig[i] = prev;
        }
    }
    const histogram: Series = closes.map((_, i) => (
        macd[i] !== null && sig[i] !== null ? (macd[i] as number) - (sig[i] as number) : null
    ));
    return { macd, signal: sig, histogram };
};

/**
 * EMA of a series that may begin with `null`. It starts from the first `period` real values, so an EMA of an EMA starts
 * correctly.
 */
export const emaFromSeries = (series: readonly (number | null)[], period: number): Series => {
    const out: Series = new Array(series.length).fill(null);
    const first = series.findIndex(v => v !== null);
    if (period <= 0 || first < 0 || series.length - first < period) return out;
    let prev = 0;
    for (let i = first; i < first + period; i += 1) prev += series[i] as number;
    prev /= period;
    out[first + period - 1] = prev;
    const k = 2 / (period + 1);
    for (let i = first + period; i < series.length; i += 1) {
        prev = (series[i] as number) * k + prev * (1 - k);
        out[i] = prev;
    }
    return out;
};

export interface TsiSeries {
    tsi: Series;
    signal: Series;
}

/**
 * True Strength Index as on OKX (25, 13, 13), with its signal line. The library has none, so there is nothing to
 * compare it with.
 */
export const tsiSeries = (closes: number[], long = 25, short = 13, signal = 13): TsiSeries => {
    const momentum = closes.map((c, i) => (i === 0 ? 0 : c - closes[i - 1]));
    const doubleSmooth = (values: number[]): Series => emaFromSeries(emaFromSeries(values, long), short);
    const smoothed = doubleSmooth(momentum);
    const smoothedAbs = doubleSmooth(momentum.map(m => Math.abs(m)));
    const tsi: Series = closes.map((_, i) => {
        const s = smoothed[i];
        const a = smoothedAbs[i];
        if (s === null || a === null || a === 0) return null;
        return 100 * (s / a);
    });
    const signalLine = emaFromSeries(tsi, signal);
    return { tsi, signal: signalLine };
};

/** Warm-up nulls dropped: the dense series a consumer indexes from its first value. */
export const denseSeries = (series: Series): number[] =>
    series.filter((v): v is number => v !== null);

/** Bar-aligned with the warm-up kept as NaN: for consumers that compare numerically. */
export const nanSeries = (series: Series): number[] =>
    series.map(v => v ?? NaN);

/** The last non-null value of a series, or null. What a legend prints. */
export const lastOf = (series: Series): number | null => {
    for (let i = series.length - 1; i >= 0; i -= 1) {
        if (series[i] !== null) return series[i] as number;
    }
    return null;
};

// VWAP

export interface VwapCandle {
    time: number;
    high: number;
    low: number;
    close: number;
    /** A candle without volume gets `null` and doesn't change the average. */
    volume?: number;
}

/**
 * VWAP per candle from (high + low + close) / 3. Without `anchorTime` it starts again every UTC day, as on OKX. With
 * it, everything before is `null` and it runs from there.
 */
export const vwapSeries = (candles: readonly VwapCandle[], anchorTime: number | null = null): Series => {
    const out: Series = new Array(candles.length).fill(null);
    const UTC_DAY_MS = 86_400_000;
    let cumPV = 0;
    let cumV = 0;
    let currentDay: number | null = null;
    let anchored = anchorTime === null;
    for (let i = 0; i < candles.length; i += 1) {
        const c = candles[i];
        if (anchorTime !== null) {
            if (!anchored) {
                if (c.time < anchorTime) continue; // before the anchor: no value
                anchored = true; // the anchor bar itself is the first accumulated
            }
        } else {
            const day = Math.floor(c.time * 1000 / UTC_DAY_MS);
            if (day !== currentDay) {
                currentDay = day;
                cumPV = 0;
                cumV = 0;
            }
        }
        const vol = typeof c.volume === 'number' && Number.isFinite(c.volume) && c.volume > 0 ? c.volume : null;
        if (vol === null) continue; // carry the cumulative; this bar has no VWAP
        const typical = (c.high + c.low + c.close) / 3;
        cumPV += typical * vol;
        cumV += vol;
        out[i] = cumV > 0 ? cumPV / cumV : null;
    }
    return out;
};

export interface VwapWindowRead {
    vwap: number;
    /** Standard deviation around the VWAP, weighted by volume. The bands are vwap ± k × sd. */
    sd: number;
    volume: number;
}

/**
 * VWAP and deviation over exactly these candles; the same as the last value of `vwapSeries` from the first candle on.
 * The deviation takes a second pass, because the shorter formula loses its precision at Bitcoin's prices. `null`
 * without volume.
 */
export const vwapWindowOf = (
    candles: readonly Pick<VwapCandle, 'high' | 'low' | 'close' | 'volume'>[],
): VwapWindowRead | null => {
    let pv = 0;
    let vol = 0;
    for (const c of candles) {
        const v = typeof c.volume === 'number' && Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0;
        if (v === 0) continue;
        pv += ((c.high + c.low + c.close) / 3) * v;
        vol += v;
    }
    if (!(vol > 0) || !Number.isFinite(pv)) return null;
    const vwap = pv / vol;
    let acc = 0;
    for (const c of candles) {
        const v = typeof c.volume === 'number' && Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0;
        if (v === 0) continue;
        const d = (c.high + c.low + c.close) / 3 - vwap;
        acc += v * d * d;
    }
    return { vwap, sd: Math.sqrt(acc / vol), volume: vol };
};
