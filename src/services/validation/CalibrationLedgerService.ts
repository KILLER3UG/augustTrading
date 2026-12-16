/**
 * CalibrationLedgerService — the trust ledger .
 *
 * "When the verdict says 70%+, it hits X% of the time over N trades." The
 * aggregation is client-side over the closed journal rows: predicted vs
 * realized hit rate by grade (A–F) and confidence band, per-moderator
 * attribution, and the Brier score (mean squared error of the declared
 * probability against the realized outcome — lower is better, 0.25 is the
 * coin-flip baseline).
 *
 * Deterministic, no LLM. Trades missing a declared probability are counted
 * in the win-rate rows but excluded from Brier — an absent number must not
 * become a fabricated 50%.
 */









/**
 * The plain-language framing the research calls for — frequency format beats
 * raw probability for calibrated reliance. Empty when the journal is too
 * thin to say anything honest.
 */

/** Brier quality bucket for display coloring — coin flip is 0.25. */
export const brierQuality = (brier: number | null): 'good' | 'fair' | 'poor' | 'none' => {
    if (brier === null) return 'none';
    if (brier < 0.15) return 'good';
    if (brier <= 0.25) return 'fair';
    return 'poor';
};
