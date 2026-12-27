/**
 * Keeps a tracked journal trade and its journal row in step.
 *
 * - A row the trader or the autopilot already settled wins. A disagreement is written to `discrepancy`.
 * - A row still pending gets the tracker's exit through the journal's own save path. Only a successful write
 *   sets `journalSettledAt`; until then every pass tries again.
 */

import type { Kline } from '../../types';
import type { JournalOutcomeSnapshot, TrackedExit, TrackedPosition } from '../../types/tracking';
import { hasJournalOutcomeBridge, readJournalOutcome, settleJournalTrade } from './journalOutcomeBridge';
import { isJournalSettled, journalSettlementFromPosition } from './journalTracking';
import { isTerminal, TRACKED_BAR_MS } from './positionBasics';
import { readTrackedPositions, saveTrackedPosition } from './positionStore';
import { advancePosition, closePositionManually, type AdvanceResult } from './positionTracker';

type JournalOutcome = JournalOutcomeSnapshot['outcome'];

const neverTraded = (outcome: JournalOutcome): boolean => outcome === 'ENTRY_NOT_HIT' || outcome === 'SKIPPED';

/** When the row was settled, or `fallback` when the row does not say. */
const settledTime = (snapshot: JournalOutcomeSnapshot | null, fallback: number): number => {
    const parsed = snapshot?.resolvedAt ? Date.parse(snapshot.resolvedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : fallback;
};

/** The note for a row that says win where the tracker saw the stop, or loss where it saw the target. */
const exitDisagreement = (outcome: JournalOutcome, exit: TrackedExit | undefined): { discrepancy?: string } => {
    const disagrees = (outcome === 'WIN' && exit?.reason === 'stop') || (outcome === 'LOSS' && exit?.reason === 'target');
    return disagrees
        ? { discrepancy: `journal row settled ${outcome}; tracker exited ${exit?.reason} at ${exit?.price}` }
        : {};
};

/** Close a running position because its row is already settled, at the last close the tracker has. */
const closeForSettledRow = (
    position: TrackedPosition,
    outcome: JournalOutcome,
    last: Kline,
    settledAt: number,
): TrackedPosition => {
    // A settled row means the trade was taken, even if the tracker never saw the entry.
    const wasPending = position.status === 'pending_entry';
    const open = wasPending ? { ...position, status: 'open' as const, entryConfirmed: true } : position;
    const closed = closePositionManually(open, last.close, last.time + TRACKED_BAR_MS);
    const r = closed.exit?.realizedR;
    let discrepancy: string | undefined;
    if (wasPending) {
        discrepancy = `journal row settled ${outcome} before the tracker saw an entry; closed at the last close (${r ?? '—'}R)`;
    } else if (r !== null && r !== undefined && ((outcome === 'WIN' && r < 0) || (outcome === 'LOSS' && r > 0))) {
        discrepancy = `journal row settled ${outcome}; tracker marked the last close at ${r}R`;
    }
    return { ...closed, journalSettledAt: settledAt, ...(discrepancy ? { discrepancy } : {}) };
};

/** The row is settled: make the position agree with it. */
const followSettledRow = (
    advanced: AdvanceResult,
    outcome: JournalOutcome,
    settledAt: number,
    bars: readonly Kline[],
    now: number,
): AdvanceResult => {
    const { position } = advanced;
    if (neverTraded(outcome)) {
        return {
            position: {
                ...position,
                status: 'cancelled',
                closedAt: position.closedAt ?? now,
                journalSettledAt: settledAt,
            },
            closed: true,
            exitedNow: false,
        };
    }
    if (!isTerminal(position)) {
        const last = bars[bars.length - 1];
        if (!last) return advanced;
        return { position: closeForSettledRow(position, outcome, last, settledAt), closed: true, exitedNow: true };
    }
    return {
        position: {
            ...position,
            journalSettledAt: settledAt,
            ...(position.status === 'cancelled'
                ? { discrepancy: `journal row settled ${outcome} but the tracker never triggered` }
                : exitDisagreement(outcome, position.exit)),
        },
        closed: true,
        exitedNow: false,
    };
};

/** Move a journal position over its bars, then bring it and its row into agreement. */
export const advanceJournalPosition = async (
    position: TrackedPosition,
    bars: readonly Kline[],
    now: number,
): Promise<AdvanceResult> => {
    const advanced = advancePosition({ position, bars, now });
    const snapshot = readJournalOutcome(position.sourceId);
    if (snapshot && isJournalSettled(snapshot.outcome)) {
        return followSettledRow(advanced, snapshot.outcome, settledTime(snapshot, now), bars, now);
    }

    const settlement = isTerminal(advanced.position) ? journalSettlementFromPosition(advanced.position) : null;
    if (!settlement) return advanced;
    const wrote = await settleJournalTrade(position.sourceId, settlement);
    if (!wrote.ok) {
        const discrepancy = `journal settlement pending: ${wrote.error ?? 'unknown error'}`;
        return { ...advanced, position: { ...advanced.position, discrepancy } };
    }
    return {
        position: { ...advanced.position, journalSettledAt: Date.now() },
        closed: true,
        exitedNow: advanced.exitedNow,
    };
};

/** What to store for a closed position whose row was not settled yet. Null means try again on the next pass. */
const settledDebt = async (position: TrackedPosition, exit: TrackedExit): Promise<TrackedPosition | null> => {
    const snapshot = readJournalOutcome(position.sourceId);
    const settledAt = settledTime(snapshot, Date.now());
    if (snapshot === null || neverTraded(snapshot.outcome)) {
        return {
            ...position,
            status: 'cancelled',
            exit: undefined,
            journalSettledAt: settledAt,
            discrepancy: snapshot === null
                ? 'journal row no longer exists; the tracker position was closed as orphaned'
                : `journal row settled ${snapshot.outcome}; the tracker exit was discarded`,
        };
    }
    if (snapshot.outcome === 'WIN' || snapshot.outcome === 'LOSS') {
        return { ...position, journalSettledAt: settledAt, ...exitDisagreement(snapshot.outcome, exit) };
    }
    const settlement = journalSettlementFromPosition(position);
    if (!settlement) return null;
    const wrote = await settleJournalTrade(position.sourceId, settlement);
    return wrote.ok ? { ...position, journalSettledAt: Date.now() } : null;
};

/**
 * Settle positions that closed on an earlier pass while the journal could not take the result. Closed positions
 * are not fetched again, so without this they would wait forever. A deleted row is not brought back.
 */
export const settleClosedJournalDebts = async (user: string): Promise<number> => {
    if (!hasJournalOutcomeBridge()) return 0;
    const positions = await readTrackedPositions(user);
    if (!positions.ok) return 0;
    let settled = 0;
    for (const position of positions.value) {
        if (!isUnsettledJournalClose(position)) continue;
        const next = await settledDebt(position, position.exit);
        if (!next) continue;
        const saved = await saveTrackedPosition(user, next);
        if (saved.ok) settled += 1;
    }
    return settled;
};

/** A closed journal trade whose row does not have the result yet. */
export const isUnsettledJournalClose = (
    position: TrackedPosition,
): position is TrackedPosition & { exit: TrackedExit } =>
    position.source === 'journal' && position.exit !== undefined && position.journalSettledAt === undefined;
