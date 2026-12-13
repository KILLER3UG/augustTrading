/**
 * trustSurface — rendered-side trust helpers.
 *
 * Pure functions, no side effects: the deterministic math the trust research
 * says a human-command harness must show (funding carry relative to the
 * verdict, and the standing advice framing on share/export copy).
 */

// ─── Funding carry-cost ──────────────────────────────────────────────

export interface FundingCarry {
    /** Signed cost to THIS position per 8h funding interval, percent of
     *  notional. Positive = the position pays; negative = it receives. */
    costPctPer8h: number;
    /** Card line; empty when funding is unknown or the direction is neutral. */
    line: string;
}

/**
 * Verdict-relative funding framing. Binance funding is the 8h rate where a
 * POSITIVE value means longs pay shorts; the carry flips with the position.
 * The panel already shows the raw rate — what was missing is "what does
 * holding THIS direction cost me", which changes the target horizon.
 */
export const fundingCarryCost = (
    direction: string | undefined,
    fundingRate: number | undefined,
): FundingCarry => {
    if (typeof fundingRate !== 'number' || !Number.isFinite(fundingRate) || fundingRate === 0) {
        return { costPctPer8h: 0, line: '' };
    }
    if (direction !== 'Long' && direction !== 'Short') {
        return { costPctPer8h: 0, line: '' };
    }
    const costPctPer8h = direction === 'Long' ? fundingRate * 100 : -fundingRate * 100;
    const abs = Math.abs(costPctPer8h);
    const verb = costPctPer8h > 0 ? 'pays' : 'receives';
    const perDay = abs * 3; // three 8h intervals
    const line = `Funding carry: this ${direction.toLowerCase()} ${verb} ~${abs.toFixed(4)}%/8h (~${perDay.toFixed(3)}%/day) — carry compounds over the hold horizon`;
    return { costPctPer8h, line };
};

/** Direction-agnostic carry note for the debate snapshot (the verdict isn't
 *  known yet, so both sides are stated). `null`/undefined (fetch outage)
 *  yields '' — the snapshot's funding table cell already discloses the gap. */
export const fundingCarrySnapshotLine = (fundingRate: number | null | undefined): string => {
    if (typeof fundingRate !== 'number' || !Number.isFinite(fundingRate)) return '';
    const pct = fundingRate * 100;
    if (pct === 0) return 'Funding 0.0000%/8h — no carry either way.';
    return `Funding ${pct >= 0 ? '+' : ''}${pct.toFixed(4)}%/8h — ${pct > 0 ? 'longs pay / shorts receive' : 'shorts pay / longs receive'}; grade a multi-hour hold with carry in mind.`;
};

/** The standing framing line appended to share/export copy. */
export const FINANCIAL_ADVICE_DISCLAIMER = 'Analysis, not financial advice — probabilistic read of one setup; the market can disagree.';
