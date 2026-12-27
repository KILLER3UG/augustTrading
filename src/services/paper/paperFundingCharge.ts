/** Charges funding to open positions. The settlements themselves are fetched in `paperFunding.ts`. */
import type { PaperAccount, PaperEvent } from './paperCore';
import { finitePositive, round6, roundPrice, signedUsd } from './paperNumbers';

/** Assumed when only a rate is known and not the settlement times. */
const FUNDING_INTERVAL_MS = 8 * 60 * 60 * 1000;

/** The settlement times after `fromMs`, up to and including `toMs`. */
export const utcFundingSlotsBetween = (fromMs: number, toMs: number): number[] => {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return [];
    const first = (Math.floor(fromMs / FUNDING_INTERVAL_MS) + 1) * FUNDING_INTERVAL_MS;
    const slots: number[] = [];
    for (let t = first; t <= toMs; t += FUNDING_INTERVAL_MS) slots.push(t);
    return slots;
};

/** One funding settlement. */
export interface PaperFundingFrame {
    slotMs: number;
    rate: number;
    /** Funding is charged on quantity × this price. */
    markPrice?: number;
}

/**
 * Charge every settlement that is due, changing the account in place. Without `symbol` it covers every open
 * position. Closing by hand calls it too, so a close cannot skip funding that was already owed.
 */
export const accruePaperFunding = (
    account: PaperAccount,
    nowMs: number,
    rate: number | null | undefined,
    frames: ReadonlyArray<PaperFundingFrame> | undefined,
    referenceMark: number | undefined,
    events: PaperEvent[],
    symbol?: string,
): void => {
    if (account.positions.length === 0) return;
    const targetSymbol = typeof symbol === 'string' && symbol.trim() ? symbol.trim().toUpperCase() : null;
    const real = frames?.filter(f => Number.isFinite(f?.slotMs) && Number.isFinite(f?.rate))
        .sort((a, b) => a.slotMs - b.slotMs);
    if (!real && !Number.isFinite(rate)) return;
    for (const position of account.positions) {
        if (targetSymbol && position.symbol.toUpperCase() !== targetSymbol) continue;
        const due: PaperFundingFrame[] = real
            ? real.filter(f => f.slotMs > position.lastFundingSlotMs && f.slotMs <= nowMs)
            : utcFundingSlotsBetween(position.lastFundingSlotMs, nowMs).map(slotMs => ({ slotMs, rate: rate as number }));
        if (due.length === 0) continue;
        let payment = 0;
        for (const { slotMs: slot, rate: slotRate, markPrice } of due) {
            const notionalMark = finitePositive(markPrice)
                ? markPrice
                : (finitePositive(referenceMark) ? referenceMark as number : position.entryPrice);
            const slotPayment = position.qty * notionalMark * slotRate * (position.side === 'long' ? 1 : -1);
            payment += slotPayment;
            // One line per settlement, so each rate and price can be checked.
            events.push({
                type: 'funding',
                symbol: position.symbol,
                positionId: position.id,
                amountUsd: slotPayment,
                at: slot,
                line: `Paper funding ${position.symbol} · ${(slotRate * 100).toFixed(4)}% @ ${roundPrice(notionalMark)} · ${signedUsd(slotPayment)}`,
            });
        }
        // Negative when the position receives funding, which then adds to the wallet.
        position.fundingPaidUsd = round6(position.fundingPaidUsd + payment);
        position.lastFundingSlotMs = due[due.length - 1].slotMs;
        account.cashBalanceUsd -= payment; // negative payment CREDITS the wallet
    }
};
