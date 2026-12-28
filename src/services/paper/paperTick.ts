/**
 * What one price update does to a paper account: fill resting limits, charge funding, close positions that hit
 * their liquidation price, stop, target or profit-fade rule, then check the daily loss limit.
 *
 * Pure: it returns a new account and never touches the one it was given.
 */
import { computePaperExitFill } from '../tracking/paperExecution';
import {
    cloneAccount, dayRollover, isolatedLiquidationPrice, paperEquity, PAPER_STOP_SLIPPAGE_BPS, utcDayKey,
    type PaperAccount, type PaperEvent, type PaperPendingOrder, type PaperPosition, type PaperSettledTrade,
} from './paperCore';
import { applyPartialManualClose, clearTriggeredEarlyExitRule, evaluateProfitFadeTrigger } from './paperEarlyExit';
import { refreshEntryContextOnFill } from './paperEntryContext';
import { trackPaperExcursion } from './paperExcursion';
import { accruePaperFunding, type PaperFundingFrame } from './paperFundingCharge';
import { carryNotes } from './paperNotes';
import { finitePositive, roundPrice } from './paperNumbers';
import { applyExit, applyPartialTp, nearestCrossedTp, settlePosition } from './paperSettlement';

/** How much worse than the liquidation price a liquidated position closes. */
export const PAPER_LIQUIDATION_SLIPPAGE_BPS = 10;

export interface PaperTick {
    symbol: string;
    timestamp: number;
    /** Set when a past candle is replayed: its open time. Anything opened or changed after that is skipped. */
    barOpenMs?: number;
    price?: number;
    high?: number;
    low?: number;
    open?: number;
    /** The only price that can liquidate a position. Never fill it in from a candle. */
    markPrice?: number;
    /** The current rate. It is charged only when `fundingFrames` is absent. */
    fundingRate?: number | null;
    /**
     * The settlements Binance made (`paperFunding.ts`). When present, even empty, they are the only funding
     * charged. When absent, `fundingRate` is charged every 8 hours UTC.
     */
    fundingFrames?: ReadonlyArray<PaperFundingFrame>;
    /** Live prices of the other held coins, so equity is not measured from their entry prices. */
    markPrices?: Readonly<Record<string, number>>;
}

/** For the account that saves the update, not for the maths here. */
export interface PaperTickOptions {
    captureLiveIndicators: boolean;
    skipWatchBus?: boolean;
}

export interface PaperTickOutcome {
    account: PaperAccount;
    events: PaperEvent[];
    settlements: PaperSettledTrade[];
}

/** One update being worked through. `account` is the copy that will be returned. */
interface TickRun extends PaperTickOutcome {
    tick: PaperTick;
    nowMs: number;
    /** The tick's mark price, when it has a usable one. */
    mark: number | undefined;
    /** Lowest and highest price since the last update, or null when unknown. */
    range: { low: number; high: number } | null;
    /** The mark of every held coin, for equity. */
    marks: Record<string, number>;
}

/** False when a replayed candle began before this order or position, so it says nothing about it. */
const isCovered = ({ tick, nowMs }: TickRun, sinceMs: number): boolean =>
    sinceMs <= (finitePositive(tick.barOpenMs) ? tick.barOpenMs : nowMs);

/** When the position, with its current stop and targets, began. */
const lastChangedAt = (position: PaperPosition): number =>
    Math.max(position.openedAt, ...(position.notes?.changes ?? []).map(change => change.at));

const priceRange = (tick: PaperTick): TickRun['range'] => {
    const low = Number.isFinite(tick.low) ? tick.low : tick.price;
    const high = Number.isFinite(tick.high) ? tick.high : tick.price;
    return finitePositive(low) && finitePositive(high) ? { low, high } : null;
};

const positionFromLimit = (run: TickRun, order: PaperPendingOrder, entryFeeUsd: number): PaperPosition => {
    const { account, tick, nowMs } = run;
    const fillPrice = order.limitPrice;
    const entryContext = order.entryContext && refreshEntryContextOnFill(order.entryContext, {
        fillPrice,
        riskUsd: order.riskUsd,
        equityAtFillUsd: paperEquity(account, run.marks),
        openPositionsAtFill: account.positions.length,
        openPositions: account.positions.map(p => ({ symbol: p.symbol, side: p.side, riskUsd: p.riskUsd })),
        candidate: { symbol: order.symbol, side: order.side, riskUsd: order.riskUsd },
        filledAt: nowMs,
        orderCreatedAt: order.createdAt,
        markPrice: tick.markPrice,
        fundingRate: tick.fundingRate,
    });
    return {
        id: order.id.replace(/^ord-/, 'pos-'),
        symbol: order.symbol,
        side: order.side,
        qty: order.qty,
        entryPrice: fillPrice,
        liquidationPrice: isolatedLiquidationPrice(fillPrice, order.side, order.leverage),
        stopLoss: order.stopLoss,
        takeProfits: [...order.takeProfits],
        leverage: order.leverage,
        marginUsd: order.qty * fillPrice / order.leverage,
        riskUsd: order.riskUsd,
        entryFeeUsd,
        openedAt: nowMs,
        fundingPaidUsd: 0,
        lastFundingSlotMs: nowMs,
        closedQty: 0,
        highPrice: fillPrice,
        lowPrice: fillPrice,
        ...(entryContext ? { entryContext } : {}),
        ...carryNotes(order),
    };
};

/** A limit fills only when price trades through it, not when it just touches, and always at the limit price. */
const fillRestingLimits = (run: TickRun): void => {
    const { account, tick, nowMs, range } = run;
    if (account.killSwitchActive || !range) return;
    for (const order of [...account.pendingOrders]) {
        if (order.symbol !== tick.symbol || !isCovered(run, order.createdAt)) continue;
        const crossed = order.side === 'long' ? range.low < order.limitPrice : range.high > order.limitPrice;
        if (!crossed || account.positions.length >= account.config.maxConcurrentPositions) continue;
        const entryFeeUsd = order.qty * order.limitPrice * (account.config.makerFeeBps / 10_000);
        const position = positionFromLimit(run, order, entryFeeUsd);
        account.cashBalanceUsd -= entryFeeUsd;
        account.positions.push(position);
        account.pendingOrders = account.pendingOrders.filter(o => o.id !== order.id);
        run.events.push({
            type: 'pending_fill',
            symbol: order.symbol,
            positionId: position.id,
            orderId: order.id,
            price: order.limitPrice,
            at: nowMs,
            line: `Paper ${position.side.toUpperCase()} ${position.symbol} · ${order.qty} @ ${roundPrice(order.limitPrice)} · LIMIT`,
        });
    }
};

/** Judged on the mark price alone: a spike in the last traded price does not liquidate. */
const closeIfLiquidated = (run: TickRun, position: PaperPosition): boolean => {
    const { mark } = run;
    if (mark === undefined) return false;
    const isLong = position.side === 'long';
    const reached = isLong ? mark <= position.liquidationPrice : mark >= position.liquidationPrice;
    if (!reached) return false;
    const slip = PAPER_LIQUIDATION_SLIPPAGE_BPS / 10_000;
    const exitPrice = position.liquidationPrice * (isLong ? 1 - slip : 1 + slip);
    applyExit(run.account, position, exitPrice, run.account.config.takerFeeBps, 'liquidation', run.nowMs,
        run.events, run.settlements, 'Paper LIQUIDATION');
    return true;
};

const closeIfStopped = (run: TickRun, position: PaperPosition, low: number, high: number): boolean => {
    const { account, tick } = run;
    const isLong = position.side === 'long';
    const reached = isLong ? low <= position.stopLoss : high >= position.stopLoss;
    if (!reached) return false;
    // `computePaperExitFill` adds the slippage. Adding it here as well would charge it twice.
    const { fillPrice } = computePaperExitFill({
        direction: isLong ? 'Long' : 'Short',
        exitKind: 'sl',
        referencePrice: isLong ? Math.min(position.stopLoss, low) : Math.max(position.stopLoss, high),
        ...(finitePositive(tick.open) ? { barOpen: tick.open } : {}),
        assumptions: {
            feeBps: account.config.takerFeeBps,
            spreadBps: 0,
            slippageBps: PAPER_STOP_SLIPPAGE_BPS,
            gapFillMode: 'gap_open',
        },
    });
    applyExit(account, position, fillPrice, account.config.takerFeeBps, 'sl', run.nowMs,
        run.events, run.settlements, 'Paper SL');
    return true;
};

/** Close all or part of a position that gave back too much of its profit. */
const closeIfProfitFaded = (run: TickRun, position: PaperPosition): void => {
    const { account, nowMs, events, settlements } = run;
    const price = run.mark ?? run.tick.price;
    const fade = evaluateProfitFadeTrigger(position, price);
    if (!fade || !finitePositive(price)) return;
    const notesAfter = clearTriggeredEarlyExitRule(position.notes, 'profit_fade');
    const faded: PaperPosition = {
        ...position,
        notes: { ...notesAfter, closedBy: 'early_exit_rule', closeReason: fade.reason },
    };
    account.positions = account.positions.map(p => (p.id === faded.id ? faded : p));
    const feeBps = account.config.takerFeeBps;
    const partial = fade.closePct < 100
        ? applyPartialManualClose(account, faded, fade.closePct, price, feeBps, nowMs, events, settlements,
            settlePosition, 'Paper EARLY EXIT', notesAfter)
        : null;
    if (!partial) {
        applyExit(account, faded, price, feeBps, 'manual_close', nowMs, events, settlements, 'Paper EARLY EXIT');
    }
};

/** At most one exit per position per update, the worst for the trader first. */
const closeExits = (run: TickRun): void => {
    const { account, tick, nowMs, range } = run;
    for (const position of [...account.positions]) {
        if (position.symbol !== tick.symbol || !isCovered(run, lastChangedAt(position))) continue;
        if (closeIfLiquidated(run, position) || !range) continue;
        // The update that filled a limit also covers prices from before the fill, so they cannot count as profit.
        const filledNow = position.openedAt === nowMs && finitePositive(tick.price);
        const seenLow = filledNow ? tick.price as number : range.low;
        const seenHigh = filledNow ? tick.price as number : range.high;
        Object.assign(position, trackPaperExcursion(position, seenLow, seenHigh));
        if (closeIfStopped(run, position, range.low, range.high)) continue;
        const target = nearestCrossedTp(position, seenLow, seenHigh);
        if (target !== undefined) {
            applyPartialTp(account, position, target, nowMs, run.events, run.settlements);
            continue;
        }
        closeIfProfitFaded(run, position);
    }
};

/** Past the daily loss limit new entries stop. Exits always go through. */
const checkDailyLoss = ({ account, marks, nowMs }: TickRun): void => {
    // A replayed candle from an earlier day says nothing about today's loss.
    if (utcDayKey(nowMs) !== account.dayKey) return;
    const dayStart = account.dayStartEquityUsd;
    const lossPct = dayStart > 0 ? ((dayStart - paperEquity(account, marks)) / dayStart) * 100 : 0;
    if (lossPct >= account.config.dailyDrawdownKillSwitchPct) account.killSwitchActive = true;
};

export const evaluatePaperTick = (account: PaperAccount, tick: PaperTick): PaperTickOutcome => {
    const nowMs = tick.timestamp;
    const mark = finitePositive(tick.markPrice) ? tick.markPrice : undefined;
    const price = mark ?? tick.price;
    const run: TickRun = {
        account: cloneAccount(account),
        events: [],
        settlements: [],
        tick,
        nowMs,
        mark,
        range: priceRange(tick),
        // An update without a usable price must not replace a known mark: the coin would be valued at zero.
        marks: { ...(tick.markPrices ?? {}), ...(finitePositive(price) ? { [tick.symbol]: price } : {}) },
    };
    if (account.config.enabled && Number.isFinite(nowMs)) {
        dayRollover(run.account, nowMs, run.marks);
        fillRestingLimits(run);
        // Before the exits, so a closing receipt includes the funding that was due.
        accruePaperFunding(run.account, nowMs, tick.fundingRate, tick.fundingFrames, mark, run.events, tick.symbol);
        closeExits(run);
        checkDailyLoss(run);
    }
    return { account: run.account, events: run.events, settlements: run.settlements };
};
