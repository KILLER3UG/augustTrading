import { useCallback, useEffect, useState } from 'react';
import { settleDueSignals, settleRefusedSignals } from '../../../services/signals/settleSignals';
import { foldRefusals, readSignalEvents, readSignals, type SignalRefusalRow } from '../../../services/signals/signalLedger';
import { readTrackedPositions } from '../../../services/tracking/positionStore';
import type { SignalRow } from '../../../types/signal';
import type { TrackedPosition } from '../../../types/tracking';

const countSettled = (n: number): string => `Settled ${n} signal${n === 1 ? '' : 's'}`;

interface Signals {
    rows: SignalRow[];
    /** Calls that a rule stopped, with what they would have given. */
    refusals: SignalRefusalRow[];
    trackedBySignal: Record<string, TrackedPosition>;
    trackedError: string | null;
    settling: boolean;
    /** The last result, for the line under the numbers. */
    note: string | null;
    setNote: (note: string) => void;
    settleNow: () => void;
}

/** The saved signals. Those that are due are settled when the list opens, and again on `settleNow`. */
export const useSignals = (user: string): Signals => {
    const [rows, setRows] = useState<SignalRow[]>(() => readSignals(user));
    const [refusals, setRefusals] = useState<SignalRefusalRow[]>(() => foldRefusals(readSignalEvents(user)));
    const [settling, setSettling] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const [trackedBySignal, setTrackedBySignal] = useState<Record<string, TrackedPosition>>({});
    const [trackedError, setTrackedError] = useState<string | null>(null);

    const load = useCallback(() => {
        setRows(readSignals(user));
        setRefusals(foldRefusals(readSignalEvents(user)));
    }, [user]);

    const loadTracked = useCallback(async () => {
        try {
            const read = await readTrackedPositions(user);
            if (!read.ok) {
                setTrackedError(read.error);
                return;
            }
            const signalPositions = read.value.filter(position => position.source === 'signal');
            setTrackedBySignal(Object.fromEntries(signalPositions.map(position => [position.sourceId, position])));
            setTrackedError(null);
        } catch (e) {
            setTrackedError(e instanceof Error ? e.message : String(e));
        }
    }, [user]);

    useEffect(() => {
        let alive = true;
        const settleOnOpen = async (): Promise<void> => {
            try {
                const out = await settleDueSignals(user);
                if (!alive) return;
                load();
                void loadTracked();
                if (out.resolved > 0) setNote(`${countSettled(out.resolved)} against the tape.`);
                else if (out.skipped.some(s => s.reason.startsWith('could not get the prices'))) {
                    setNote('Could not get the prices for some open signals, so they stay open rather than being read as no-entry.');
                }
            } catch { /* The saved signals are shown anyway. */ }
            if (alive) setSettling(false);
        };
        setRows(readSignals(user));
        setSettling(true);
        void loadTracked();
        void settleOnOpen();
        return () => { alive = false; };
    }, [user, load, loadTracked]);

    const settleNow = useCallback(() => {
        const settle = async (): Promise<void> => {
            try {
                const out = await settleDueSignals(user, { force: true });
                load();
                void loadTracked();
                setNote(out.resolved > 0 ? `${countSettled(out.resolved)}.` : 'No signal was ready to settle.');
            } catch {
                setNote('Settlement could not reach the tape; nothing was written.');
            }
            try {
                await settleRefusedSignals(user);
                load();
            } catch { /* The next time tries again. */ }
            setSettling(false);
        };
        setSettling(true);
        setNote(null);
        void settle();
    }, [user, load, loadTracked]);

    return { rows, refusals, trackedBySignal, trackedError, settling, note, setNote, settleNow };
};
