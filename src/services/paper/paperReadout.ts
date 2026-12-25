/**
 * paperReadout — what one paper trade is worth, the way an exchange shows it.
 *
 * ONE calculation for the chart marks and the positions panel, so the two can
 * never disagree. The percentage is ROE: profit over the MARGIN put in, which
 * is what OKX and Binance print beside a position (at 5x, a 1% move is 5%).
 * Pure: no store, no clock.
 */
import { paperUnrealizedPnl, type PaperAccount, type PaperPosition, type PaperSettledTrade } from './paperCore';
import { fmtSignedR } from '../../utils/riskReward';

export type PaperOutcome = 'win' | 'loss' | 'even';

export interface PaperReadout {
    usd: number;
    /** Profit as a percentage of the margin; null when no margin is on record. */
    roePct: number | null;
    /** Profit in units of the planned risk; null when no risk is on record. */
    r: number | null;
    outcome: PaperOutcome;
}

const outcomeOf = (usd: number): PaperOutcome => (Math.abs(usd) < 0.005 ? 'even' : usd > 0 ? 'win' : 'loss');
const isPrice = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** An open position at a live price. Null without one: an unknown profit is
 *  never shown as zero. */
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

/** One finished exit, after its fees and funding. */
export const closedPaperReadout = (trade: PaperSettledTrade): PaperReadout => {
    const margin = marginOf(trade);
    return {
        usd: trade.netPnlUsd,
        roePct: margin > 0 ? (trade.netPnlUsd / margin) * 100 : null,
        r: Number.isFinite(trade.rMultiple) ? trade.rMultiple : null,
        outcome: outcomeOf(trade.netPnlUsd),
    };
};

/** One trade with every exit it had. A trade that takes profit at two targets
 *  settles as two rows in the ledger, but it is one trade and one result. */
export interface PaperTradeResult {
    positionId: string;
    /** Newest exit first. */
    exits: PaperSettledTrade[];
    /** Part of it is still open, so it has no result yet. */
    stillOpen: boolean;
    usd: number;
    roePct: number | null;
    outcome: PaperOutcome;
    /** The average price it was closed at. */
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

/** How far price has travelled from the entry to the next target, 0-100. Null
 *  with no target ahead or no live price. */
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
export const EXIT_LABEL: Record<PaperSettledTrade['exitReason'], string> = {
    tp: 'Target hit', sl: 'Stop hit', manual_close: 'Closed by hand', liquidation: 'Liquidated',
};
