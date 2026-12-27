/**
 * What a paper trade is worth, for the chart and the positions panel alike. The percentage is profit over the
 * margin, as OKX and Binance show it: at 5x, a 1% move is 5%.
 */
import { paperUnrealizedPnl, type PaperAccount, type PaperPosition, type PaperSettledTrade } from './paperCore';
import { fmtSignedR } from '../../utils/riskReward';

export type PaperOutcome = 'win' | 'loss' | 'even';

export interface PaperReadout {
    usd: number;
    /** Profit in percent of the margin, or null when the margin is not known. */
    roePct: number | null;
    /** Profit in units of the planned risk, or null when the risk is not known. */
    r: number | null;
    outcome: PaperOutcome;
}

const outcomeOf = (usd: number): PaperOutcome => (Math.abs(usd) < 0.005 ? 'even' : usd > 0 ? 'win' : 'loss');
const isPrice = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** Null without a live price: an unknown profit must not show as zero. */
export const openPaperReadout = (position: PaperPosition, mark: number | null | undefined): PaperReadout | null => {
    if (!isPrice(mark)) return null;
    const usd = paperUnrealizedPnl(position, mark);
    return {
        usd,
        roePct: position.marginUsd > 0 ? (usd / position.marginUsd) * 100 : null,
        r: position.riskUsd > 0 ? usd / position.riskUsd : null,
        outcome: outcomeOf(usd),
    };
};

const marginOf = (t: PaperSettledTrade): number =>
    (t.leverage > 0 ? ((t.closedQty ?? t.qty) * t.entryPrice) / t.leverage : 0);

/** One exit, after its fees and funding. */
export const closedPaperReadout = (trade: PaperSettledTrade): PaperReadout => {
    const margin = marginOf(trade);
    return {
        usd: trade.netPnlUsd,
        roePct: margin > 0 ? (trade.netPnlUsd / margin) * 100 : null,
        r: Number.isFinite(trade.rMultiple) ? trade.rMultiple : null,
        outcome: outcomeOf(trade.netPnlUsd),
    };
};

/** One trade with all its exits. Taking profit at two targets is two exits but one result. */
export interface PaperTradeResult {
    positionId: string;
    /** Newest exit first. */
    exits: PaperSettledTrade[];
    /** Part of it is still open, so this is the result so far. */
    stillOpen: boolean;
    usd: number;
    roePct: number | null;
    outcome: PaperOutcome;
    /** The average price of its exits. */
    exitPrice: number;
}

export const paperTradeResults = (account: Pick<PaperAccount, 'positions' | 'closedTrades'>): PaperTradeResult[] => {
    const open = new Set(account.positions.map(p => p.id));
    const byTrade = new Map<string, PaperSettledTrade[]>();
    for (const t of account.closedTrades) {
        const exits = byTrade.get(t.positionId);
        if (exits) exits.push(t);
        else byTrade.set(t.positionId, [t]);
    }
    return [...byTrade].map(([positionId, exits]) => {
        const usd = exits.reduce((sum, t) => sum + t.netPnlUsd, 0);
        const margin = exits.reduce((sum, t) => sum + marginOf(t), 0);
        const qty = exits.reduce((sum, t) => sum + (t.closedQty ?? t.qty), 0);
        return {
            positionId, exits, usd,
            stillOpen: open.has(positionId),
            roePct: margin > 0 ? (usd / margin) * 100 : null,
            outcome: outcomeOf(usd),
            exitPrice: qty > 0 ? exits.reduce((sum, t) => sum + t.exitPrice * (t.closedQty ?? t.qty), 0) / qty : exits[0].exitPrice,
        };
    });
};

/**
 * Profit over the margin, before fees, if price reaches a stop or target. At 10x, a stop 0.43% away is -4.3%.
 * Null when a price or the leverage is not known.
 */
export const levelRoePct = (side: 'long' | 'short', entry: number, level: number, leverage: number): number | null => {
    if (!isPrice(entry) || !isPrice(level) || !isPrice(leverage)) return null;
    const dir = side === 'long' ? 1 : -1;
    return ((level - entry) / entry) * dir * leverage * 100;
};

/**
 * Every finished trade as one settlement, with its exits added together. Learning reads these: exit by exit, a
 * trade that sold at a target and was then stopped out would count as a win and a loss.
 */
export const finishedPaperTrades = (account: Pick<PaperAccount, 'positions' | 'closedTrades'>): PaperSettledTrade[] =>
    paperTradeResults(account).filter(t => !t.stillOpen).map(({ exits, usd, exitPrice }) => {
        if (exits.length === 1) return exits[0];
        const total = (of: (t: PaperSettledTrade) => number): number => exits.reduce((sum, t) => sum + of(t), 0);
        const qtyOf = (t: PaperSettledTrade): number => t.closedQty ?? t.qty;
        const qty = total(qtyOf);
        return {
            ...exits[0],
            qty, closedQty: qty, exitPrice,
            grossPnlUsd: total(t => t.grossPnlUsd),
            feesUsd: total(t => t.feesUsd),
            fundingPaidUsd: total(t => t.fundingPaidUsd),
            netPnlUsd: usd,
            // Each part carries its share of the planned risk, so weighting by size gives the R of the whole trade.
            rMultiple: qty > 0 ? total(t => t.rMultiple * qtyOf(t)) / qty : exits[0].rMultiple,
        };
    });

/** How far price is from the entry to the next target, 0 to 100. Null without a target or a live price. */
export const progressToTarget = (position: PaperPosition, mark: number | null | undefined): number | null => {
    if (!isPrice(mark)) return null;
    const dir = position.side === 'long' ? 1 : -1;
    const next = [...position.takeProfits].sort((a, b) => (a - b) * dir).find(tp => (tp - mark) * dir > 0);
    if (next === undefined || next === position.entryPrice) return null;
    return Math.min(100, Math.max(0, ((mark - position.entryPrice) / (next - position.entryPrice)) * 100));
};

const signed = (n: number, digits: number, unit: { before?: string; after?: string } = {}): string => {
    const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    const sign = Number(Math.abs(n).toFixed(digits)) === 0 ? '' : n > 0 ? '+' : '-';
    return `${sign}${unit.before ?? ''}${body}${unit.after ?? ''}`;
};
export const signedUsd = (n: number): string => signed(n, 2, { before: '$' });
export const signedPct = (n: number | null): string => (n === null ? '—' : signed(n, 2, { after: '%' }));
export const signedR = (n: number | null): string => (n === null ? '—' : fmtSignedR(n));

export const OUTCOME_LABEL: Record<PaperOutcome, string> = { win: 'Win', loss: 'Loss', even: 'Break-even' };
/** Such as "Win", or "Win so far" while part of the trade is open. */
export const resultSoFarLabel = (outcome: PaperOutcome, stillOpen: boolean): string =>
    `${OUTCOME_LABEL[outcome]}${stillOpen ? ' so far' : ''}`;
export const EXIT_LABEL: Record<PaperSettledTrade['exitReason'], string> = {
    tp: 'Target hit', sl: 'Stop hit', manual_close: 'Closed by hand', liquidation: 'Liquidated',
};
