/** Keeps tracked positions in step with the signal ledger: starts tracking new signals and copies its results. */

import type { SignalRow } from '../../types/signal';
import { readSignals } from '../signals/signalLedger';
import { readDiagnoses, readDiagnosisQueue, readTrackedPositions, saveTrackedPosition } from './positionStore';
import { applySignalResolution, isSignalAdoptable, trackedPositionFromSignal } from './signalTracking';

const MAX_ADOPT_PER_PASS = 8;

interface AdoptionResult {
    adopted: number;
    /** Signals left for the next pass. */
    remaining: number;
    error?: string;
}

/** Start tracking signals that have no position yet: open ones first, then the newest. */
export const adoptSignals = async (user: string, now: number): Promise<AdoptionResult> => {
    const rows = readSignals(user);
    const positions = await readTrackedPositions(user);
    if (!positions.ok) return { adopted: 0, remaining: 0, error: positions.error };

    const positionIds = new Set(positions.value.map(p => p.id));
    const possiblyNew = rows.some(row =>
        isSignalAdoptable(row, now) && !positionIds.has(`signal-${row.signal.id}`));
    if (!possiblyNew) return { adopted: 0, remaining: 0 };

    // An old position may have been removed from the store. Its diagnosis or queue row shows it was tracked before.
    const diagnoses = await readDiagnoses(user);
    if (!diagnoses.ok) return { adopted: 0, remaining: 0, error: diagnoses.error };
    const queue = await readDiagnosisQueue(user);
    if (!queue.ok) return { adopted: 0, remaining: 0, error: queue.error };
    const knownIds = new Set<string>([
        ...positionIds,
        ...diagnoses.value.map(d => d.tradeId),
        ...queue.value.map(q => q.tradeId),
    ]);
    const candidates = rows
        .filter(row => !knownIds.has(`signal-${row.signal.id}`) && isSignalAdoptable(row, now))
        .sort((a, b) => {
            const openDelta = (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1);
            return openDelta !== 0 ? openDelta : b.signal.emittedAt - a.signal.emittedAt;
        });

    let adopted = 0;
    for (const row of candidates.slice(0, MAX_ADOPT_PER_PASS)) {
        const saved = await saveTrackedPosition(user, trackedPositionFromSignal(row.signal));
        if (saved.ok) adopted += 1;
        else console.warn('[Tracker] could not adopt signal:', saved.error);
    }
    return { adopted, remaining: Math.max(0, candidates.length - adopted) };
};

/** Copy each resolved ledger row onto its position. Needs no network, so it also covers positions this pass skipped. */
export const reconcileSignals = async (user: string): Promise<number> => {
    const rows = readSignals(user);
    if (rows.length === 0) return 0;
    const bySignalId = new Map<string, SignalRow>(rows.map(row => [row.signal.id, row]));
    const positions = await readTrackedPositions(user);
    if (!positions.ok) return 0;
    let changed = 0;
    for (const position of positions.value) {
        if (position.source !== 'signal') continue;
        const row = bySignalId.get(position.sourceId);
        if (!row) continue;
        const applied = applySignalResolution(position, row);
        if (!applied.changed) continue;
        const saved = await saveTrackedPosition(user, applied.position);
        if (saved.ok) changed += 1;
    }
    return changed;
};
