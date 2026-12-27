/**
 * Is a candle possible? Every way of loading candles checks this. An impossible one, with a high below its open or a
 * negative price, is dropped and reported, because results worked out from it would be wrong.
 */

interface CandleShape {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
}

const positive = (n: number): boolean => Number.isFinite(n) && n > 0;

/** All values are above zero, and high and low enclose open and close. */
const isCoherentCandle = (c: CandleShape): boolean =>
    Number.isFinite(c.time)
    && positive(c.open) && positive(c.high) && positive(c.low) && positive(c.close)
    && c.high >= c.low
    && c.high >= c.open && c.high >= c.close
    && c.low <= c.open && c.low <= c.close;

/**
 * The good candles and how many were dropped. The caller writes the warning. If none is left, treat it as a failed
 * load, not as an empty market.
 */
export const coerceCandles = <T extends CandleShape>(rows: readonly T[]): { kept: T[]; dropped: number } => {
    const kept = rows.filter(isCoherentCandle);
    return { kept, dropped: rows.length - kept.length };
};
