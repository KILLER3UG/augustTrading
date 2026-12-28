/** Reads a store's value for a backup from where the store itself keeps it, and writes it back there. */

import { getPreferenceObject, setPreference, setPreferenceObject } from '../PreferencesService';
import { readStore } from '../storeBackend';
import { DRAWING_PREFIXES, isRawLocalStorageKey } from './backupKeys';

/** Marks a value that is plain text and not JSON, such as a name, so that a restore writes it back without quotes. */
export const RAW_STRING_ENVELOPE = '__augustRawLocalStorageString';

const isRawStringEnvelope = (value: unknown): value is Record<string, string> =>
    typeof value === 'object' && value !== null
    && typeof (value as Record<string, unknown>)[RAW_STRING_ENVELOPE] === 'string';

const readDrawings = async (key: string): Promise<unknown> => {
    const file = await readStore(key);
    if (!file.ok || file.value === null) return null;
    try { return JSON.parse(file.value); } catch { return null; }
};

const readRaw = (key: string): unknown => {
    let raw: string | null = null;
    try { raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(key); } catch { /* not readable here */ }
    if (raw === null) return undefined;
    try { return JSON.parse(raw); } catch { return { [RAW_STRING_ENVELOPE]: raw }; }
};

/** Null when it is nowhere. */
export const readForBackup = async (key: string): Promise<unknown> => {
    if (DRAWING_PREFIXES.some(prefix => key.startsWith(prefix))) {
        // The file wins. An old copy in `localStorage` is only better than nothing.
        const drawings = await readDrawings(key);
        if (drawings !== null) return drawings;
    }
    if (isRawLocalStorageKey(key)) {
        // These stores never write to Preferences, so a copy there is always older.
        const raw = readRaw(key);
        if (raw !== undefined) return raw;
    }
    return getPreferenceObject(key);
};

/** Writes to both places. In a browser they are the same. */
export const restoreValue = async (key: string, value: unknown): Promise<void> => {
    const plainText = isRawStringEnvelope(value) ? value[RAW_STRING_ENVELOPE] : null;
    if (plainText !== null) await setPreference(key, plainText);
    else await setPreferenceObject(key, value);

    if (!isRawLocalStorageKey(key) || typeof localStorage === 'undefined') return;
    try {
        localStorage.setItem(key, plainText ?? JSON.stringify(value));
    } catch (e) {
        // No room there isn't a failed restore: the main copy was written.
        console.warn(`[ExportService] Mirrored write to localStorage skipped for ${key}:`, e);
    }
};
