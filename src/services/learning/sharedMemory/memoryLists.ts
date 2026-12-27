/** Stores memories outside the open notebook: the list that all profiles share, and one list for each other profile. */
import { getPreference, setPreference } from '../../infrastructure/PreferencesService';
import type { ProfileMemoryEntry } from '../facts/fact';

export const GLOBAL_MEMORY_KEY = 'global_memory_v1';
export const profileExtKey = (username: string): string => `profile_memory_ext_v1_${username}`;

let writeQueue: Promise<unknown> = Promise.resolve();

/** Runs changes one after another, or one would undo another. */
export const withMemoryListLock = <T>(change: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(change, change);
    writeQueue = next.then(() => undefined, () => undefined);
    return next;
};

/** The shared list as last read or written. A prompt is built without waiting, so it reads this copy. */
let globalList: ProfileMemoryEntry[] = [];
let globalWrites = 0;

export const loadedGlobalList = (): readonly ProfileMemoryEntry[] => globalList;

const isEntry = (value: unknown): value is ProfileMemoryEntry => {
    const e = value as Partial<ProfileMemoryEntry> | null;
    return !!e && typeof e.slug === 'string' && typeof e.description === 'string' && typeof e.body === 'string';
};

/** With the deleted ones. */
export const readMemoryList = async (key: string): Promise<ProfileMemoryEntry[]> => {
    const writesBefore = globalWrites;
    const raw = await getPreference(key);
    let entries: ProfileMemoryEntry[] = [];
    try {
        const saved: unknown = JSON.parse(raw || '[]');
        if (Array.isArray(saved)) entries = saved.filter(isEntry);
    } catch { /* read as empty */ }
    // A write that finished meanwhile is newer than what was read.
    if (key === GLOBAL_MEMORY_KEY && writesBefore === globalWrites) globalList = entries;
    return entries;
};

/** False when it could not be saved. */
export const writeMemoryList = async (key: string, entries: ProfileMemoryEntry[]): Promise<boolean> => {
    try {
        await setPreference(key, JSON.stringify(entries));
    } catch {
        return false;
    }
    if (key === GLOBAL_MEMORY_KEY) {
        globalWrites += 1;
        globalList = entries;
    }
    return true;
};
