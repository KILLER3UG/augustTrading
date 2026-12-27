/** What funding costs, as text. */

// The cost of funding

/**
 * What holding this direction costs. Funding is paid every 8, 4 or 1 hours, by coin; when it is above zero, longs pay
 * shorts.
 */

/** For both directions, when none is chosen yet. '' when funding isn't known. */
export const fundingCarrySnapshotLine = (fundingRate: number | null | undefined): string => {
    if (typeof fundingRate !== 'number' || !Number.isFinite(fundingRate)) return '';
    const pct = fundingRate * 100;
    if (pct === 0) return 'Funding 0.0000% per settlement — no carry either way.';
    return `Funding ${pct >= 0 ? '+' : ''}${pct.toFixed(4)}% per settlement — ${pct > 0 ? 'longs pay / shorts receive' : 'shorts pay / longs receive'}; grade a multi-hour hold with carry in mind.`;
};

/** The standing framing line appended to share/export copy. */
