/**
 * Saves the notebook and lets only one change happen at a time.
 *
 * The large folders are saved under their own keys, so that a small change does not rewrite everything. The rest is saved
 * together with the list of those keys.
 *
 * A function whose name ends in `Unlocked` must run inside `withNotebookWriteLock`. Inside the lock, call only `Unlocked`
 * functions: one that takes the lock again would wait forever.
 */

import type { MemoryFile } from '../../../types';
import { removePreference, setPreferenceObject } from '../../infrastructure/PreferencesService';
import { updateIndexFile } from './notebookMap';
import { clearNotebookSize, getNotebookSize, updateNotebookSize } from './notebookSize';
import {
    getMemoryFiles, getMemoryFilesOwner, notebookChecksum, notebookKey, slugifyName, type MemoryFilesStore, type NotebookShard,
} from './notebookState';
import { clearMemoryWriteFailure, recordMemoryWriteFailure } from './writeFailures';

const OWN_KEY_FOLDERS = new Set(['skills', 'trader-diary']);

const listeners = new Set<(username: string) => void>();
/** Above 0 while a save must not call the listeners. */
let silentSaves = 0;
let lastChange: Promise<unknown> = Promise.resolve();

/** Calls `handler` after every save. Returns a function that stops it. */
export const subscribeMemoryFilesChanged = (handler: (username: string) => void): (() => void) => {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
};

/** Runs one change after the changes that were asked for earlier. */
export const withNotebookWriteLock = <T>(change: () => Promise<T>): Promise<T> => {
    const run = lastChange.then(change, change);
    lastChange = run.then(() => undefined, () => undefined);
    return run;
};

/** Undoes a change in memory when it cannot be saved. Otherwise August would show notes that are gone after a restart. */
export const withNotebookRollback = async <T>(change: () => Promise<T>): Promise<T> => {
    const before = getMemoryFiles();
    const files = before.files.map(f => ({ ...f }));
    const folders = before.folders.map(f => ({ ...f }));
    try {
        return await change();
    } catch (e) {
        Object.assign(getMemoryFiles(), { files, folders });
        updateNotebookSize();
        throw e;
    }
};

/** Runs a change without telling the listeners. The notebook review uses it, or its own advice would start a new review. */
export const withSilentMemoryPersist = async (change: () => Promise<void>): Promise<void> => {
    silentSaves += 1;
    try {
        await withNotebookWriteLock(change);
    } finally {
        silentSaves -= 1;
    }
};

const saveShard = async (owner: string, folderId: string, files: MemoryFile[], savedAt: string): Promise<NotebookShard> => {
    const key = `memory_files_v2_${owner}_${slugifyName(folderId) || folderId}`;
    const shard = { version: 2, shard: folderId, files, checksum: notebookChecksum({ folders: [], files }), savedAt };
    await setPreferenceObject(key, shard);
    return { key, checksum: shard.checksum, bytes: JSON.stringify(shard).length, fileIds: files.map(f => f.id) };
};

const saveAll = async (owner: string): Promise<void> => {
    const notebook = getMemoryFiles();
    if (notebook.folders.length === 0 && notebook.files.length === 0) {
        clearNotebookSize();
        await removePreference(notebookKey(owner));
        return;
    }
    updateNotebookSize();
    const savedAt = new Date().toISOString();
    const ownKeyIds = new Set(notebook.folders.filter(f => OWN_KEY_FOLDERS.has(f.name)).map(f => f.id));
    const mainFiles: MemoryFile[] = [];
    const byFolder = new Map<string, MemoryFile[]>();
    for (const file of notebook.files) {
        if (!ownKeyIds.has(file.folderId)) mainFiles.push(file);
        else byFolder.set(file.folderId, [...(byFolder.get(file.folderId) ?? []), file]);
    }
    const shards: Record<string, NotebookShard> = {};
    for (const [folderId, files] of byFolder) shards[folderId] = await saveShard(owner, folderId, files, savedAt);

    // The main part comes last. When a folder could not be saved, the old main part still fits the old folders.
    const main: MemoryFilesStore = {
        version: 2,
        folders: notebook.folders,
        files: mainFiles,
        ...(byFolder.size > 0 ? { shards } : {}),
        savedAt,
        checksum: notebookChecksum({ folders: notebook.folders, files: mainFiles }),
    };
    Object.assign(notebook, { version: 2, savedAt, checksum: notebookChecksum(notebook) });
    await setPreferenceObject(notebookKey(owner), main);
};

/**
 * Saves the loaded notebook, always under the name of the user it belongs to. `username` is the user the caller had in mind,
 * and it can be another one when the profile was switched meanwhile. A failed save is noted and thrown.
 */
export const saveNotebook = async (username: string): Promise<void> => {
    const owner = getMemoryFilesOwner() ?? username;
    if (owner !== username) {
        console.warn(
            `[MemoryFiles] Writer captured "${username}" but the cache is owned by "${owner}" ` +
            '(profile switched mid-write) — persisting to the cache owner\'s key.'
        );
    }
    if (silentSaves === 0) updateIndexFile();
    try {
        await saveAll(owner);
    } catch (e) {
        recordMemoryWriteFailure(e, 'notebook', getNotebookSize()?.bytes ?? 0);
        throw e;
    }
    clearMemoryWriteFailure('notebook');
    if (silentSaves === 0) listeners.forEach(handler => handler(owner));
};
