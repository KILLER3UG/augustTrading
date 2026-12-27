/**
 * Remembers when a memory could not be saved, most often because the storage is full. The notes are still in memory then, so
 * everything looks fine until the next start. The Learning page shows this first.
 */

/** Two stores with separate keys. A good save of one says nothing about the other. */
export type MemoryWriteScope = 'notebook' | 'amendments';

export const SCOPE_LABEL: Record<MemoryWriteScope, string> = {
    notebook: 'notebook',
    amendments: 'amendment queue',
};

export interface NotebookWriteFailure {
    atMs: number;
    /** `quota` means that the storage is full, which the trader can fix. */
    kind: 'quota' | 'error';
    message: string;
    /** The size of what could not be saved, or 0 when it was not measured. */
    bytes: number;
    /** How many saves in a row have failed. */
    streak: number;
    scope: MemoryWriteScope;
}

const failures: Partial<Record<MemoryWriteScope, NotebookWriteFailure>> = {};

/** Every browser words a full storage in its own way. */
const isStorageFull = (e: unknown): boolean => {
    const err = e as { name?: unknown; message?: unknown } | null;
    const text = `${String(err?.name ?? '')} ${String(err?.message ?? e)}`.toLowerCase();
    return ['quota', 'exceed', 'full'].some(word => text.includes(word));
};

/** Notes a failed save. The caller still throws the error. */
export const recordMemoryWriteFailure = (e: unknown, scope: MemoryWriteScope, bytes: number): void => {
    const failure: NotebookWriteFailure = {
        atMs: Date.now(),
        kind: isStorageFull(e) ? 'quota' : 'error',
        message: (e instanceof Error ? e.message : String(e)).slice(0, 200),
        bytes,
        streak: (failures[scope]?.streak ?? 0) + 1,
        scope,
    };
    failures[scope] = failure;
    console.error(
        `[MemoryFiles] ${SCOPE_LABEL[scope]} write FAILED (${failure.kind}, ${failure.streak} in a row)`
        + ` — the trader's memory is NOT being saved:`,
        e,
    );
};

/** Call this after a save that worked. */
export const clearMemoryWriteFailure = (scope: MemoryWriteScope): void => {
    delete failures[scope];
};

/** The newest failure that is not solved yet, or null. */
export const getNotebookWriteFailure = (): NotebookWriteFailure | null =>
    Object.values(failures).reduce<NotebookWriteFailure | null>(
        (latest, failure) => latest && latest.atMs >= failure.atMs ? latest : failure, null);
