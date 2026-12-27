/** Builds and checks a real order before the trader sees it. Nothing here sends an order. */

import type { ExchangeConnectionMeta, ExchangePosition, RealOrderDraft } from '../../types/exchange';
import { targetsByDistance } from '../../utils/riskReward';
import type { TradeProposal } from '../trade/proposedTrade';
import { EXCHANGE_VENUES } from './exchangeVenues';

const isPositive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

/** An order for a trade plan. The size follows the risk, and stays within the limits of the connection. */
export const buildRealOrderDraftFromProposal = ({ proposal, connection, equityUsd, riskPct, leverage, orderType, referencePrice }: {
    proposal: TradeProposal;
    connection: ExchangeConnectionMeta;
    equityUsd: number;
    riskPct: number;
    leverage: number;
    orderType: 'market' | 'limit';
    referencePrice?: number | null;
}): RealOrderDraft => {
    const entry = orderType === 'market' && isPositive(referencePrice) ? referencePrice : proposal.entry;
    const cappedLeverage = Math.min(connection.maxLeverage, Math.max(1, Math.floor(isPositive(leverage) ? leverage : 1)));
    const cappedRiskPct = Math.min(connection.maxRiskPct, isPositive(riskPct) ? riskPct : 1);
    const riskUsd = isPositive(equityUsd) ? (equityUsd * cappedRiskPct) / 100 : 0;
    const stopDistance = Math.abs(entry - proposal.stopLoss);
    const quantityForRisk = stopDistance > 0 && riskUsd > 0 ? riskUsd / stopDistance : 0;
    const maxQuantity = entry > 0 ? connection.maxNotionalUsd / entry : 0;
    const nearestTarget = targetsByDistance(entry, proposal.takeProfits)[0];

    return {
        connectionId: connection.id,
        symbol: proposal.symbol.trim().toUpperCase(),
        side: proposal.direction === 'Long' ? 'buy' : 'sell',
        orderType,
        quantity: round6(quantityForRisk > 0 ? Math.min(quantityForRisk, maxQuantity) : 0),
        ...(orderType === 'limit' ? { price: proposal.entry } : {}),
        referencePrice: entry,
        leverage: cappedLeverage,
        ...(isPositive(proposal.stopLoss) ? { stopLoss: proposal.stopLoss } : {}),
        ...(isPositive(nearestTarget) ? { takeProfit: nearestTarget } : {}),
        reduceOnly: false,
    };
};

/** An order that closes all or part of an open position. */
export const buildRealPartialCloseDraft = (
    connectionId: string,
    position: ExchangePosition,
    closeFraction: 0.25 | 0.5 | 1.0,
): RealOrderDraft => ({
    connectionId,
    symbol: position.symbol.trim().toUpperCase(),
    side: position.side === 'long' ? 'sell' : 'buy',
    orderType: 'market',
    quantity: round6(Math.max(0, position.quantity * closeFraction)),
    referencePrice: isPositive(position.markPrice) ? position.markPrice : position.entryPrice,
    leverage: Math.max(1, Math.floor(position.leverage || 1)),
    reduceOnly: true,
});

/** What is wrong with the stop or target of an order that opens a position, or null. */
const levelProblem = ({ side, stopLoss, takeProfit }: RealOrderDraft, { venue }: ExchangeConnectionMeta, price: number): string | null => {
    const isBuy = side === 'buy';
    if (stopLoss === undefined) return `A ${EXCHANGE_VENUES[venue].shortName} entry needs a stop-loss.`;
    if (!isPositive(stopLoss) || !(isBuy ? stopLoss < price : stopLoss > price)) {
        return 'Stop loss sits on the wrong side of the entry price.';
    }
    if (takeProfit !== undefined && (!isPositive(takeProfit) || !(isBuy ? takeProfit > price : takeProfit < price))) {
        return 'Take profit sits on the wrong side of the entry price.';
    }
    return null;
};

const orderProblem = (draft: RealOrderDraft, connection: ExchangeConnectionMeta): string | null => {
    // The limits and the stop are for opening a position. Closing one is always allowed.
    const isEntry = !draft.reduceOnly;
    if (!connection.enabled) return `${connection.label} is disabled in Settings.`;
    if (!/^[A-Z0-9]{4,24}$/.test(draft.symbol.trim().toUpperCase())) return 'Symbol must be an alphanumeric futures pair like BTCUSDT.';
    if (!isPositive(draft.quantity)) return 'Quantity must be greater than zero.';

    const isLimit = draft.orderType === 'limit';
    const price = isLimit ? draft.price : (draft.referencePrice ?? draft.price);
    if (!isPositive(price)) return isLimit ? 'Limit price is required.' : 'Live reference price is required.';

    const leverage = draft.leverage ?? 1;
    if (!Number.isInteger(leverage) || leverage < 1) return 'Leverage must be a whole number of at least 1x.';
    if (isEntry && leverage > connection.maxLeverage) return `Leverage ${leverage}x exceeds this connection's ${connection.maxLeverage}x cap.`;

    const notional = draft.quantity * price;
    if (!Number.isFinite(notional)) return 'Order notional could not be calculated.';
    if (isEntry && notional > connection.maxNotionalUsd) {
        return `Estimated notional $${notional.toFixed(2)} exceeds the $${connection.maxNotionalUsd.toFixed(2)} cap.`;
    }
    return isEntry ? levelProblem(draft, connection, price) : null;
};

/** A first check in the app. The desktop side checks the order again before it can be approved. */
export const validateRealOrderDraft = (
    draft: RealOrderDraft,
    connection: ExchangeConnectionMeta,
): { ok: true } | { ok: false; reason: string } => {
    const reason = orderProblem(draft, connection);
    return reason === null ? { ok: true } : { ok: false, reason };
};
