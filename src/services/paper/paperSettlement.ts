/** Closing a position, in full or one target at a time, and what that does to the wallet and the ledger. */
import type { PaperAccount, PaperEvent, PaperExitReason, PaperPosition, PaperSettledTrade } from './paperCore';
import { finalizeExcursion } from './paperExcursion';
import { carryNotes } from './paperNotes';
import { round2, round6, roundPrice, signedUsd } from './paperNumbers';

export const settlePosition = (
    position: PaperPosition,
    exitPrice: number,
    exitFeeUsd: number,
    exitReason: PaperExitReason,
    nowMs: number,
): PaperSettledTrade => {
    const signedMove = position.side === 'long'
        ? exitPrice - position.entryPrice
        : position.entryPrice - exitPrice;
    const grossPnlUsd = signedMove * position.qty;
    const feesUsd = position.entryFeeUsd + exitFeeUsd;
    const fundingPaidUsd = position.fundingPaidUsd;
    const netPnlUsd = grossPnlUsd - feesUsd - fundingPaidUsd;
    // Against the risk planned at the start, so moving the stop later does not change what 1R means.
    const rMultiple = position.riskUsd > 0 ? netPnlUsd / position.riskUsd : 0;
    return {
        positionId: position.id,
        symbol: position.symbol,
        side: position.side,
        qty: round6(position.qty),
        /** The quantity this exit closed, which is less than the whole position when a target takes part of it. */
        closedQty: round6(position.qty),
        entryPrice: position.entryPrice,
        exitPrice,
        grossPnlUsd: round2(grossPnlUsd),
        feesUsd: round2(feesUsd),
        fundingPaidUsd: round2(fundingPaidUsd),
        netPnlUsd: round2(netPnlUsd),
        rMultiple: Math.round(rMultiple * 10000) / 10000,
        exitReason,
        openedAt: position.openedAt,
        closedAt: nowMs,
        leverage: position.leverage,
        stopLoss: position.stopLoss,
        takeProfits: [...position.takeProfits],
        ...finalizeExcursion(position, exitPrice),
        ...(position.entryContext ? { entryContext: position.entryContext } : {}),
        ...carryNotes(position),
    };
};

export const applyExit = (
    account: PaperAccount,
    position: PaperPosition,
    exitPrice: number,
    feeBps: number,
    reason: PaperExitReason,
    nowMs: number,
    events: PaperEvent[],
    settlements: PaperSettledTrade[],
    label: string,
): void => {
    const exitNotional = exitPrice * position.qty;
    const exitFeeUsd = exitNotional * (feeBps / 10_000);
    const settled = settlePosition(position, exitPrice, exitFeeUsd, reason, nowMs);
    // The entry fee and the funding left the wallet when they were charged. Only the exit fee is still due.
    account.cashBalanceUsd += settled.grossPnlUsd - exitFeeUsd;
    account.positions = account.positions.filter(p => p.id !== position.id);
    account.closedTrades = [settled, ...account.closedTrades];
    settlements.push(settled);
    events.push({
        type: reason,
        symbol: position.symbol,
        positionId: position.id,
        price: exitPrice,
        amountUsd: settled.netPnlUsd,
        at: nowMs,
        line: `${label} ${position.symbol} · ${position.qty} @ ${roundPrice(exitPrice)} · net ${signedUsd(settled.netPnlUsd)}`,
    });
};

/**
 * Close the share that belongs to one target and leave the rest open with the targets that remain. Each target
 * gets an equal share, and takes its share of the entry fee, funding, margin and risk with it. The last target
 * closes the position.
 */
export const applyPartialTp = (
    account: PaperAccount,
    position: PaperPosition,
    hitTp: number,
    nowMs: number,
    events: PaperEvent[],
    settlements: PaperSettledTrade[],
): void => {
    const remainingTps = position.takeProfits.filter(tp => tp !== hitTp);
    if (remainingTps.length === 0 || position.qty <= 0) {
        applyExit(account, position, hitTp, account.config.makerFeeBps, 'tp', nowMs,
            events, settlements, 'Paper TP');
        return;
    }
    const sliceQty = position.qty / (remainingTps.length + 1);
    const fraction = sliceQty / position.qty;
    const slice: PaperPosition = {
        ...position,
        qty: sliceQty,
        closedQty: sliceQty,
        entryFeeUsd: position.entryFeeUsd * fraction,
        fundingPaidUsd: position.fundingPaidUsd * fraction,
        riskUsd: position.riskUsd * fraction,
        marginUsd: position.marginUsd * fraction,
        takeProfits: [hitTp],
    };
    const exitFeeUsd = sliceQty * hitTp * (account.config.makerFeeBps / 10_000);
    const settled = settlePosition(slice, hitTp, exitFeeUsd, 'tp', nowMs);
    account.cashBalanceUsd += settled.grossPnlUsd - exitFeeUsd;
    account.closedTrades = [settled, ...account.closedTrades];
    settlements.push(settled);
    events.push({
        type: 'tp', symbol: position.symbol, positionId: position.id, price: hitTp,
        amountUsd: settled.netPnlUsd, at: nowMs,
        line: `Paper TP ${position.symbol} · ${round6(sliceQty)} @ ${roundPrice(hitTp)} · net ${signedUsd(settled.netPnlUsd)} · partial`,
    });
    const rest: PaperPosition = {
        ...position,
        qty: position.qty - sliceQty,
        closedQty: round6(position.closedQty + sliceQty),
        entryFeeUsd: position.entryFeeUsd - slice.entryFeeUsd,
        fundingPaidUsd: position.fundingPaidUsd - slice.fundingPaidUsd,
        riskUsd: position.riskUsd - slice.riskUsd,
        marginUsd: position.marginUsd - slice.marginUsd,
        takeProfits: remainingTps,
    };
    account.positions = account.positions.map(p => p.id === position.id ? rest : p);
};

/** The target closest to the entry among those price went through. Targets may be in any order. */
export const nearestCrossedTp = (position: PaperPosition, low: number, high: number): number | undefined => {
    let best: number | undefined;
    let bestDistance = Infinity;
    for (const tp of position.takeProfits) {
        const crossed = position.side === 'long' ? high > tp : low < tp;
        if (!crossed) continue;
        const distance = Math.abs(tp - position.entryPrice);
        if (distance < bestDistance) { best = tp; bestDistance = distance; }
    }
    return best;
};
