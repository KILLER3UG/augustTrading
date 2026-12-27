export type UtcSessionBucket = 'Asia' | 'London' | 'NewYork' | 'Late';

/** The trading session a moment falls in, by its UTC hour. */
export const classifyUtcSession = (epochMs: number): UtcSessionBucket => {
    const h = new Date(epochMs).getUTCHours();
    if (h < 7) return 'Asia';
    if (h < 13) return 'London';
    if (h < 20) return 'NewYork';
    return 'Late';
};
