/** Which queued diagnoses run next. The queue itself is stored by `positionStore.ts`. */

import type { DiagnosisQueueItem } from '../../types/tracking';

const DIAGNOSIS_BATCH_CAP = 3;
export const MAX_DIAGNOSIS_ATTEMPTS = 3;
const DIAGNOSIS_STALE_MS = 10 * 60_000;

/** True for an item that still needs a model call. */
export const isDiagnosisDue = (item: DiagnosisQueueItem): boolean =>
    item.status === 'pending' || (item.status === 'failed' && item.attempts < MAX_DIAGNOSIS_ATTEMPTS);

/** Put back items left as `running` when the app closed during the call. */
export const requeueStaleDiagnoses = (
    queue: readonly DiagnosisQueueItem[],
    now: number = Date.now(),
    staleMs: number = DIAGNOSIS_STALE_MS,
): DiagnosisQueueItem[] => queue.map(item => {
    if (item.status !== 'running') return item;
    const started = item.startedAt ?? item.queuedAt;
    if (now - started < staleMs) return item;
    return { ...item, status: 'pending', startedAt: undefined };
});

/** Take up to `cap` due items. Everything else is in `remaining`, so the cap can delay a diagnosis but not lose it. */
export const selectDiagnosisBatch = (
    queue: readonly DiagnosisQueueItem[],
    cap: number = DIAGNOSIS_BATCH_CAP,
): { batch: DiagnosisQueueItem[]; remaining: DiagnosisQueueItem[] } => {
    const batch = queue.filter(isDiagnosisDue).slice(0, Math.max(0, cap));
    const batchIds = new Set(batch.map(item => item.id));
    return { batch, remaining: queue.filter(item => !batchIds.has(item.id)) };
};
