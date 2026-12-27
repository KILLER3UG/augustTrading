/**
 * How large the notebook is, and what may still be added. A notebook that is too large refuses new notes. It never deletes
 * old ones to make room, because nothing in it is safe to lose. The limits are in `utils/memoryBudget`.
 */

import {
    CLEANUP_DEDUP_WINDOW_MS, bytesOf, describePressure, measureNotebook, type NotebookPressure, type NotebookSize,
} from '../../../utils/memoryBudget';
import { getMemoryFiles } from './notebookState';

let size: NotebookSize | null = null;
let lastWarnedAt = 0;
let lastWarned: NotebookPressure | null = null;

/** Logs a new level at once, and the same level again only after a while. */
const warnWhenLarge = (measured: NotebookSize): void => {
    const { pressure } = measured;
    if (pressure === 'ok') {
        lastWarned = null;
        return;
    }
    const now = Date.now();
    if (lastWarned === pressure && now - lastWarnedAt < CLEANUP_DEDUP_WINDOW_MS) return;
    lastWarned = pressure;
    lastWarnedAt = now;
    const log = pressure === 'hard' ? console.error : console.warn;
    log(`[MemoryFiles] ${describePressure(measured)}`);
};

/** Measures the loaded notebook. The total is the size of the saved text, which is more than the notes alone. */
export const updateNotebookSize = (): void => {
    try {
        const notebook = getMemoryFiles();
        const measured = measureNotebook(notebook.files, notebook.folders);
        size = { ...measured, bytes: Math.max(measured.bytes, bytesOf(JSON.stringify(notebook))) };
        warnWhenLarge(size);
    } catch { /* measuring must never stop a save */ }
};

export const clearNotebookSize = (): void => { size = null; };

/** Null until a notebook is loaded. */
export const getNotebookSize = (): NotebookSize | null => size;

/** The size in words, in brackets, for an error text. Empty until it was measured. */
export const notebookSizeNote = (): string => size ? ` (${describePressure(size)})` : '';

/** Whether the notebook is so large that it should be cleaned up. */
export const notebookWantsCleanup = (): boolean => size?.pressure === 'trigger' || size?.pressure === 'hard';

/** `newFiles` stops earlier than `all`, so that lessons can still be added to existing files. */
export const notebookPressureAllows = (kind: 'newFiles' | 'all'): boolean =>
    kind === 'all' ? size?.pressure !== 'hard' : !notebookWantsCleanup();
