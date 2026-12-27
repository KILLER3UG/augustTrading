/** From which percentage a confidence is High or Medium. Prompt and code both use this. Below Medium is Low. */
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
