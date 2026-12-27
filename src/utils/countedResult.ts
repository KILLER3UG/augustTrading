/**
 * The result a trade counts with in the Trade Log, the win rate and the exports.
 *
 * Once part of a trade is closed, it counts with the money that part made or lost after costs. When the
 * rest closes, the net of all parts decides, so a win can still turn into a loss. `outcome` itself stays pending
 * until then: lessons are written once, so they wait for the final result.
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

/**
 * The R a trade counts with. A partly closed trade is measured on the risk of the whole trade: half sold at 2R is
 * 1R. Undefined when its full size was not saved.
 */
export const countedR = (t: LoggedTrade): number | undefined => {
    const r = [t.realizedR, t.rMultiple].find(n => typeof n === 'number' && Number.isFinite(n));
    if (r === undefined || !isPartlyClosed(t)) return r;
    const paper = t.paper;
    const context = paper?.entryContext;
    const fullQty = context?.initialQty ?? (context?.notionalUsd && paper ? context.notionalUsd / paper.entryPrice : 0);
    const closedQty = paper?.closedQty ?? paper?.qty ?? 0;
    return fullQty > 0 ? r * Math.min(1, closedQty / fullQty) : undefined;
};
