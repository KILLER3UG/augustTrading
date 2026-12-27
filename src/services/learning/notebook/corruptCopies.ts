/** Copies of saved notebooks that could not be read or looked damaged, so that the trader can try to get them back. */

import { getAllKeysMatching, getPreferenceObject, listedKeyFor, removePreference, setPreferenceObject } from '../../infrastructure/PreferencesService';

const MAX_COPIES = 5;

export interface NotebookCorruptSidecar {
    key: string;
    capturedAt?: string;
    reason?: string;
    bytes: number;
}

const prefixFor = (username: string): string => `memory_files_corrupt_v1_${username}_`;

/** Oldest first, because the key ends in the time. */
const copyKeys = async (username: string): Promise<string[]> => (await getAllKeysMatching(prefixFor(username))).sort();

/** Keeps a copy of the raw text. A failure is only logged, because the original is still there. */
export const keepCorruptCopy = async (username: string, raw: string, reason: string, sourceKey: string): Promise<void> => {
    try {
        await setPreferenceObject(`${prefixFor(username)}${Date.now()}`, {
            capturedAt: new Date().toISOString(), sourceKey, reason, raw,
        });
        const keys = await copyKeys(username);
        for (const old of keys.slice(0, Math.max(0, keys.length - MAX_COPIES))) {
            await removePreference(old).catch(() => { /* removed next time */ });
        }
    } catch (e) {
        console.warn('[MemoryFiles] Could not preserve a corrupt-notebook sidecar:', e);
    }
};

/** The kept copies, newest first. */
export const listNotebookCorruptSidecars = async (username: string): Promise<NotebookCorruptSidecar[]> => {
    try {
        const copies: NotebookCorruptSidecar[] = [];
        for (const key of (await copyKeys(username)).reverse()) {
            const copy = await getPreferenceObject<{ capturedAt?: string; reason?: string; raw?: string }>(key);
            if (!copy) continue;
            copies.push({
                key,
                ...(copy.capturedAt ? { capturedAt: copy.capturedAt } : {}),
                ...(copy.reason ? { reason: copy.reason } : {}),
                bytes: typeof copy.raw === 'string' ? copy.raw.length : 0,
            });
        }
        return copies;
    } catch {
        return [];
    }
};

/** The raw text of one copy, or null when the key is not a copy of this user. The desktop app lists keys in another spelling. */
export const readCorruptCopy = async (username: string, key: string): Promise<string | null> => {
    const prefix = prefixFor(username);
    if (!key.startsWith(prefix) && !key.startsWith(listedKeyFor(prefix))) return null;
    const copy = await getPreferenceObject<{ raw?: string }>(key);
    return typeof copy?.raw === 'string' ? copy.raw : null;
};
