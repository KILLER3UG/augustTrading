/** Is the price within ARMED_LEVEL_BPS of a level? The card then marks it once. */

/** 15 bps = 0.15% of price. */
export const ARMED_LEVEL_BPS = 15;

export const isLevelArmed = (
    level: number,
    mark: number | null | undefined,
    bps: number = ARMED_LEVEL_BPS,
): boolean => {
    if (typeof mark !== 'number' || !Number.isFinite(mark) || mark <= 0) return false;
    if (!Number.isFinite(level) || level <= 0) return false;
    // The epsilon keeps the band inclusive through float noise (0.15/100 = 15.0000000000006 bps).
    return (Math.abs(level - mark) / mark) * 10_000 <= bps + 1e-9;
};
