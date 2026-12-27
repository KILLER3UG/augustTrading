/**
 * Loads the saved notebook of a user, or starts a new one.
 *
 * When the saved text cannot be read, it may still be the only copy of the trader's notes. August then keeps a copy of it, and
 * works with an empty notebook that is not saved until the trader or August writes something.
 */

import type { MemoryFile } from '../../../types';
import { getPreference, setPreference } from '../../infrastructure/PreferencesService';
import { keepCorruptCopy, readCorruptCopy } from './corruptCopies';
import { defaultFolders, starterFiles } from './notebookDefaults';
import { updateNotebookSize } from './notebookSize';
import { adoptNotebook, getMemoryFiles, notebookChecksum, notebookKey, type MemoryFilesStore, type NotebookShard } from './notebookState';
import { saveNotebook, withNotebookRollback, withNotebookWriteLock } from './saveNotebook';

const emptyNotebook = (): MemoryFilesStore => ({ version: 1, folders: defaultFolders(), files: [] });

const isNotebook = (value: unknown): value is MemoryFilesStore => {
    const store = value as Partial<MemoryFilesStore> | null;
    return !!store && Array.isArray(store.folders) && Array.isArray(store.files);
};

const parseNotebook = (raw: string): MemoryFilesStore | null => {
    try {
        const value: unknown = JSON.parse(raw);
        return isNotebook(value) ? value : null;
    } catch {
        return null;
    }
};

/** Wrong or missing data in one folder must not take the other folders down. */
const readShard = async (username: string, folderId: string, { key }: NotebookShard): Promise<MemoryFile[]> => {
    let raw: string | null = null;
    try {
        raw = await getPreference(key);
        const shard = raw ? JSON.parse(raw) as { files?: unknown; checksum?: unknown } : null;
        if (!shard || !Array.isArray(shard.files)) throw new Error('not a shard');
        const files = shard.files as MemoryFile[];
        if (typeof shard.checksum === 'string' && shard.checksum !== notebookChecksum({ folders: [], files })) {
            console.warn(`[MemoryFiles] Shard "${folderId}" for "${username}" failed its checksum; loading it anyway and preserving a sidecar copy.`);
            await keepCorruptCopy(username, raw ?? '', `shard ${folderId} checksum mismatch`, key);
        }
        return files;
    } catch {
        console.warn(`[MemoryFiles] Shard "${folderId}" for "${username}" is unreadable; preserving a sidecar and keeping the rest of the notebook.`);
        await keepCorruptCopy(username, raw ?? '', `shard ${folderId} unreadable`, key);
        return [];
    }
};

/** Loads a readable notebook. One in the old format is saved again in the new one. */
const openStored = async (username: string, stored: MemoryFilesStore, raw: string): Promise<void> => {
    if (typeof stored.checksum === 'string' && stored.checksum !== notebookChecksum(stored)) {
        console.warn(`[MemoryFiles] Notebook for "${username}" failed its checksum; loading it anyway and preserving a sidecar copy.`);
        await keepCorruptCopy(username, raw, 'checksum mismatch', notebookKey(username));
    }
    if (stored.version === 2 && stored.shards) {
        const files = [...stored.files];
        for (const [folderId, shard] of Object.entries(stored.shards)) files.push(...await readShard(username, folderId, shard));
        adoptNotebook({ ...stored, files }, username);
        return;
    }
    adoptNotebook(stored, username);
    stored.version = 2;
    try {
        await saveNotebook(username);
    } catch (e) {
        // The old format is still saved, and the next save tries again.
        console.warn('[MemoryFiles] v1→v2 migration did not persist; keeping the loaded notebook and leaving the stored bytes untouched:', e);
    }
};

const startNew = async (username: string): Promise<void> => {
    adoptNotebook(emptyNotebook(), username);
    getMemoryFiles().files = starterFiles();
    await saveNotebook(username);
};

const loadNotebookUnlocked = async (username: string): Promise<boolean> => {
    let isLoaded = false;
    try {
        const raw = await getPreference(notebookKey(username));
        if (raw === null) {
            await startNew(username);
            return true;
        }
        const stored = parseNotebook(raw);
        if (!stored) {
            console.warn(`[MemoryFiles] Notebook for "${username}" is unparseable; serving an empty in-memory notebook and preserving a sidecar copy; the stored blob is UNTOUCHED.`);
            await keepCorruptCopy(username, raw, 'unparseable JSON', notebookKey(username));
            adoptNotebook(emptyNotebook(), username);
            return false;
        }
        await openStored(username, stored, raw);
        isLoaded = true;
        await ensureHarnessFoldersUnlocked(username);
        updateNotebookSize();
        return true;
    } catch (e) {
        console.warn('[MemoryFiles] Failed to load notebook:', e);
        // Once the saved notebook is loaded, a later error must not replace it with an empty one.
        if (!isLoaded) adoptNotebook(emptyNotebook(), username);
        return isLoaded;
    }
};

/**
 * Loads the notebook of a user, at the start and when the user changes. Returns false when the saved notebook could not be
 * read and August works with an empty one.
 */
export const initMemoryFiles = (username: string): Promise<boolean> =>
    withNotebookWriteLock(() => loadNotebookUnlocked(username));

/** Adds default folders that are missing, unless the trader has none of them at all. */
export const ensureHarnessFoldersUnlocked = (username: string): Promise<void> => withNotebookRollback(async () => {
    const { folders } = getMemoryFiles();
    const names = new Set(folders.map(f => f.name));
    const missing = defaultFolders().filter(f => !names.has(f.name));
    if (missing.length === 0 || missing.length === defaultFolders().length) return;
    for (const { id, name } of missing) folders.push({ id, name, order: folders.length });
    await saveNotebook(username);
});

/** Puts a kept copy back as the saved notebook and loads it. Returns false when the copy is not readable either. */
export const restoreNotebookFromCorruptSidecar = async (username: string, key: string): Promise<boolean> => {
    try {
        const raw = await readCorruptCopy(username, key);
        if (raw === null || !parseNotebook(raw)) return false;
        return await withNotebookWriteLock(async () => {
            await setPreference(notebookKey(username), raw);
            return loadNotebookUnlocked(username);
        });
    } catch {
        return false;
    }
};
