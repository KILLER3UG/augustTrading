/**
 * ValidationConstants.ts - the trade validation thresholds that are still read.
 *
 * Adjusting these makes the proposal gate stricter or more lenient without
 * modifying the validation logic.
 */

// =============================================================================
// RISK/REWARD THRESHOLDS
// =============================================================================

/**
 * The minimum planned R:R each confidence tier must clear.
 *
 * These are the gate's BAR, read by
 * `AccuracyValidationService.validateRiskReward` (which `proposalGate.ts` runs).
 *
 * The ratio being compared is the CANONICAL planned R:R (nearest take-profit
 * ÷ stop, `utils/riskReward`), so the bar is judged against the same number
 * the trader reads on the card.
 */
export const MIN_RATIO_BY_CONFIDENCE: Record<'High' | 'Medium' | 'Low' | 'Avoid', number> = {
    High: 2.0,
    Medium: 1.5,
    Low: 1.2,
    Avoid: 1.0,
};
