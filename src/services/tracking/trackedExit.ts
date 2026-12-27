/**
 * How a tracked position ended, read from closed bars.
 *
 * The verdict comes from the same code as the rest of the app: a signal uses the signal ledger's resolver, a
 * journal trade uses the backtest's outcome engine. This file adds the fill price when a bar opens past a
 * level (a stop fills worse, a target better), the cost, and the record that is stored.
 *
 * When one bar touches both levels, the stop counts first. Only a complete 1m series can change that order.
 */

import type { Kline } from '../../types';
import type { TrackedExit, TrackedPosition } from '../../types/tracking';
import type { SignalCandle } from '../signals/signalResolver';
import { resolveSignal } from '../signals/signalResolver';
import { realizedRFromPrices, resolveOutcomeFromScan, scanTradeOutcome } from '../backtesting/outcomeEngine';
import { netRiskReward, stopDistancePercent } from '../../utils/netRiskReward';
import { computePaperEntryFill, computePaperExitFill, computePaperNetR } from './paperExecution';
import { finite, isLong, rAtPrice, round6 } from './positionBasics';
import { barIndexAt, confirmedEntryIndex, firstTouchIndex, usableBar } from './trackedPath';

interface ExitDecision {
    exit: TrackedExit;
    status: 'closed' | 'expired' | 'cancelled';
    /** Bar indexes, or -1 when there is no such bar. */
    exitIndex: number;
    entryIndex: number;
    discrepancy?: string;
}

type TradeScan = ReturnType<typeof scanTradeOutcome>;

/** An exit record with the plain defaults: one level touched, no gap, R not measured. */
const exitRecord = (
    fields: Pick<TrackedExit, 'reason' | 'price' | 'at' | 'barsRead'> & Partial<TrackedExit>,
): TrackedExit => ({
    sameCandle: 'single-level',
    ambiguous: false,
    gapAtOpen: false,
    realizedR: null,
    costR: null,
    netR: null,
    slippageModeled: false,
    ...fields,
});

/** A plan that never became a trade. It keeps a record but has no R. */
const cancelledPlan = (
    position: TrackedPosition,
    reason: 'expiry' | 'manual',
    barsRead: number,
    now: number,
    discrepancy: string,
    entryIndex = -1,
): ExitDecision => ({
    status: 'cancelled',
    exitIndex: -1,
    entryIndex,
    exit: exitRecord({ reason, price: position.entry, at: now, barsRead }),
    discrepancy,
});

/** The fill at a level: the bar's open when the bar opened past it, else the level. */
const gapAdjustedFill = (
    bar: Kline | undefined | null,
    level: number,
    long: boolean,
    kind: 'stop' | 'target',
): { price: number; gapped: boolean } => {
    if (!bar || !finite(bar.open) || !finite(level)) return { price: level, gapped: false };
    const opensBelow = bar.open < level;
    const opensAbove = bar.open > level;
    const gapped = (kind === 'stop') === long ? opensBelow : opensAbove;
    return gapped ? { price: bar.open, gapped: true } : { price: level, gapped: false };
};

/** Round-trip cost and net R under the fee-only cost model. Null when the cost is not known. */
const feeOnlyR = (position: TrackedPosition, grossR: number | null): { costR: number | null; netR: number | null } => {
    if (grossR === null) return { costR: null, netR: null };
    const cost = netRiskReward({ grossR, stopDistancePct: stopDistancePercent(position.entry, position.stop) });
    return cost.known ? { costR: cost.costR, netR: cost.netR } : { costR: null, netR: null };
};

/** The simulated fill and R of a paper trade. Fees, spread and slippage are in the cost. */
const paperExit = (
    position: TrackedPosition,
    exitKind: 'tp' | 'sl' | 'manual',
    exitPrice: number,
    entryOpen?: number,
    exitOpen?: number,
): Pick<TrackedExit, 'price' | 'realizedR' | 'costR' | 'netR' | 'slippageModeled'> & { gapped: boolean } => {
    const direction = isLong(position) ? 'Long' : 'Short';
    const assumptions = position.fillAssumptions;
    const entry = computePaperEntryFill({ direction, referencePrice: position.entry, barOpen: entryOpen, assumptions });
    const exit = computePaperExitFill({ direction, exitKind, referencePrice: exitPrice, barOpen: exitOpen, assumptions });
    // R uses the prices before spread and slippage, because `costR` already charges them once.
    const r = computePaperNetR({
        entryPrice: entry.gapAdjusted && entryOpen !== undefined ? entryOpen : entry.referencePrice,
        exitPrice: exit.gapAdjusted && exitOpen !== undefined ? exitOpen : exit.referencePrice,
        stopPrice: position.stop,
        direction,
        assumptions,
    });
    return {
        price: exit.fillPrice,
        realizedR: r.grossR,
        costR: r.costR,
        netR: r.netR,
        slippageModeled: true,
        gapped: entry.gapAdjusted || exit.gapAdjusted,
    };
};

// ─── Signals ───────────────────────────────────────────────────────────────

/** The exit of a tracked signal, or null while it is still running. */
export const signalExit = (
    position: TrackedPosition,
    bars: readonly Kline[],
    drill: readonly SignalCandle[],
    now: number,
): ExitDecision | null => {
    const target = position.targets[0];
    if (!finite(target)) return null;
    const draft = resolveSignal(
        {
            direction: position.direction,
            entry: position.entry,
            stop: position.stop,
            target,
            emittedAt: position.openedAt,
            expiresAt: position.expiresAt ?? now,
        },
        bars,
        drill,
        now,
    );
    if (draft === null) return null;
    if (draft.status === 'never_triggered') {
        return cancelledPlan(position, 'expiry', bars.length, now, 'entry never triggered');
    }

    const long = isLong(position);
    const reason = draft.status === 'won' ? 'target' : draft.status === 'lost' ? 'stop' : 'expiry';
    const exitIndex = draft.exitAt !== undefined ? barIndexAt(bars, draft.exitAt) : bars.length - 1;
    const exitBar = exitIndex >= 0 ? bars[exitIndex] : null;
    const level = reason === 'target' ? target : position.stop;
    const fill = exitBar && reason !== 'expiry'
        ? gapAdjustedFill(exitBar, level, long, reason)
        : { price: draft.exitPrice ?? level, gapped: false };
    const realizedR = reason === 'expiry'
        ? rAtPrice(position, fill.price)
        : realizedRFromPrices(position.entry, position.stop, fill.price, long);
    const costR = draft.feeR;

    return {
        status: draft.status === 'expired' ? 'expired' : 'closed',
        exitIndex,
        entryIndex: firstTouchIndex(position, bars),
        exit: exitRecord({
            reason,
            price: fill.price,
            at: exitBar?.time ?? draft.exitAt ?? now,
            sameCandle: draft.ambiguous ? 'stop-first' : draft.path === '1m' ? 'ordered-1m' : 'single-level',
            ambiguous: draft.ambiguous,
            gapAtOpen: fill.gapped,
            barsRead: bars.length,
            realizedR,
            costR: finite(costR) ? round6(costR) : null,
            netR: realizedR !== null && finite(costR) ? round6(realizedR - costR) : null,
        }),
    };
};

// ─── Journal trades ────────────────────────────────────────────────────────

/** Run the outcome engine over the bars. Null when a confirmed entry has no bar yet. */
const scanJournal = (position: TrackedPosition, bars: readonly Kline[]): TradeScan | null => {
    const startIndex = position.entryConfirmed ? confirmedEntryIndex(position, bars) : undefined;
    if (startIndex !== undefined && startIndex < 0) return null;
    return scanTradeOutcome(
        bars as Kline[],
        position.entry,
        position.stop,
        position.targets,
        isLong(position),
        { excludeFormingCandle: false, ...(startIndex !== undefined ? { startIndex } : {}) },
    );
};

/** The bar that filled a journal plan which is still running, or -1. */
export const journalEntryIndex = (position: TrackedPosition, bars: readonly Kline[]): number =>
    scanTradeOutcome(bars as Kline[], position.entry, position.stop, position.targets, isLong(position), {
        excludeFormingCandle: false,
    }).entryTriggeredAtIndex;

/**
 * The average fill of a winning trade. Half closes at the first target; the other half at the last target hit,
 * or at breakeven when price came back.
 */
const winningFill = (
    position: TrackedPosition,
    bars: readonly Kline[],
    scan: TradeScan,
): { price: number; gapped: boolean; exitIndex: number } | null => {
    const firstHit = scan.tpHits[0];
    const lastHit = scan.tpHits[scan.tpHits.length - 1];
    if (!firstHit || !lastHit) return null;
    const long = isLong(position);
    const first = gapAdjustedFill(bars[firstHit.candleIndex], firstHit.price, long, 'target');
    const last = gapAdjustedFill(bars[lastHit.candleIndex], lastHit.price, long, 'target');
    let price = last.price;
    if (scan.tpHits.length > 1) price = (first.price + last.price) / 2;
    else if (scan.breakevenHit && finite(scan.breakevenPrice)) price = (first.price + scan.breakevenPrice) / 2;
    return { price, gapped: last.gapped || first.gapped, exitIndex: lastHit.candleIndex };
};

const losingFill = (
    position: TrackedPosition,
    bars: readonly Kline[],
    scan: TradeScan,
): { price: number; gapped: boolean; exitIndex: number } => {
    const level = scan.extendedSlExceeded ? scan.extendedSlPrice : position.stop;
    const decidingIndex = scan.extendedSlExceeded ? scan.slExceededIndex : scan.slTouchIndex;
    const exitIndex = decidingIndex ?? scan.slTouchIndex ?? bars.length - 1;
    return { ...gapAdjustedFill(bars[exitIndex], level, isLong(position), 'stop'), exitIndex };
};

/** A trade that ran past its expiry closes at the last close. */
const expiredTrade = (
    position: TrackedPosition,
    bars: readonly Kline[],
    entryIndex: number,
): ExitDecision | null => {
    const lastIndex = bars.length - 1;
    const last = bars[lastIndex];
    if (!last || !usableBar(last)) return null;
    const realizedR = rAtPrice(position, last.close);
    return {
        status: 'expired',
        exitIndex: lastIndex,
        entryIndex,
        exit: exitRecord({
            reason: 'expiry',
            price: last.close,
            at: last.time,
            barsRead: bars.length,
            realizedR,
            ...feeOnlyR(position, realizedR),
        }),
    };
};

/** The exit of a tracked journal trade, or null while it is still running. */
export const journalExit = (
    position: TrackedPosition,
    bars: readonly Kline[],
    now: number,
): ExitDecision | null => {
    const scan = scanJournal(position, bars);
    if (!scan) return null;
    const resolution = resolveOutcomeFromScan(scan);
    const entryIndex = scan.entryTriggeredAtIndex;
    const expired = position.expiresAt !== undefined && now >= position.expiresAt;

    if (resolution.outcome === 'INVALID') {
        return cancelledPlan(
            position, 'manual', bars.length, now, resolution.invalidReason ?? 'invalid plan', entryIndex,
        );
    }
    if (!scan.entryTriggered) {
        return expired ? cancelledPlan(position, 'expiry', bars.length, now, 'entry never triggered') : null;
    }
    if (resolution.outcome === 'OPEN') {
        return expired ? expiredTrade(position, bars, entryIndex) : null;
    }

    const win = resolution.outcome === 'WIN';
    const fill = win ? winningFill(position, bars, scan) : losingFill(position, bars, scan);
    if (!fill) return null;
    const exitBar = bars[fill.exitIndex];
    const bothTouched = scan.slTouched && scan.tpHits.some(hit => hit.candleIndex === scan.slTouchIndex);
    const base = {
        reason: win ? 'target' as const : 'stop' as const,
        at: exitBar?.time ?? now,
        sameCandle: bothTouched ? 'stop-first' as const : 'single-level' as const,
        ambiguous: bothTouched,
        barsRead: bars.length,
    };

    if (position.simulated === true) {
        const entryBar = entryIndex >= 0 ? bars[entryIndex] : undefined;
        const { gapped, ...paper } = paperExit(
            position, win ? 'tp' : 'sl', fill.price, entryBar?.open, exitBar?.open,
        );
        return {
            status: 'closed',
            exitIndex: fill.exitIndex,
            entryIndex,
            exit: exitRecord({ ...base, ...paper, gapAtOpen: fill.gapped || gapped }),
        };
    }

    const realizedR = realizedRFromPrices(position.entry, position.stop, fill.price, isLong(position));
    return {
        status: 'closed',
        exitIndex: fill.exitIndex,
        entryIndex,
        exit: exitRecord({
            ...base,
            price: fill.price,
            gapAtOpen: fill.gapped,
            realizedR,
            ...feeOnlyR(position, realizedR),
        }),
    };
};

// ─── Manual close ──────────────────────────────────────────────────────────

/** The exit record of a close at a price someone chose. Signals and journal trades use the same cost model here. */
export const manualExit = (position: TrackedPosition, price: number, at: number): TrackedExit => {
    const base = { reason: 'manual' as const, at, barsRead: position.barsRead };
    if (position.simulated === true) {
        const { gapped, ...paper } = paperExit(position, 'manual', price);
        return exitRecord({ ...base, ...paper, gapAtOpen: gapped });
    }
    const realizedR = realizedRFromPrices(position.entry, position.stop, price, isLong(position));
    const { costR, netR } = feeOnlyR(position, realizedR);
    return exitRecord({ ...base, price, realizedR, costR: finite(costR) ? round6(costR) : null, netR });
};
