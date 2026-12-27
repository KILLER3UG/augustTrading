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

interface MemoryList {
    /** One of each slug, the newest, also when it is a deleted one. */
    entries: ProfileMemoryEntry[];
    /** Rows of another shape. They are kept when the list is saved. */
    unknown: unknown[];
}

/** Null when the saved text is damaged. */
const parseList = (raw: string | null): MemoryList | null => {
    let saved: unknown;
    try {
        saved = JSON.parse(raw || '[]');
    } catch {
        return null;
    }
    if (!Array.isArray(saved)) return null;
    const bySlug = new Map<string, ProfileMemoryEntry>();
    for (const entry of saved.filter(isEntry)) {
        const other = bySlug.get(entry.slug);
        if (!other || (entry.updatedAt || '') >= (other.updatedAt || '')) bySlug.set(entry.slug, entry);
    }
    return { entries: [...bySlug.values()], unknown: saved.filter(row => !isEntry(row)) };
};

/** With the deleted ones. A damaged list reads as empty. */
export const readMemoryList = async (key: string): Promise<ProfileMemoryEntry[]> => {
    const writesBefore = globalWrites;
    const entries = parseList(await getPreference(key))?.entries ?? [];
    // A write that finished meanwhile is newer than what was read.
    if (key === GLOBAL_MEMORY_KEY && writesBefore === globalWrites) globalList = entries;
    return entries;
};

/** Saves what `change` makes of the list. A damaged list is left as it is, so that it can still be repaired. */
export const changeMemoryList = async (
    key: string, change: (entries: ProfileMemoryEntry[]) => ProfileMemoryEntry[],
): Promise<{ ok: true } | { ok: false; error: string }> => {
    const list = parseList(await getPreference(key));
    if (!list) {
        console.error(`[sharedMemory] "${key}" is damaged. Nothing was written to it.`);
        return { ok: false, error: 'the saved memory list is damaged, so nothing was written to it' };
    }
    const entries = change(list.entries);
    try {
        await setPreference(key, JSON.stringify([...entries, ...list.unknown]));
    } catch {
        return { ok: false, error: 'storage write failed' };
    }
    if (key === GLOBAL_MEMORY_KEY) {
        globalWrites += 1;
        globalList = entries;
    }
    return { ok: true };
};
