import { getPreference } from '../PreferencesService';

const idOf = (session: unknown): string | null => {
    const id = (session as { id?: unknown } | null)?.id;
    return typeof id === 'string' ? id : null;
};

const hasImages = (session: unknown): boolean => {
    const entries = (session as { entries?: unknown } | null)?.entries;
    return Array.isArray(entries) && entries.some(entry => {
        const image = (entry as { image?: unknown } | null)?.image;
        return typeof image === 'string' && image.length > 0;
    });
};

const parse = (text: string | null): unknown => {
    try { return JSON.parse(text ?? 'null'); } catch { return null; }
};

const readChats = async (key: string): Promise<unknown> => {
    // On the desktop the files have the newest chats; the copy in `localStorage` can be older.
    const saved = parse(await getPreference(key).catch(() => null));
    if (saved !== null) return saved;
    try { return typeof localStorage === 'undefined' ? null : parse(localStorage.getItem(key)); } catch { return null; }
};

/**
 * A backup has no screenshots. A chat on this device that has some is kept, a missing chat is added, and one without
 * screenshots takes the text from the backup. The result may hold more chats than the usual limit. The next save trims
 * it.
 */
export const mergeChatSessionsWithLive = async (key: string, backup: unknown): Promise<unknown> => {
    if (!Array.isArray(backup)) return backup;
    const live = await readChats(key);
    if (!Array.isArray(live) || live.length === 0) return backup;

    const merged: unknown[] = [...live];
    for (const session of backup) {
        const id = idOf(session);
        const known = id === null ? undefined : live.find(s => idOf(s) === id);
        if (known && hasImages(known)) continue;
        const at = merged.findIndex(s => idOf(s) === id);
        if (at >= 0) merged[at] = session;
        else merged.push(session);
    }
    return merged;
};
