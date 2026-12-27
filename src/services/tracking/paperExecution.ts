/**
 * How simulated trades are filled and charged, and how they are kept apart from real ones. No order leaves the
 * app here. Statistics count real trades only, unless the caller asks for simulated ones.
 */

export interface PaperFillAssumptions {
    /** Fee per side in basis points (5 = 0.05%). */
    feeBps: number;
    /** Full bid-ask spread in basis points. A market fill pays half of it. */
    spreadBps: number;
    /** Slippage against the trader, in basis points. */
    slippageBps: number;
    /** A bar that opens past the stop or the entry fills at its open. */
    gapFillMode: 'gap_open';
}

export const DEFAULT_PAPER_FILL_ASSUMPTIONS: PaperFillAssumptions = {
    feeBps: 5,
    spreadBps: 4,
    slippageBps: 3,
    gapFillMode: 'gap_open',
};

export type SimulationStatsMode = 'real' | 'simulated' | 'all';

/** For a line that already starts with "Simulated". */
export const PAPER_EXECUTION_SCOPE = 'nothing executed on any exchange';
export const PAPER_EXECUTION_RECEIPT = `Simulated — ${PAPER_EXECUTION_SCOPE}.`;

export interface PaperFillResult {
    fillPrice: number;
    referencePrice: number;
    gapAdjusted: boolean;
    feeBps: number;
    spreadBps: number;
    slippageBps: number;
    /** Fee, half the spread and slippage for one side, in basis points. */
    costBpsOneWay: number;
    summary: string;
}

const roundPrice = (n: number): number => {
    if (!Number.isFinite(n)) return 0;
    if (Math.abs(n) >= 100) return Math.round(n * 100) / 100;
    if (Math.abs(n) >= 1) return Math.round(n * 10_000) / 10_000;
    return Number(n.toPrecision(6));
};

const roundR = (n: number): number => Math.round(n * 100) / 100;

export const normalizePaperFillAssumptions = (
    input?: Partial<PaperFillAssumptions> | null,
): PaperFillAssumptions => ({
    feeBps: typeof input?.feeBps === 'number' && Number.isFinite(input.feeBps) && input.feeBps >= 0
        ? input.feeBps
        : DEFAULT_PAPER_FILL_ASSUMPTIONS.feeBps,
    spreadBps: typeof input?.spreadBps === 'number' && Number.isFinite(input.spreadBps) && input.spreadBps >= 0
        ? input.spreadBps
        : DEFAULT_PAPER_FILL_ASSUMPTIONS.spreadBps,
    slippageBps: typeof input?.slippageBps === 'number' && Number.isFinite(input.slippageBps) && input.slippageBps >= 0
        ? input.slippageBps
        : DEFAULT_PAPER_FILL_ASSUMPTIONS.slippageBps,
    gapFillMode: 'gap_open',
});

export const isSimulatedTrade = (
    trade?: { simulated?: boolean; analysis?: { simulated?: boolean } | null } | null,
): boolean => trade?.simulated === true || trade?.analysis?.simulated === true;

export const filterTradesBySimulationMode = <
    T extends { simulated?: boolean; analysis?: { simulated?: boolean } | null },
>(
    trades: readonly T[] | undefined,
    mode: SimulationStatsMode = 'real',
): T[] => {
    const list = trades ?? [];
    if (mode === 'all') return [...list];
    if (mode === 'simulated') return list.filter(t => isSimulatedTrade(t));
    return list.filter(t => !isSimulatedTrade(t));
};

export const countSimulatedTrades = (
    trades: readonly { simulated?: boolean; analysis?: { simulated?: boolean } | null }[] | undefined,
): number => (trades ?? []).filter(t => isSimulatedTrade(t)).length;

export const formatPaperFillAssumptions = (
    assumptions?: Partial<PaperFillAssumptions> | null,
): string => {
    const a = normalizePaperFillAssumptions(assumptions);
    return `Simulated · ${a.feeBps}bps fee/side · ${a.spreadBps}bps spread · ${a.slippageBps}bps slip · gap-open fills`;
};

export const paperStatsExclusionNotice = (simulatedCount: number): string =>
    `Simulated excluded (${Math.max(0, Math.trunc(simulatedCount))})`;

/** The simulated entry fill, with half the spread and slippage added against the trader. */
export const computePaperEntryFill = (input: {
    direction: 'Long' | 'Short';
    referencePrice: number;
    barOpen?: number;
    assumptions?: Partial<PaperFillAssumptions> | null;
}): PaperFillResult => {
    const a = normalizePaperFillAssumptions(input.assumptions);
    const ref = Number(input.referencePrice);
    const isLong = input.direction === 'Long';
    const open = typeof input.barOpen === 'number' && Number.isFinite(input.barOpen) && input.barOpen > 0
        ? input.barOpen
        : undefined;

    // The bar opened past the entry on the worse side, so the fill is at the open.
    const gapAdjusted = open !== undefined && (isLong ? open > ref : open < ref);
    const base = gapAdjusted && open !== undefined ? open : ref;
    const priceFrictionBps = a.spreadBps / 2 + a.slippageBps;
    const slipFactor = priceFrictionBps / 10_000;
    const rawFill = isLong ? base * (1 + slipFactor) : base * (1 - slipFactor);
    const fillPrice = roundPrice(rawFill);
    const costBpsOneWay = priceFrictionBps + a.feeBps;

    return {
        fillPrice,
        referencePrice: ref,
        gapAdjusted,
        feeBps: a.feeBps,
        spreadBps: a.spreadBps,
        slippageBps: a.slippageBps,
        costBpsOneWay,
        summary: `${formatPaperFillAssumptions(a)}${gapAdjusted ? ` · gap-open @ ${roundPrice(base)}` : ''}`,
    };
};

/**
 * The simulated exit fill. A stop or manual exit pays half the spread and slippage, and fills at the open when
 * the bar opens past the level. A target fills at its price, or at a better open.
 */
export const computePaperExitFill = (input: {
    direction: 'Long' | 'Short';
    exitKind: 'tp' | 'sl' | 'manual';
    referencePrice: number;
    barOpen?: number;
    assumptions?: Partial<PaperFillAssumptions> | null;
}): PaperFillResult => {
    const a = normalizePaperFillAssumptions(input.assumptions);
    const ref = Number(input.referencePrice);
    const isLong = input.direction === 'Long';
    const open = typeof input.barOpen === 'number' && Number.isFinite(input.barOpen) && input.barOpen > 0
        ? input.barOpen
        : undefined;

    let gapAdjusted = false;
    let base = ref;
    if (input.exitKind === 'sl' || input.exitKind === 'manual') {
        if (open !== undefined && (isLong ? open < ref : open > ref)) {
            base = open;
            gapAdjusted = true;
        }
    } else if (input.exitKind === 'tp') {
        if (open !== undefined && (isLong ? open > ref : open < ref)) {
            base = open;
            gapAdjusted = true;
        }
    }

    const priceFrictionBps = input.exitKind === 'tp' ? 0 : (a.spreadBps / 2 + a.slippageBps);
    const slipFactor = priceFrictionBps / 10_000;
    const rawFill = isLong ? base * (1 - slipFactor) : base * (1 + slipFactor);
    const fillPrice = roundPrice(rawFill);
    const costBpsOneWay = priceFrictionBps + a.feeBps;

    return {
        fillPrice,
        referencePrice: ref,
        gapAdjusted,
        feeBps: a.feeBps,
        spreadBps: a.spreadBps,
        slippageBps: a.slippageBps,
        costBpsOneWay,
        summary: `${formatPaperFillAssumptions(a)}${gapAdjusted ? ` · gap-open exit @ ${roundPrice(base)}` : ''}`,
    };
};

/** Gross R, the round-trip cost in R (two fees, spread and slippage) and net R of a simulated trade. */
export const computePaperNetR = (input: {
    entryPrice: number;
    exitPrice: number;
    stopPrice: number;
    direction: 'Long' | 'Short';
    assumptions?: Partial<PaperFillAssumptions> | null;
}): { grossR: number; costR: number; netR: number } => {
    const a = normalizePaperFillAssumptions(input.assumptions);
    const entry = Number(input.entryPrice);
    const exit = Number(input.exitPrice);
    const stop = Number(input.stopPrice);
    const risk = Math.abs(entry - stop);
    if (!Number.isFinite(entry) || !Number.isFinite(exit) || !Number.isFinite(stop) || entry <= 0 || risk <= 0) {
        return { grossR: 0, costR: 0, netR: 0 };
    }
    const signedMove = input.direction === 'Long' ? (exit - entry) : (entry - exit);
    const grossR = roundR(signedMove / risk);
    const stopDistancePct = (risk / entry) * 100;
    const totalRoundTripBps = 2 * a.feeBps + a.spreadBps + a.slippageBps;
    const roundTripCostPct = totalRoundTripBps / 100;
    const costR = stopDistancePct > 0 ? roundR(roundTripCostPct / stopDistancePct) : 0;
    const netR = roundR(grossR - costR);
    return { grossR, costR, netR };
};
