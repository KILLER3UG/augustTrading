/**
 * Where recorded turns are kept, for a future August model to learn from.
 *
 * Recording is off until the trader turns it on. While it is off, nothing is read or written. Turns stay in the
 * desktop file store and are never uploaded. The web version has no such store, so it records nothing.
 */
import { isRecord } from '../../../utils/isRecord';
import { desktopStore, type DesktopStoreBridge } from '../../infrastructure/desktopFileStore';
import { isDesktopShell } from '../../infrastructure/runtimePlatform';
import type { TrainingCaptureRecord } from './captureRecord';

export const TRAINING_CAPTURE_KEY = 'training_capture_v1';
export const TRAINING_CAPTURE_ENABLED_KEY = 'training_capture_v1_enabled';
/** When full, new turns are refused. Old ones are never dropped to make room. */
export const TRAINING_CAPTURE_MAX_RECORDS = 400;

interface Corpus {
    schemaVersion: 1;
    records: TrainingCaptureRecord[];
    /** A turn was once refused because the store was full. */
    refusedOnce?: boolean;
}

export interface CaptureStatus {
    enabled: boolean;
    desktop: boolean;
    recordCount: number;
    refusedOnce: boolean;
    lastAt: string | null;
}

const store = (): DesktopStoreBridge => {
    const desk = desktopStore();
    if (!desk) throw new Error('desktop store unavailable');
    return desk;
};

// The switch is kept outside the profile, so restoring a backup on another computer can't turn recording on.
export const isCaptureEnabled = (): boolean => {
    try {
        return localStorage.getItem(TRAINING_CAPTURE_ENABLED_KEY) === '1';
    } catch {
        return false;
    }
};

export const setCaptureEnabled = (on: boolean): void => {
    try {
        if (on) localStorage.setItem(TRAINING_CAPTURE_ENABLED_KEY, '1');
        else localStorage.removeItem(TRAINING_CAPTURE_ENABLED_KEY);
    } catch { /* storage is blocked, so recording stays off */ }
};

const emptyCorpus = (): Corpus => ({ schemaVersion: 1, records: [] });

type CorpusRead =
    | { ok: true; corpus: Corpus }
    | { ok: false; reason: string };

/**
 * A failed read, or a file that makes no sense, is reported as failed. Treating it as empty would let the next
 * write erase every stored turn.
 */
export const readCorpus = async (): Promise<CorpusRead> => {
    try {
        const res = await store().read(TRAINING_CAPTURE_KEY);
        if (!res.ok) return { ok: false, reason: 'the corpus store could not be read' };
        if (!res.value) return { ok: true, corpus: emptyCorpus() };
        const saved: unknown = JSON.parse(res.value);
        if (!isRecord(saved) || !Array.isArray(saved.records)) return { ok: false, reason: 'the corpus file is damaged' };
        return {
            ok: true,
            corpus: {
                schemaVersion: 1,
                records: saved.records as TrainingCaptureRecord[],
                refusedOnce: saved.refusedOnce === true,
            },
        };
    } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
};

/** The desktop store only takes text. */
export const writeCorpus = (corpus: Corpus): Promise<{ ok: boolean }> =>
    store().write(TRAINING_CAPTURE_KEY, JSON.stringify(corpus));

/** Every stored turn, for the exports. On the web there are none. */
export const readCapturedTurns = async (): Promise<{ ok: true; records: TrainingCaptureRecord[] } | { ok: false; reason: string }> => {
    if (!isDesktopShell()) return { ok: true, records: [] };
    const read = await readCorpus();
    return read.ok ? { ok: true, records: read.corpus.records } : read;
};

// Two turns can finish together. Without this queue both would read the same list and one would be lost.
let captureWriteQueue: Promise<unknown> = Promise.resolve();
export const withCaptureLock = <T>(task: () => Promise<T>): Promise<T> => {
    const run = captureWriteQueue.then(task, task);
    captureWriteQueue = run.then(() => undefined, () => undefined);
    return run;
};

// Kept in memory only: if the store is broken, the failure can't be saved there.
let lastCaptureFailure: { at: string; reason: string } | null = null;
export const lastCaptureFailureInfo = (): { at: string; reason: string } | null => lastCaptureFailure;

export const noteCaptureFailure = (reason: string): void => {
    lastCaptureFailure = { at: new Date().toISOString(), reason };
    console.warn('[trainingCapture] a turn was NOT recorded:', reason);
};

/** What the Settings card shows. */
export const captureStatus = async (): Promise<CaptureStatus> => {
    const enabled = isCaptureEnabled();
    if (!isDesktopShell()) return { enabled, desktop: false, recordCount: 0, refusedOnce: false, lastAt: null };
    const read = await readCorpus();
    if (!read.ok) {
        noteCaptureFailure(read.reason);
        return { enabled, desktop: true, recordCount: 0, refusedOnce: false, lastAt: null };
    }
    const c = read.corpus;
    return {
        enabled,
        desktop: true,
        recordCount: c.records.length,
        refusedOnce: c.refusedOnce === true,
        lastAt: c.records.length ? c.records[c.records.length - 1].at : null,
    };
};
