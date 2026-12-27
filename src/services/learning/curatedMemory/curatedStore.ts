/** Reads and saves the two memory files. They are stored together, so one save writes both or neither. */

import { getPreference, setPreference } from '../../infrastructure/PreferencesService';
import { getActiveUsername } from '../../../utils/activeUser';
import type { CuratedMemoryTarget } from './curatedFiles';

export interface CuratedMemoryBlob {
    version: 1;
    /** The text of USER.md. */
    user: string;
    /** The text of MEMORY.md. */
    memory: string;
    updatedAt?: string;
}

const storeKey = (username: string): string => `curated_memory_v1_${username}`;

const emptyBlob = (): CuratedMemoryBlob => ({ version: 1, user: '', memory: '' });

let writeChain: Promise<unknown> = Promise.resolve();

/**
 * Runs changes one after another, so two of them never start from the same text and undo each other.
 * `fn` must not take this lock again: it would wait for itself.
 */
export const withCuratedMemoryWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
};

/** Unreadable saved text found since the app started, by key. `preserved` is true once a copy of it was saved. */
const corruptBlobs = new Map<string, { raw: string; preserved: boolean }>();

const saveCorruptCopy = (key: string, raw: string): Promise<unknown> =>
    setPreference(`${key}__corrupt_${Date.now()}`, raw);

/**
 * Both files. Text that cannot be read counts as empty, and is copied aside first because the next save replaces it.
 */
export const readBlob = async (username: string): Promise<CuratedMemoryBlob> => {
    const key = storeKey(username);
    let raw: string | null;
    try {
        raw = await getPreference(key);
    } catch {
        return emptyBlob();
    }
    if (!raw) return emptyBlob();
    let parsed: Partial<CuratedMemoryBlob> | null = null;
    try {
        parsed = JSON.parse(raw) as Partial<CuratedMemoryBlob> | null;
    } catch { /* handled below */ }
    if (!parsed || typeof parsed !== 'object') {
        if (!corruptBlobs.get(key)?.preserved) {
            try {
                await saveCorruptCopy(key, raw);
                corruptBlobs.set(key, { raw, preserved: true });
                console.warn(`[curatedMemory] the stored blob for "${username}" is unreadable; preserved a sidecar copy before serving an empty one`);
            } catch (e) {
                corruptBlobs.set(key, { raw, preserved: false });
                console.error(`[curatedMemory] the stored blob for "${username}" is unreadable and could not be preserved; its next save will be refused:`, e);
            }
        }
        return emptyBlob();
    }
    return {
        version: 1,
        user: typeof parsed.user === 'string' ? parsed.user : '',
        memory: typeof parsed.memory === 'string' ? parsed.memory : '',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
};

/** Saves both files. Throws, and saves nothing, while unreadable text it would replace still has no copy. */
export const writeBlob = async (username: string, blob: CuratedMemoryBlob): Promise<void> => {
    const key = storeKey(username);
    const corrupt = corruptBlobs.get(key);
    if (corrupt && !corrupt.preserved) {
        await saveCorruptCopy(key, corrupt.raw);
        corruptBlobs.delete(key);
    }
    await setPreference(key, JSON.stringify({ ...blob, updatedAt: new Date().toISOString() }));
    // If this key becomes unreadable again later, that text needs a copy of its own.
    corruptBlobs.delete(key);
};

export const getCuratedMemoryText = async (
    target: CuratedMemoryTarget,
    username = getActiveUsername() || 'default',
): Promise<string> => (await readBlob(username))[target];
