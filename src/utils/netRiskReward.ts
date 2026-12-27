/**
 * What trading fees take from a result, in R (multiples of the planned risk). A round trip of 0.10% against a 1% stop
 * costs 0.10 R, which can use up the whole edge of a plan with a low ratio.
 * Stop distances are in percent (1 means 1%) and fees in basis points (5 means 0.05%). A cost that can't be worked out
 * is null, because 0 would mean a free trade. Slippage is not included, and every result says so.
 */

/** For each side. The owner chose this and the maker fee. */
export const FEE_TAKER_BPS = 5;

/** Not modeled. */
const SLIPPAGE_BPS = 0;

/** Shown with every figure after costs. */
const SLIPPAGE_NOT_MODELED_LABEL = 'slippage not modeled';

type CostUnknownReason =
    /** Missing, zero, negative or not a number. */
    | 'stop-distance'
    /** Missing or not a number. */
    | 'fee'
    /** Missing or not a number. */
    | 'gross-r';

interface RoundTripCostInput {
    /** For each side. Without it, the taker fee: a limit order can fill as a taker too. */
    feeBpsPerSide?: number;
    /** For the whole trade. A value here doesn't change `slippageModeled`. */
    slippageBps?: number;
    /** In percent of the price. */
    stopDistancePct: number;
}

interface RoundTripCost {
    /** Null when it can't be worked out. */
    costR: number | null;
    known: boolean;
    slippageModeled: false;
    unknown?: CostUnknownReason;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The skill ledger adds up many of these, so four decimals are kept. */
const round4 = (v: number): number => Math.round(v * 10000) / 10000;

/** The distance to the stop in percent of the price. 0 when a level is missing. */
export const stopDistancePercent = (entry: number, stopLoss: number): number => {
    if (!finite(entry) || !finite(stopLoss) || entry <= 0 || stopLoss <= 0) return 0;
    return (Math.abs(entry - stopLoss) / entry) * 100;
};

/** costR = (fee per side × 2 + slippage) / 10000 ÷ (stop distance / 100) */
export const roundTripCostR = (input: RoundTripCostInput): RoundTripCost => {
    const feeBpsPerSide = input.feeBpsPerSide ?? FEE_TAKER_BPS;
    const slippageBps = input.slippageBps ?? SLIPPAGE_BPS;

    if (!finite(input.stopDistancePct) || input.stopDistancePct <= 0) {
        return { costR: null, known: false, slippageModeled: false, unknown: 'stop-distance' };
    }
    if (!finite(feeBpsPerSide) || feeBpsPerSide < 0 || !finite(slippageBps) || slippageBps < 0) {
        return { costR: null, known: false, slippageModeled: false, unknown: 'fee' };
    }

    const stopDistanceFraction = input.stopDistancePct / 100;
    const costFraction = ((feeBpsPerSide * 2) + slippageBps) / 10000;
    return { costR: round4(costFraction / stopDistanceFraction), known: true, slippageModeled: false };
};

interface NetRiskRewardInput {
    /** Before costs. Negative for a loss. */
    grossR: number;
    /** In percent of the price. */
    stopDistancePct: number;
    /** Without it, the taker fee. */
    feeBpsPerSide?: number;
    slippageBps?: number;
}

interface NetRiskReward {
    grossR: number;
    /** After costs. Null when it can't be worked out. */
    netR: number | null;
    costR: number | null;
    known: boolean;
    slippageModeled: false;
    unknown?: CostUnknownReason;
    /** Says what the figure includes and that slippage is not in it. Empty when it is unknown. */
    label: string;
}

/** A loss pays fees too, so a -1 R loss with 0.1 R of costs is -1.1. */
export const netRiskReward = (input: NetRiskRewardInput): NetRiskReward => {
    if (!finite(input.grossR)) {
        return {
            grossR: 0, netR: null, costR: null, known: false,
            slippageModeled: false, unknown: 'gross-r', label: '',
        };
    }
    const cost = roundTripCostR({
        feeBpsPerSide: input.feeBpsPerSide,
        slippageBps: input.slippageBps,
        stopDistancePct: input.stopDistancePct,
    });
    if (!cost.known) {
        return {
            grossR: input.grossR, netR: null, costR: null, known: false,
            slippageModeled: false, unknown: cost.unknown, label: '',
        };
    }
    const feeBpsPerSide = input.feeBpsPerSide ?? FEE_TAKER_BPS;
    const roundTripBps = (feeBpsPerSide * 2) + (input.slippageBps ?? SLIPPAGE_BPS);
    return {
        grossR: input.grossR,
        netR: round4(input.grossR - (cost.costR as number)),
        costR: cost.costR,
        known: true,
        slippageModeled: false,
        label: `net of ${roundTripBps} bps round trip (${feeBpsPerSide} bps/side) · ${SLIPPAGE_NOT_MODELED_LABEL}`,
    };
};

/**
 * The win rate at which a plan neither wins nor loses after costs, 0 to 100. With ratio r and cost c in R: (1 + c) / (1
 * + r). Null when it can't be worked out.
 */
export const breakEvenWinRate = (input: {
    rewardRatio: number;
    costR: number | null;
}): number | null => {
    if (!finite(input.rewardRatio) || input.rewardRatio <= -1) return null;
    // An unknown cost counts as none, so the result is then the lowest possible win rate.
    const cost = input.costR === null || !finite(input.costR) ? 0 : input.costR;
    const win = (1 + cost) / (1 + input.rewardRatio);
    if (!finite(win)) return null;
    return round4(win * 100);
};

interface NetEdgeInput {
    /** 0 to 1. */
    winProbability: number;
    rewardRatio: number;
    /** In percent of the price. */
    stopDistancePct: number;
    feeBpsPerSide?: number;
    slippageBps?: number;
}

interface NetEdge {
    netEdgeR: number | null;
    netWinR: number | null;
    /** Negative. */
    netLossR: number | null;
    costR: number | null;
    known: boolean;
    slippageModeled: false;
    unknown?: CostUnknownReason;
    /** The sum in one line, for the card. */
    label: string;
}

/**
 * What a plan makes on average at its own win chance p, in R: p × (ratio − cost) + (1 − p) × (−1 − cost). A 45% plan
 * with a ratio of 1.1 loses money after costs. A loss counts as exactly 1 R.
 */
export const netEdgeR = (input: NetEdgeInput): NetEdge => {
    if (!finite(input.winProbability) || input.winProbability < 0 || input.winProbability > 1) {
        return {
            netEdgeR: null, netWinR: null, netLossR: null, costR: null,
            known: false, slippageModeled: false, unknown: 'gross-r', label: '',
        };
    }
    if (!finite(input.rewardRatio)) {
        return {
            netEdgeR: null, netWinR: null, netLossR: null, costR: null,
            known: false, slippageModeled: false, unknown: 'gross-r', label: '',
        };
    }
    const cost = roundTripCostR({
        feeBpsPerSide: input.feeBpsPerSide,
        slippageBps: input.slippageBps,
        stopDistancePct: input.stopDistancePct,
    });
    if (!cost.known || cost.costR === null) {
        return {
            netEdgeR: null, netWinR: null, netLossR: null, costR: null,
            known: false, slippageModeled: false, unknown: cost.unknown, label: '',
        };
    }
    const netWinR = round4(input.rewardRatio - cost.costR);
    const netLossR = round4(-1 - cost.costR);
    const netEdge = round4(
        input.winProbability * netWinR + (1 - input.winProbability) * netLossR,
    );
    const roundTripBps = ((input.feeBpsPerSide ?? FEE_TAKER_BPS) * 2) + (input.slippageBps ?? SLIPPAGE_BPS);
    return {
        netEdgeR: netEdge,
        netWinR,
        netLossR,
        costR: cost.costR,
        known: true,
        slippageModeled: false,
        label: `${(input.winProbability * 100).toFixed(0)}% × ${netWinR.toFixed(2)}R + ${((1 - input.winProbability) * 100).toFixed(0)}% × ${netLossR.toFixed(2)}R = ${netEdge.toFixed(2)}R net of ${roundTripBps} bps (${SLIPPAGE_NOT_MODELED_LABEL})`,
    };
};
