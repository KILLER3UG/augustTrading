/**
 * Follows every tracked position until it closes, on a 60-second timer.
 *
 * A pass adopts new signals, moves open positions over closed 5m bars, copies the signal ledger's results,
 * settles journal rows and queues a post-mortem for each real close. Work over the per-pass limits waits for the
 * next pass. The timer stops when there is nothing left to follow and starts again when a plan or signal is
 * registered. On mobile it also stops while the app is in the background.
 */

import { Capacitor } from '@capacitor/core';
import type { SignalRecord } from '../../types/signal';
import type { DiagnosisQueueItem, TrackedPosition } from '../../types/tracking';
import { readSignals } from '../signals/signalLedger';
import { getActiveUsername } from '../../utils/activeUser';
import { isDiagnosisDue } from './diagnosisQueue';
import { isTerminal, TRACKED_BAR_MS } from './positionBasics';
import {
    readDiagnosisQueue,
    readTrackedPositions,
    saveTrackedPosition,
    writeDiagnosisQueue,
} from './positionStore';
import { advancePosition, type AdvanceResult } from './positionTracker';
import { runDiagnosisPass } from './postMortemDiagnosis';
import { trackedPositionFromSignal } from './signalTracking';
import { fetchJournalBars, fetchSignalBars, fetchSignalDrill } from './trackerBars';
import { advanceJournalPosition, isUnsettledJournalClose, settleClosedJournalDebts } from './trackerJournal';
import { adoptSignals, reconcileSignals } from './trackerSignals';

const PASS_INTERVAL_MS = 60_000;
const MAX_FETCH_PER_PASS = 4;

interface TrackerPassResult {
    adopted: number;
    adoptRemaining: number;
    attempted: number;
    advanced: number;
    reconciled: number;
    closed: number;
    journalSettled: number;
    queued: number;
    diagnosed: number;
    diagnosisRefused: number;
    skipped: { positionId: string; reason: string }[];
}

interface TrackingRegistrationResult {
    ok: boolean;
    already?: boolean;
    position?: TrackedPosition;
    error?: string;
}

let activeUser: string | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let passPromise: Promise<TrackerPassResult> | null = null;
let passGeneration = 0;
let lifecycleRegistered = false;

const emptyResult = (): TrackerPassResult => ({
    adopted: 0,
    adoptRemaining: 0,
    attempted: 0,
    advanced: 0,
    reconciled: 0,
    closed: 0,
    journalSettled: 0,
    queued: 0,
    diagnosed: 0,
    diagnosisRefused: 0,
    skipped: [],
});

/** Run a pass without waiting for it, so a slow fetch blocks nothing. */
const startPass = (user: string, label: string): void => {
    void runTrackerPass(user).catch(err => {
        console.warn(`[Tracker] ${label} failed:`, err instanceof Error ? err.message : err);
    });
};

const ensureLoop = (): void => {
    if (timer || !activeUser) return;
    timer = setInterval(() => {
        if (activeUser) startPass(activeUser, 'pass');
    }, PASS_INTERVAL_MS);
};

const stopLoop = (): void => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
};

/** Stop the timer. A pass that is already running finishes in its own user's store. */
export const resetTracker = (): void => {
    activeUser = null;
    stopLoop();
    passGeneration += 1;
    passPromise = null;
};

const registerLifecycle = (): void => {
    if (lifecycleRegistered) return;
    lifecycleRegistered = true;
    if (!Capacitor.isNativePlatform()) return;
    void (async () => {
        try {
            const { App } = await import('@capacitor/app');
            App.addListener('appStateChange', ({ isActive }) => {
                if (!activeUser) return;
                if (isActive) {
                    ensureLoop();
                    startPass(activeUser, 'resume pass');
                } else {
                    stopLoop();
                }
            });
        } catch (err) {
            console.warn('[Tracker] native lifecycle not registered:', err);
        }
    })();
};

/** Start the tracker for a profile. It does not wait for the first pass. */
export const initTracker = async (username: string): Promise<void> => {
    if (activeUser !== username) {
        resetTracker();
        activeUser = username;
        registerLifecycle();
    }
    ensureLoop();
    startPass(username, 'first pass');
};

/** Store a new position unless its id is already there, and make sure the timer runs. */
const registerPosition = async (
    position: TrackedPosition,
    user: string,
): Promise<TrackingRegistrationResult> => {
    const existing = await readTrackedPositions(user);
    if (!existing.ok) return { ok: false, error: existing.error };
    if (existing.value.some(p => p.id === position.id)) return { ok: true, already: true, position };
    const saved = await saveTrackedPosition(user, position);
    if (!saved.ok) return { ok: false, error: saved.error };
    if (activeUser === user) ensureLoop();
    return { ok: true, position };
};

/** Start tracking a signal that was just sent. */
export const registerSignalForTracking = async (
    signal: SignalRecord,
    user: string = getActiveUsername(),
): Promise<TrackingRegistrationResult> => registerPosition(trackedPositionFromSignal(signal), user);

/** Start tracking a pending journal plan. */
export const registerJournalPositionForTracking = async (
    position: TrackedPosition,
    user: string = getActiveUsername(),
): Promise<TrackingRegistrationResult> => registerPosition(position, user);

interface QueueResult { queued: number; error?: string }

/** Queue a post-mortem for every real close that has none. */
const queueDiagnoses = async (user: string): Promise<QueueResult> => {
    const positions = await readTrackedPositions(user);
    if (!positions.ok) return { queued: 0, error: positions.error };
    const queue = await readDiagnosisQueue(user);
    if (!queue.ok) return { queued: 0, error: queue.error };
    const known = new Set(queue.value.map(item => item.tradeId));
    const additions: DiagnosisQueueItem[] = positions.value
        .filter(position =>
            position.status !== 'cancelled'
            && position.exit !== undefined
            && !position.diagnosisId
            // A journal trade waits until its row is settled, so the post-mortem and the row agree.
            && (position.source === 'signal' || position.journalSettledAt !== undefined)
            && !known.has(position.id))
        .map(position => ({
            id: `diag-${position.id}`,
            tradeId: position.id,
            source: position.source,
            queuedAt: Date.now(),
            attempts: 0,
            status: 'pending' as const,
        }));
    if (additions.length === 0) return { queued: 0 };
    const wrote = await writeDiagnosisQueue(user, [...queue.value, ...additions]);
    return wrote.ok ? { queued: additions.length } : { queued: 0, error: wrote.error };
};

/** True while something still needs the timer. A failed read counts as work, so the next pass tries again. */
const hasWork = async (user: string, adoptRemaining: number): Promise<boolean> => {
    if (adoptRemaining > 0) return true;
    if (readSignals(user).some(row => row.status === 'open')) return true;
    const positions = await readTrackedPositions(user);
    if (!positions.ok) return true;
    if (positions.value.some(position => !isTerminal(position) || isUnsettledJournalClose(position))) return true;
    const queue = await readDiagnosisQueue(user);
    return queue.ok && queue.value.some(isDiagnosisDue);
};

/** Read the bars for one position and move it forward. A string is the reason it was skipped. */
const advanceOne = async (position: TrackedPosition, now: number): Promise<AdvanceResult | string> => {
    if (position.source === 'journal') {
        const bars = await fetchJournalBars(position);
        if (bars.length === 0) return 'no closed 5m tape for this journal position';
        return advanceJournalPosition(position, bars, now);
    }
    const bars = await fetchSignalBars(position);
    if (!bars) return 'the tape does not reach back to the emission';
    const advanced = advancePosition({ position, bars, now });
    const exit = advanced.position.exit;
    if (!exit?.ambiguous) return advanced;
    // One 5m bar touched both levels. The 1m bars may show which came first; if not, the stop counts.
    const drill = await fetchSignalDrill(position, exit.at);
    if (drill.length === 0) return advanced;
    const ordered = advancePosition({ position, bars, drill, now });
    return ordered.position.exit && !ordered.position.exit.ambiguous ? ordered : advanced;
};

/** Move the open positions that can have a new closed bar, longest-waiting first. */
const advanceOpenPositions = async (
    user: string,
    positions: readonly TrackedPosition[],
    now: number,
    result: TrackerPassResult,
): Promise<void> => {
    const due = positions
        .filter(position => !isTerminal(position) && now >= position.cursor.lastClosedBarTime + TRACKED_BAR_MS)
        .sort((a, b) => a.cursor.lastClosedBarTime - b.cursor.lastClosedBarTime)
        .slice(0, MAX_FETCH_PER_PASS);

    for (const position of due) {
        result.attempted += 1;
        const skip = (reason: string): void => { result.skipped.push({ positionId: position.id, reason }); };
        try {
            const advanced = await advanceOne(position, now);
            if (typeof advanced === 'string') {
                skip(advanced);
                continue;
            }
            const saved = await saveTrackedPosition(user, advanced.position);
            if (!saved.ok) {
                skip(saved.error);
                continue;
            }
            result.advanced += 1;
            if (isTerminal(advanced.position)) result.closed += 1;
        } catch (err) {
            skip(err instanceof Error ? err.message : String(err));
        }
    }
};

const runPass = async (user: string): Promise<TrackerPassResult> => {
    const result = emptyResult();
    const skipAll = (reason: string): void => { result.skipped.push({ positionId: '*', reason }); };
    const now = Date.now();

    const adoption = await adoptSignals(user, now);
    result.adopted = adoption.adopted;
    result.adoptRemaining = adoption.remaining;
    if (adoption.error) skipAll(`signal adoption: ${adoption.error}`);

    const read = await readTrackedPositions(user);
    if (!read.ok) {
        skipAll(read.error);
        return result;
    }
    await advanceOpenPositions(user, read.value, now, result);

    result.reconciled = await reconcileSignals(user);
    result.journalSettled = await settleClosedJournalDebts(user);
    const queued = await queueDiagnoses(user);
    result.queued = queued.queued;
    if (queued.error) skipAll(`diagnosis queue: ${queued.error}`);

    const diagnosis = await runDiagnosisPass(user);
    result.diagnosed = diagnosis.diagnosed;
    result.diagnosisRefused = diagnosis.refused;

    if (activeUser === user && !(await hasWork(user, result.adoptRemaining))) stopLoop();
    return result;
};

/** One tracker pass. Calls made while a pass is running get that pass. */
export const runTrackerPass = async (
    user: string = getActiveUsername(),
): Promise<TrackerPassResult> => {
    if (passPromise) return passPromise;
    const generation = passGeneration;
    passPromise = runPass(user).finally(() => {
        // After a profile switch the lock belongs to a newer pass.
        if (generation === passGeneration) passPromise = null;
    });
    return passPromise;
};
