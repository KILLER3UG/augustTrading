/** Rounding for prices. */

/** Four significant digits and never fewer than two decimals, so levels on a coin at 0.012 stay apart. */
export const roundPrice = (v: number, sigDigits = 4): number => {
    if (!Number.isFinite(v) || v === 0) return 0;
    const magnitude = Math.floor(Math.log10(Math.abs(v)));
    const decimals = Math.min(12, Math.max(2, sigDigits - 1 - magnitude));
    return Number(v.toFixed(decimals));
};
