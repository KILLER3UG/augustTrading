/** Numbers on the trade card. Each is rounded here, to what a decision needs. */

/** Not a number. */
const DASH = '—';

const finiteOrDash = (value: number): string | null =>
    Number.isFinite(value) ? null : DASH;

/** One decimal from 100, up to three from 1, three figures below 1. Zeros at the end are dropped. */
export const formatProposalQty = (qty: number): string => {
    const dash = finiteOrDash(qty);
    if (dash) return dash;
    const abs = Math.abs(qty);
    if (abs >= 100) return String(Number(qty.toFixed(1)));
    if (abs >= 1) return String(Number(qty.toFixed(3)));
    // With three decimals 0.0666667 would become 0.067.
    return String(Number(qty.toPrecision(3)));
};

/** Such as `1.91R`. */
export const formatProposalR = (r: number): string => {
    const dash = finiteOrDash(r);
    if (dash) return dash;
    return `${r.toFixed(2)}R`;
};

/** Such as `36.4%`. */
export const formatProposalPct = (pct: number): string => {
    const dash = finiteOrDash(pct);
    if (dash) return dash;
    return `${pct.toFixed(1)}%`;
};

/** Such as `0.7x` or `10x`. */
export const formatProposalLeverage = (lev: number): string => {
    const dash = finiteOrDash(lev);
    if (dash) return dash;
    const rounded = Number(lev.toFixed(1));
    return `${rounded}x`;
};

/** Without cents from $100. */
export const formatProposalUsd = (usd: number): string => {
    const dash = finiteOrDash(usd);
    if (dash) return dash;
    return Math.abs(usd) >= 100 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
};

/** The risk/reward bar: one part risk and `rewardR` parts reward, together 100%. Without a reward it is all risk. */
export const riskRewardSplit = (rewardR: number): { riskPct: number; rewardPct: number } => {
    if (!Number.isFinite(rewardR) || rewardR <= 0) return { riskPct: 100, rewardPct: 0 };
    const riskPct = Math.round((1000 / (1 + rewardR))) / 10;
    return { riskPct, rewardPct: Math.round((100 - riskPct) * 10) / 10 };
};

/**
 * Such as `−$50.00 max risk` and `+$110 target reward`. Both come from the same risk. When it is unknown, the label
 * says so.
 */
export const formatRiskRewardLabels = (
    riskUsd: number | null | undefined,
    rewardR: number,
): { risk: string; reward: string } => {
    if (riskUsd == null || !Number.isFinite(riskUsd) || riskUsd <= 0) {
        return {
            risk: 'Risk budget unset',
            reward: Number.isFinite(rewardR) && rewardR > 0 ? `${formatProposalR(rewardR)} target reward` : 'No measurable reward',
        };
    }
    const reward = Number.isFinite(rewardR) && rewardR > 0 ? riskUsd * rewardR : null;
    return {
        risk: `−${formatProposalUsd(riskUsd)} max risk`,
        reward: reward !== null ? `+${formatProposalUsd(reward)} target reward` : 'No measurable reward',
    };
};
