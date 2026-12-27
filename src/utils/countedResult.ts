/**
 * The result a trade counts with in lists, win rate and exports. As soon as a part is closed, that part's result after
 * costs counts; at the end the sum of all parts, so a win can still become a loss. `outcome` stays open until then,
 * because a lesson is written only once.
 */
import { TradeOutcome } from '../types/enums';
import type { LoggedTrade } from '../types/trade';

const netSoFar = (t: LoggedTrade): number | undefined => t.exchangeStillOpen ? t.pnlAmount : t.paper?.netPnlUsd;

export const isPartlyClosed = (t: LoggedTrade): boolean =>
    (t.paperStillOpen === true || t.exchangeStillOpen === true)
    && t.outcome === TradeOutcome.PENDING && Number.isFinite(netSoFar(t));

export const countedOutcome = (t: LoggedTrade): TradeOutcome => {
    if (!isPartlyClosed(t)) return t.outcome;
    const net = netSoFar(t) ?? 0;
    if (Math.abs(net) < 0.005) return TradeOutcome.BREAKEVEN;
    return net > 0 ? TradeOutcome.WIN : TradeOutcome.LOSS;
};

/** For exports and agents, such as "WIN (partly open)". */
export const countedOutcomeText = (t: LoggedTrade): string =>
    isPartlyClosed(t) ? `${countedOutcome(t)} (partly open)` : t.outcome;

/** In R, on the risk of the whole trade: half sold at 2R is 1R. Undefined when the full size isn't known. */
export const countedR = (t: LoggedTrade): number | undefined => {
    const r = [t.realizedR, t.rMultiple].find(n => typeof n === 'number' && Number.isFinite(n));
    if (r === undefined || !isPartlyClosed(t)) return r;
    const paper = t.paper;
    const context = paper?.entryContext;
    const fullQty = context?.initialQty ?? (context?.notionalUsd && paper ? context.notionalUsd / paper.entryPrice : 0);
    const closedQty = paper?.closedQty ?? paper?.qty ?? 0;
    return fullQty > 0 ? r * Math.min(1, closedQty / fullQty) : undefined;
};
