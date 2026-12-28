import { useEffect, useState } from 'react';
import { readDiagnoses, readDiagnosisQueue, readTrackedPositions } from '../../../services/tracking/positionStore';
import type { DiagnosisQueueItem, TrackedDiagnosis, TrackedPosition } from '../../../types/tracking';
import { getActiveUsername } from '../../../utils/activeUser';

export interface TrackedRecord {
    phase: 'ready';
    position: TrackedPosition;
    /** The newest one. */
    diagnosis: TrackedDiagnosis | null;
    diagnosisCount: number;
    queueItem: DiagnosisQueueItem | null;
    /** What could not be read. The rest is shown anyway. */
    problems: string[];
}

type LoadState =
    | { phase: 'loading' }
    | { phase: 'none' }
    | { phase: 'error'; message: string }
    | TrackedRecord;

/** The trade's tracked position, its newest diagnosis and its place in the queue. `none` when it was never tracked. */
export const useTrackedRecord = (tradeId: string, username?: string): LoadState => {
    const [state, setState] = useState<LoadState>({ phase: 'loading' });

    useEffect(() => {
        let alive = true;
        const user = username || getActiveUsername();
        setState({ phase: 'loading' });
        void (async () => {
            const [positions, diagnoses, queue] = await Promise.all([
                readTrackedPositions(user),
                readDiagnoses(user),
                readDiagnosisQueue(user),
            ]);
            if (!alive) return;
            if (!positions.ok) {
                setState({ phase: 'error', message: positions.error });
                return;
            }
            const position = positions.value.find(p => p.source === 'journal' && p.sourceId === tradeId);
            if (!position) {
                setState({ phase: 'none' });
                return;
            }
            const problems: string[] = [];
            if (!diagnoses.ok) problems.push(`post-mortems: ${diagnoses.error}`);
            if (!queue.ok) problems.push(`diagnosis queue: ${queue.error}`);

            const ownDiagnoses = (diagnoses.ok ? diagnoses.value : [])
                .filter(d => d.tradeId === position.id)
                .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
            const queueItem = (queue.ok ? queue.value : []).find(item => item.tradeId === position.id) ?? null;

            setState({
                phase: 'ready',
                position,
                diagnosis: ownDiagnoses[0] ?? null,
                diagnosisCount: ownDiagnoses.length,
                queueItem,
                problems,
            });
        })().catch(e => {
            if (alive) setState({ phase: 'error', message: e instanceof Error ? e.message : String(e) });
        });
        return () => { alive = false; };
    }, [tradeId, username]);

    return state;
};
