import { TradeOutcome, type LoggedTrade } from '../../../types';
import type { PaperExcursionSummary } from '../../../services/paper/paperExcursion';
import { analyzeTradeOutcomePatterns } from '../../../services/paper/paperIndicatorAttribution';
import { toneClass } from '../../../utils/runStatus';

type PaperTrade = NonNullable<LoggedTrade['paper']>;

/** Smaller amounts are shown as zero, so they get no sign and no colour. */
const ROUNDS_TO_ZERO = 0.005;

const signOf = (n: number): string => (Math.abs(n) < ROUNDS_TO_ZERO ? '' : n > 0 ? '+' : '-');

export const signedUsd = (n: number): string =>
    `${signOf(n)}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const signedPct = (n: number): string => `${signOf(n)}${Math.abs(n).toFixed(2)}%`;

export const pnlTone = (n: number): string =>
    Math.abs(n) < ROUNDS_TO_ZERO ? 'text-zinc-300' : toneClass(n > 0 ? 'positive' : 'negative', 'softText');

/** What was put in for a position, or null without a leverage or an entry price. */
const marginOf = ({ closedQty, qty, entryPrice }: { closedQty?: number; qty: number; entryPrice: number }, leverage?: number): number | null => {
    const margin = leverage && leverage > 0 ? ((closedQty ?? qty) * entryPrice) / leverage : 0;
    return margin > 0 ? margin : null;
};

/** The result in percent of the margin, as saved with the trade or worked out from the profit. */
export const profitPct = ({ pnlPercent, leverage }: LoggedTrade, paper: PaperTrade): number | null => {
    if (typeof pnlPercent === 'number' && Number.isFinite(pnlPercent)) return pnlPercent;
    const margin = marginOf(paper, leverage);
    return margin === null ? null : Math.round((paper.netPnlUsd / margin) * 10000) / 100;
};

/** The result of one exit in percent of its part of the margin. */
export const exitProfitPct = (exit: Parameters<typeof marginOf>[0] & { netPnlUsd: number }, leverage?: number): string | null => {
    const margin = marginOf(exit, leverage);
    return margin === null || exit.entryPrice <= 0 ? null : signedPct((exit.netPnlUsd / margin) * 100);
};

/** How far the price moved in favour of the trade, in percent, without leverage. */
export const priceMovePct = ({ side, entryPrice, exitPrice }: PaperTrade): number | null => {
    if (!(entryPrice > 0 && exitPrice > 0)) return null;
    const move = side === 'long' ? exitPrice - entryPrice : entryPrice - exitPrice;
    return Math.round((move / entryPrice) * 100 * 100) / 100;
};

const outcomeOf = (trade: LoggedTrade, { netPnlUsd }: PaperTrade): 'win' | 'loss' | 'even' | 'open' => {
    if (trade.paperStillOpen) return 'open';
    switch (trade.outcome) {
        case TradeOutcome.PENDING: return 'open';
        case TradeOutcome.WIN: return 'win';
        case TradeOutcome.LOSS: return 'loss';
        case TradeOutcome.BREAKEVEN: return 'even';
        default: return Math.abs(netPnlUsd) < ROUNDS_TO_ZERO ? 'even' : netPnlUsd > 0 ? 'win' : 'loss';
    }
};

export const entryIndicatorsOf = (trade: LoggedTrade, paper: PaperTrade) =>
    paper.entryContext?.indicatorsAtEntry ?? trade.indicatorsAtEntry ?? null;

export const exitIndicatorsOf = (trade: LoggedTrade, paper: PaperTrade) =>
    (trade.paperStillOpen ? null : paper.indicatorsAtExit ?? trade.indicatorsAtExit ?? null);

/** Why the trade won or lost, as far as the numbers show it. */
export const attributionOf = (trade: LoggedTrade, paper: PaperTrade, excursion: PaperExcursionSummary | null) => {
    const exits = (trade.paperExits?.length ? trade.paperExits : [paper]) as Array<{ notes?: { closeReason?: string } }>;
    return analyzeTradeOutcomePatterns({
        side: paper.side,
        outcome: outcomeOf(trade, paper),
        grossPnlUsd: paper.grossPnlUsd,
        netPnlUsd: paper.netPnlUsd,
        exitReason: paper.exitReason,
        closeReason: exits.find(e => e.notes?.closeReason)?.notes?.closeReason ?? null,
        mfeR: excursion?.mfeR ?? null,
        maeR: excursion?.maeR ?? null,
        entryIndicators: entryIndicatorsOf(trade, paper) ?? undefined,
        exitIndicators: exitIndicatorsOf(trade, paper) ?? undefined,
    }) ?? null;
};
