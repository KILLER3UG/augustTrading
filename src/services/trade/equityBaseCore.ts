/**
 * equityBaseCore — the ONE answer to "which equity base is this number on?".
 *
 * The app has two disjoint equity sources: the trader's manually configured
 * live equity (Settings → Analysis) and the local paper broker's account. They
 * must never be silently substituted for one another: a $10k paper account is
 * not a $10k live account, and a live-sized ticket divided by paper equity is
 * a fabricated risk percentage.
 *
 * Pure: no React, DOM, storage or network.
 */

export type EquityBasisKind = 'live_manual' | 'paper_account' | 'unconfigured';

export interface LiveBasis {
    kind: 'live_manual';
    equityUsd: number;
    openRiskUsd: number;
    openPositionsCount: number;
    label: 'Live equity';
}

export interface PaperBasis {
    kind: 'paper_account';
    equityUsd: number;
    openRiskUsd: number;
    openPositionsCount: number;
    label: 'Paper equity';
}

export interface UnconfiguredBasis {
    kind: 'unconfigured';
    equityUsd: 0;
    openRiskUsd: 0;
    openPositionsCount: 0;
    label: 'Equity not set';
}

export type EquityBasis = LiveBasis | PaperBasis | UnconfiguredBasis;

/** The minimum a PENDING live row must expose for open-risk estimation. */
export interface PendingLiveTrade {
    outcome?: string;
    simulated?: boolean;
    suggestedRiskUsd?: number;
    investmentAmount?: number;
    entry?: number;
    stopLoss?: number;
}

export interface PaperOpenPosition {
    riskUsd?: number;
}

export interface ResolveEquityBasisInput {
    mode: 'live' | 'paper';
    manualEquityUsd?: number | null;
    paperEquityUsd?: number | null;
    livePendingTrades?: readonly PendingLiveTrade[];
    paperOpenPositions?: readonly PaperOpenPosition[];
}

const positive = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

const finite = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Planned open risk for one live PENDING row: the app's suggested risk when
 *  present, else the notional × the entry→stop distance. 0 when unmeasurable. */
export const plannedRiskUsdOf = (trade: PendingLiveTrade): number => {
    const stated = positive(trade.suggestedRiskUsd);
    if (stated !== null) return stated;
    const investment = positive(trade.investmentAmount);
    const entry = positive(trade.entry);
    const stop = positive(trade.stopLoss);
    if (investment === null || entry === null || stop === null) return 0;
    return investment * (Math.abs(entry - stop) / entry);
};

const liveOpenRisk = (trades: readonly PendingLiveTrade[] | undefined): { risk: number; count: number } => {
    let risk = 0;
    let count = 0;
    for (const trade of trades ?? []) {
        if (trade?.simulated === true) continue;
        if (trade?.outcome !== 'PENDING') continue;
        risk += plannedRiskUsdOf(trade);
        count += 1;
    }
    return { risk: Math.round(risk * 100) / 100, count };
};

const paperOpenRisk = (positions: readonly PaperOpenPosition[] | undefined): { risk: number; count: number } => {
    const rows = positions ?? [];
    const risk = rows.reduce((sum, p) => sum + (finite(p?.riskUsd) ?? 0), 0);
    return { risk: Math.round(risk * 100) / 100, count: rows.length };
};

/** Resolve the basis for the requested context. A live call with no configured
 *  equity returns `unconfigured` even when a paper account exists — that is the
 *  distinction, not a reason to borrow the paper number. */
export const resolveEquityBasis = (input: ResolveEquityBasisInput): EquityBasis => {
    if (input.mode === 'paper') {
        const equity = positive(input.paperEquityUsd);
        if (equity === null) {
            return { kind: 'unconfigured', equityUsd: 0, openRiskUsd: 0, openPositionsCount: 0, label: 'Equity not set' };
        }
        const open = paperOpenRisk(input.paperOpenPositions);
        return {
            kind: 'paper_account',
            equityUsd: equity,
            openRiskUsd: open.risk,
            openPositionsCount: open.count,
            label: 'Paper equity',
        };
    }
    const equity = positive(input.manualEquityUsd);
    if (equity === null) {
        return { kind: 'unconfigured', equityUsd: 0, openRiskUsd: 0, openPositionsCount: 0, label: 'Equity not set' };
    }
    const open = liveOpenRisk(input.livePendingTrades);
    return {
        kind: 'live_manual',
        equityUsd: equity,
        openRiskUsd: open.risk,
        openPositionsCount: open.count,
        label: 'Live equity',
    };
};

const usd = (value: number): string =>
    `$${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(Math.round(value))}`;

/** Concise monochrome caption for a card or sensor line. */
export const formatEquityBasisCaption = (basis: EquityBasis): string =>
    basis.kind === 'unconfigured' ? 'Equity not set' : `${basis.label} · ${usd(basis.equityUsd)}`;

/** Short tag for a tight UI row: the basis name, or the remedy. */
export const formatEquityBasisTag = (basis: EquityBasis): string =>
    basis.kind === 'unconfigured' ? 'Set equity in Settings' : basis.label;

export interface ProposalSizingInputs {
    equityBasis: EquityBasis;
    equityUsd: number;
    riskPercent: number;
    riskAmountUsd: number;
    leverage: number;
}

/**
 * ONE sizing-input resolver shared by `present_trade` (`computePresentTradeMath`)
 * and `TradeProposalCard` (`proposedTicketSize`), closing O-170:
 *
 * 1. Configured manual live equity (`live_manual`) wins when set.
 * 2. Otherwise a simulated/paper ticket (`paperTicket`) uses the paper account
 *    equity when available (`paper_account`).
 * 3. Fixed dollar risk (`settingsRiskAmountUsd > 0`) applies consistently to
 *    BOTH receipt and card (no silent zeroing on paper tickets); otherwise
 *    `settingsRiskPercent` (falling back to `paperRiskPercent` on a paper
 *    account, then 1%) governs risk.
 */
export const resolveProposalSizingInputs = (input: {
    paperTicket: boolean;
    manualEquityUsd?: number | null;
    paperEquityUsd?: number | null;
    paperOpenPositions?: readonly PaperOpenPosition[];
    livePendingTrades?: readonly PendingLiveTrade[];
    settingsRiskPercent?: number | null;
    settingsRiskAmountUsd?: number | null;
    paperRiskPercent?: number | null;
    leverage?: number | null;
}): ProposalSizingInputs => {
    const liveBasis = resolveEquityBasis({
        mode: 'live',
        manualEquityUsd: input.manualEquityUsd,
        paperEquityUsd: input.paperEquityUsd,
        livePendingTrades: input.livePendingTrades,
    });
    const paperBasis = resolveEquityBasis({
        mode: 'paper',
        paperEquityUsd: input.paperEquityUsd,
        paperOpenPositions: input.paperOpenPositions,
    });
    const equityBasis = liveBasis.kind === 'live_manual'
        ? liveBasis
        : input.paperTicket && paperBasis.kind === 'paper_account'
            ? paperBasis
            : liveBasis;
    const riskPercent = positive(input.settingsRiskPercent)
        ?? (equityBasis.kind === 'paper_account' ? positive(input.paperRiskPercent) : null)
        ?? 1;
    const riskAmountUsd = positive(input.settingsRiskAmountUsd) ?? 0;
    const leverage = positive(input.leverage) ?? 10;
    return {
        equityBasis,
        equityUsd: equityBasis.equityUsd,
        riskPercent,
        riskAmountUsd,
        leverage,
    };
};
