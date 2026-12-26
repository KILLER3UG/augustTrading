/**
 * paperEarlyExit — deterministic early-close mechanics for paper positions:
 *  1. Partial early close (`close_pct`, 1..100) with exact pro-rata fee,
 *     funding, margin, and risk accounting.
 *  2. Profit-fade auto-exit (`profitFade`: once peak unrealized move reaches
 *     `activateAtR`, close early if gain pulls back by `givebackPct`%).
 *  3. Completed-candle invalidation (`candleInvalidation`: e.g. "1h close
 *     below 1.2271"), evaluated ONLY on completed candles that close AFTER
 *     the position opened (and after the rule was armed).
 *  4. Break-even / trailing stop validation for `modify_sl_tp` when price is
 *     already in profit.
 *  5. Pure UI health readout for `PaperPositionsPanel`.
 */
import type {
    PaperAccount,
    PaperEvent,
    PaperPosition,
    PaperSettledTrade,
} from './paperCore';
import type { PaperEarlyExitConfig, PaperTradeNotes } from './paperNotes';

export type EarlyExitInterval = '5m' | '15m' | '1h' | '4h';

export const EARLY_EXIT_INTERVAL_MS: Readonly<Record<EarlyExitInterval, number>> = Object.freeze({
    '5m': 300_000,
    '15m': 900_000,
    '1h': 3_600_000,
    '4h': 14_400_000,
});

const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const roundPrice = (p: number): string => (p >= 100 ? p.toFixed(2) : p >= 1 ? p.toFixed(4) : p.toFixed(6));
const signedUsd = (n: number): string => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(2)}`;

/** Planned 1R price distance from original entry and initial stop. */
export const initialStopDistance = (position: PaperPosition): number => {
    const initStop = position.notes?.plan?.stopLoss
        ?? position.entryContext?.initialStopLoss
        ?? position.stopLoss;
    if (!finitePos(initStop) || !finitePos(position.entryPrice)) return 0;
    const valid = position.side === 'long' ? initStop < position.entryPrice : initStop > position.entryPrice;
    return valid ? Math.abs(position.entryPrice - initStop) : 0;
};

/**
 * Validate a modified stop loss on an open position.
 * - When a live mark is IN PROFIT (long: mark > entry; short: mark < entry),
 *   the trader/agent may move the stop to break-even or trail in profit, as
 *   long as the stop stays on the safe side of the live mark.
 * - Otherwise, the stop must stay behind entry (never inverted through entry).
 */
export const validateModifiedStop = (
    position: PaperPosition,
    newStop: number,
    liveMark?: number,
): { ok: true } | { ok: false; reason: string } => {
    if (!finitePos(newStop)) return { ok: false, reason: 'stop_loss must be a finite positive price' };
    const isLong = position.side === 'long';
    const inProfit = finitePos(liveMark) && (isLong ? liveMark > position.entryPrice : liveMark < position.entryPrice);
    if (inProfit && finitePos(liveMark)) {
        if (isLong ? newStop >= liveMark : newStop <= liveMark) {
            return { ok: false, reason: 'a trailing stop must stay on the safe side of the current price' };
        }
        return { ok: true };
    }
    if (isLong ? newStop >= position.entryPrice : newStop <= position.entryPrice) {
        return { ok: false, reason: 'a modification cannot put the stop through entry until price is in profit' };
    }
    return { ok: true };
};

/** Normalize optional close percentage (1..100). Returns null if invalid. */
export const normalizeClosePct = (raw: unknown): number | null => {
    if (raw === undefined || raw === null) return 100;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1 || raw > 100) return null;
    return raw;
};

/** Strip slice-only close attribution from a still-open remainder position. */
export const stripSliceCloseNotes = (notes: PaperTradeNotes | undefined): PaperTradeNotes | undefined => {
    if (!notes) return undefined;
    const { closedBy: _cb, closeReason: _cr, ...rest } = notes;
    return Object.keys(rest).length > 0 ? rest : undefined;
};

/**
 * Close a percentage (1..99) of an open paper position at `exitPrice`,
 * keeping exact pro-rata accounting for fees, funding, margin, and risk.
 * Uses unrounded live qty (matching `applyPartialTp`) and strips slice-only
 * `closedBy`/`closeReason` from the remaining open position so later exits
 * never inherit stale metadata. Returns `null` when the slice would be dust
 * (`<= 1e-9`) or when remaining qty would be dust (caller promotes to full exit).
 */
export const applyPartialManualClose = (
    account: PaperAccount,
    position: PaperPosition,
    closePct: number,
    exitPrice: number,
    feeBps: number,
    nowMs: number,
    events: PaperEvent[],
    settlements: PaperSettledTrade[],
    settleFn: (
        pos: PaperPosition,
        px: number,
        exitFeeUsd: number,
        reason: 'manual_close',
        at: number,
    ) => PaperSettledTrade,
    label = 'Paper CLOSE',
    remainderNotes?: PaperTradeNotes,
): PaperSettledTrade | null => {
    const fraction = closePct / 100;
    const sliceQty = position.qty * fraction;
    const remQty = position.qty - sliceQty;
    if (sliceQty <= 1e-9 || remQty <= 1e-9) return null;
    const slice: PaperPosition = {
        ...position,
        qty: sliceQty,
        closedQty: sliceQty,
        entryFeeUsd: position.entryFeeUsd * fraction,
        fundingPaidUsd: position.fundingPaidUsd * fraction,
        riskUsd: position.riskUsd * fraction,
        marginUsd: position.marginUsd * fraction,
    };
    const exitFeeUsd = sliceQty * exitPrice * (feeBps / 10_000);
    const settled = settleFn(slice, exitPrice, exitFeeUsd, 'manual_close', nowMs);
    account.cashBalanceUsd += settled.grossPnlUsd - exitFeeUsd;
    account.closedTrades = [settled, ...account.closedTrades];
    settlements.push(settled);
    events.push({
        type: 'manual_close',
        symbol: position.symbol,
        positionId: position.id,
        price: exitPrice,
        amountUsd: settled.netPnlUsd,
        at: nowMs,
        line: `${label} ${position.symbol} · ${round2(closePct)}% (${round6(sliceQty)}) @ ${roundPrice(exitPrice)} · net ${signedUsd(settled.netPnlUsd)} · partial`,
    });
    const cleanedNotes = stripSliceCloseNotes(remainderNotes ?? position.notes);
    const rest: PaperPosition = {
        ...position,
        qty: remQty,
        closedQty: round6(position.closedQty + sliceQty),
        entryFeeUsd: position.entryFeeUsd - slice.entryFeeUsd,
        fundingPaidUsd: position.fundingPaidUsd - slice.fundingPaidUsd,
        riskUsd: position.riskUsd - slice.riskUsd,
        marginUsd: position.marginUsd - slice.marginUsd,
        ...(cleanedNotes ? { notes: cleanedNotes } : { notes: undefined }),
    };
    if (!cleanedNotes) delete rest.notes;
    account.positions = account.positions.map(p => (p.id === position.id ? rest : p));
    return settled;
};

export interface EarlyExitTriggerHit {
    kind: 'profit_fade' | 'candle_invalidation';
    closePct: number;
    reason: string;
}

/**
 * Evaluate a position's `profitFade` rule against its observed peak and live mark.
 * Pure & deterministic: triggers only once peak favorable move >= `activateAtR`
 * and current gain has given back >= `givebackPct`% of that peak gain.
 */
export const evaluateProfitFadeTrigger = (
    position: PaperPosition,
    mark: number | undefined,
): EarlyExitTriggerHit | null => {
    const rule = position.notes?.earlyExit?.profitFade;
    if (!rule || !finitePos(mark)) return null;
    const dist = initialStopDistance(position);
    if (dist <= 0) return null;
    const isLong = position.side === 'long';
    const peakPrice = isLong ? position.highPrice : position.lowPrice;
    if (!finitePos(peakPrice)) return null;
    const peakMove = isLong ? peakPrice - position.entryPrice : position.entryPrice - peakPrice;
    const peakR = peakMove / dist;
    if (peakR < rule.activateAtR) return null;

    const currentMove = isLong ? mark - position.entryPrice : position.entryPrice - mark;
    const currentR = currentMove / dist;
    const givebackPct = peakMove > 0 ? ((peakMove - currentMove) / peakMove) * 100 : 0;
    if (givebackPct + 1e-9 < rule.givebackPct) return null;

    const closePct = normalizeClosePct(rule.closePct) ?? 100;
    return {
        kind: 'profit_fade',
        closePct,
        reason: `Profit fade rule: peaked at +${peakR.toFixed(1)}R, pulled back to ${currentR >= 0 ? '+' : ''}${currentR.toFixed(1)}R (${Math.round(givebackPct)}% giveback)`,
    };
};

export interface ClosedBarSample {
    /** Bar open timestamp in ms. */
    time: number;
    close: number;
}

/**
 * Evaluate a position's `candleInvalidation` rule against recent candles.
 * ONLY COMPLETED bars (`bar.time + intervalMs <= nowMs`) whose close occurred
 * AFTER the position opened (`bar.time + intervalMs > position.openedAt`) count —
 * never a forming candle and never a bar that closed before entry.
 */
export const evaluateCandleInvalidationTrigger = (
    position: PaperPosition,
    bars: readonly ClosedBarSample[],
    nowMs: number,
): EarlyExitTriggerHit | null => {
    const rule = position.notes?.earlyExit?.candleInvalidation;
    if (!rule) return null;
    const intervalMs = EARLY_EXIT_INTERVAL_MS[rule.interval];
    if (!intervalMs) return null;

    const armedFloor = Math.max(position.openedAt, rule.armedAt ?? position.openedAt);
    const completedAfterEntry = bars
        .filter(b =>
            Number.isFinite(b.time)
            && finitePos(b.close)
            && b.time + intervalMs <= nowMs
            && b.time + intervalMs > armedFloor,
        )
        .sort((a, b) => a.time - b.time);

    for (const bar of completedAfterEntry) {
        const breached = rule.direction === 'below' ? bar.close < rule.price : bar.close > rule.price;
        if (!breached) continue;
        const closePct = normalizeClosePct(rule.closePct) ?? 100;
        return {
            kind: 'candle_invalidation',
            closePct,
            reason: `${rule.interval} candle closed ${rule.direction} ${roundPrice(rule.price)} (at ${roundPrice(bar.close)})`,
        };
    }
    return null;
};

/** Remove the triggered early-exit sub-rule after a partial close so it does not fire repeatedly. */
export const clearTriggeredEarlyExitRule = (
    notes: PaperTradeNotes | undefined,
    kind: EarlyExitTriggerHit['kind'],
): PaperTradeNotes | undefined => {
    if (!notes?.earlyExit) return notes;
    const nextCfg: PaperEarlyExitConfig = { ...notes.earlyExit };
    if (kind === 'profit_fade') delete nextCfg.profitFade;
    if (kind === 'candle_invalidation') delete nextCfg.candleInvalidation;
    const hasRemaining = Boolean(nextCfg.profitFade || nextCfg.candleInvalidation);
    const next: PaperTradeNotes = { ...notes };
    if (hasRemaining) next.earlyExit = nextCfg;
    else delete next.earlyExit;
    return next;
};

export interface OpenPositionHealth {
    peakR: number | null;
    currentR: number | null;
    givebackPct: number | null;
    /** True when trade reached >= +0.5R and has now given back >= 40% of its peak profit. */
    profitFading: boolean;
    /** True when mark is safely in profit and current SL is still behind entry. */
    canMoveToBreakEven: boolean;
    /** Short human tags for any armed automatic early-exit rules. */
    armedRules: string[];
}

export const evaluateOpenPositionHealth = (
    position: PaperPosition,
    mark: number | undefined,
): OpenPositionHealth => {
    const dist = initialStopDistance(position);
    const isLong = position.side === 'long';
    const peakPrice = isLong ? position.highPrice : position.lowPrice;
    const peakMove = finitePos(peakPrice)
        ? (isLong ? peakPrice - position.entryPrice : position.entryPrice - peakPrice)
        : null;
    const curMove = finitePos(mark)
        ? (isLong ? mark - position.entryPrice : position.entryPrice - mark)
        : null;
    const peakR = dist > 0 && peakMove !== null ? round2(Math.max(0, peakMove / dist)) : null;
    const currentR = dist > 0 && curMove !== null ? round2(curMove / dist) : null;
    const givebackPct = peakMove !== null && peakMove > 0 && curMove !== null
        ? Math.max(0, Math.round(((peakMove - curMove) / peakMove) * 100))
        : null;
    const profitFading = peakR !== null && peakR >= 0.5 && givebackPct !== null && givebackPct >= 40;
    const slStillBehindEntry = isLong
        ? position.stopLoss < position.entryPrice
        : position.stopLoss > position.entryPrice;
    const inProfit = curMove !== null && curMove > 0;
    const canMoveToBreakEven = inProfit && slStillBehindEntry;

    const armedRules: string[] = [];
    const cfg = position.notes?.earlyExit;
    if (cfg?.candleInvalidation) {
        const c = cfg.candleInvalidation;
        armedRules.push(`${c.interval} close ${c.direction === 'below' ? '<' : '>'} ${roundPrice(c.price)}${c.closePct && c.closePct < 100 ? ` (${c.closePct}%)` : ''}`);
    }
    if (cfg?.profitFade) {
        const pf = cfg.profitFade;
        armedRules.push(`Protect +${pf.activateAtR}R (-${pf.givebackPct}%)${pf.closePct && pf.closePct < 100 ? ` (${pf.closePct}%)` : ''}`);
    }
    return { peakR, currentR, givebackPct, profitFading, canMoveToBreakEven, armedRules };
};
