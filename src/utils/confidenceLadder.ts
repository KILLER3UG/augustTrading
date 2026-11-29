/**
 * confidenceLadder - the ONE probability ladder.
 *
 * The harness contract prompt and the AI-boundary schema both derive their
 * High/Medium cut-offs here, so a model told "High ≥ 70" can never be parsed
 * as High only at 80. Low stays the residual band below Medium.
 */
export const CONFIDENCE_LADDER = {
    high: 70,
    medium: 55,
    low: 40,
} as const;

export const probabilityToConfidence = (
    probability: number,
): 'High' | 'Medium' | 'Low' =>
    probability >= CONFIDENCE_LADDER.high
        ? 'High'
        : probability >= CONFIDENCE_LADDER.medium
            ? 'Medium'
            : 'Low';
