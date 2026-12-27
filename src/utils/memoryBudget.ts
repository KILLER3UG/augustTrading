/**
 * How large the trader's notebook may get. The whole notebook is saved as one text, so a save fails when it no longer
 * fits, and nothing new would be kept. These limits stop new files before that happens. August deletes nothing to make
 * room.
 * Sizes count two bytes per character, which is fast and close enough.
 */

/** No save above this. */
export const NOTEBOOK_HARD_LIMIT_BYTES = 2 * 1024 * 1024;

/** No new files above this. Existing files can still grow. */
const NOTEBOOK_CLEANUP_TRIGGER_BYTES = Math.round(1.5 * 1024 * 1024);

/** Only reported. */
const NOTEBOOK_SOFT_LIMIT_BYTES = 1 * 1024 * 1024;

/** One request at most in this time, so that several saves in a row don't each ask for a cleanup. */
export const CLEANUP_DEDUP_WINDOW_MS = 6 * 60 * 60 * 1000;

export type NotebookPressure = 'ok' | 'soft' | 'trigger' | 'hard';

export const bytesOf = (text: string | null | undefined): number =>
    text ? text.length * 2 : 0;

/** A size at a limit counts as over it. A size that can't be read counts as no pressure. */
export const pressureForBytes = (bytes: number): NotebookPressure => {
    if (Number.isNaN(bytes)) return 'ok';
    if (bytes >= NOTEBOOK_HARD_LIMIT_BYTES) return 'hard';
    if (bytes >= NOTEBOOK_CLEANUP_TRIGGER_BYTES) return 'trigger';
    if (bytes >= NOTEBOOK_SOFT_LIMIT_BYTES) return 'soft';
    return 'ok';
};

/** Also when the last time can't be read. */
export const cleanupIsDue = (
    lastRequestedAt: number | null | undefined,
    now: number,
): boolean => {
    if (typeof lastRequestedAt !== 'number' || !Number.isFinite(lastRequestedAt)) return true;
    return now - lastRequestedAt >= CLEANUP_DEDUP_WINDOW_MS;
};

interface FolderShare {
    name: string;
    files: number;
    bytes: number;
    /** 0 to 1. */
    fraction: number;
}

export interface NotebookSize {
    bytes: number;
    pressure: NotebookPressure;
    /** Biggest first. */
    byFolder: FolderShare[];
    largest: Array<{ path: string; bytes: number }>;
    files: number;
}

/** The size per folder, with a fixed amount for each file, since thousands of short notes take space too. */
export const measureNotebook = <F extends {
    folderId: string; name: string; content: string;
}>(
    files: readonly F[],
    folders: readonly { id: string; name: string }[],
    opts: { maxFiles?: number; overheadBytes?: number } = {},
): NotebookSize => {
    const maxFiles = opts.maxFiles ?? 5;
    const overheadBytes = opts.overheadBytes ?? 120;
    const names = new Map(folders.map(f => [f.id, f.name]));
    const totals = new Map<string, { files: number; bytes: number }>();
    const individual: Array<{ path: string; bytes: number }> = [];
    let bytes = 0;

    for (const file of files) {
        const folder = names.get(file.folderId) ?? file.folderId;
        const size = bytesOf(file.content) + overheadBytes;
        bytes += size;
        const row = totals.get(folder) ?? { files: 0, bytes: 0 };
        row.files += 1;
        row.bytes += size;
        totals.set(folder, row);
        individual.push({ path: `${folder}/${file.name}`, bytes: size });
    }

    const byFolder: FolderShare[] = [...totals.entries()]
        .map(([name, row]) => ({
            name,
            files: row.files,
            bytes: row.bytes,
            fraction: bytes > 0 ? row.bytes / bytes : 0,
        }))
        .sort((a, b) => b.bytes - a.bytes);

    return {
        bytes,
        pressure: pressureForBytes(bytes),
        byFolder,
        largest: individual.sort((a, b) => b.bytes - a.bytes).slice(0, maxFiles),
        files: files.length,
    };
};

/** One line for the health page. It names the folders, so that the trader knows what to delete. */
export const describePressure = (size: NotebookSize): string => {
    const mb = (size.bytes / (1024 * 1024)).toFixed(2);
    if (size.pressure === 'ok') {
        return `Notebook: ${mb} MB across ${size.files} file${size.files === 1 ? '' : 's'} — inside every budget.`;
    }
    const top = size.byFolder[0];
    const where = top
        ? `, ${top.name}/ holds ${(top.fraction * 100).toFixed(0)}% of it`
        : '';
    const action = size.pressure === 'soft'
        ? 'watching it'
        : size.pressure === 'trigger'
            // Only deleting notes makes room. The cleanup merges and archives nothing, so the text doesn't promise it.
            ? 'the harness has stopped adding new skills and model notes — existing skills still update and still count new outcomes; only deleting a note in Settings frees stored space'
            : 'the notebook writer is refused outright — nothing stored was deleted, but nothing new will be written';
    return `Notebook at ${mb} MB (${size.pressure})${where} — ${action}.`;
};
