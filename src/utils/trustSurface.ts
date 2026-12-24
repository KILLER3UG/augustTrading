/**
 * trustSurface — rendered-side trust helpers.
 *
 * Pure functions, no side effects: the deterministic math the trust research
 * says a human-command harness must show (funding carry relative to the
 * verdict, and the standing advice framing on share/export copy).
 */

// ─── Funding carry-cost ──────────────────────────────────────────────


/**
 * Verdict-relative funding framing. Binance funding is the rate paid at each
 * settlement (every 8, 4 or 1 hours, by coin), where a
 * POSITIVE value means longs pay shorts; the carry flips with the position.
 * The panel already shows the raw rate — what was missing is "what does
 * holding THIS direction cost me", which changes the target horizon.
 */

/** Direction-agnostic carry note for the debate snapshot (the verdict isn't
 *  known yet, so both sides are stated). `null`/undefined (fetch outage)
 *  yields '' — the snapshot's funding table cell already discloses the gap. */
export const fundingCarrySnapshotLine = (fundingRate: number | null | undefined): string => {
    if (typeof fundingRate !== 'number' || !Number.isFinite(fundingRate)) return '';
    const pct = fundingRate * 100;
    if (pct === 0) return 'Funding 0.0000% per settlement — no carry either way.';
    return `Funding ${pct >= 0 ? '+' : ''}${pct.toFixed(4)}% per settlement — ${pct > 0 ? 'longs pay / shorts receive' : 'shorts pay / longs receive'}; grade a multi-hour hold with carry in mind.`;
};

/** The standing framing line appended to share/export copy. */
